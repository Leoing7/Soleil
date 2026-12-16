package dev.sshdeck.android

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.text.InputFilter
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import org.json.JSONObject
import java.util.UUID

internal class NotebookSecrets(private val activity: MainActivity, private val accessible: () -> Boolean) {
    private val main = Handler(Looper.getMainLooper())
    private val clipboard = activity.getSystemService(ClipboardManager::class.java)
    private var dialog: AlertDialog? = null
    private var request: Any? = null
    private var copiedLabel: String? = null
    private var deadline = 0L
    private val clear = Runnable { clearExpired() }
    private val hide = Runnable { dialog?.dismiss() }

    fun request(method: String, params: JSONObject, respond: (JSONObject) -> Unit): Boolean {
        if (method !in setOf("notebook.secretEdit", "notebook.secretShow", "notebook.secretCopy", "devices.copySecret")) return false
        if (!accessible() || request != null || dialog != null) {
            respond(errorReply("请返回应用后重试"))
            return true
        }
        if (method == "notebook.secretEdit") edit(params, respond)
        else read(params, method, respond)
        return true
    }

    private fun edit(params: JSONObject, respond: (JSONObject) -> Unit) {
        val entry = params.optJSONObject("entry")
        if (entry == null || entry.optString("kind") != "secret") {
            respond(errorReply("笔记本条目无效"))
            return
        }
        val existing = entry.has("id") && params.optBoolean("hasSecret")
        val field = EditText(activity).apply {
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_ACTION_DONE
            if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            if (Build.VERSION.SDK_INT >= 34) setAccessibilityDataSensitive(View.ACCESSIBILITY_DATA_SENSITIVE_YES)
            isSaveEnabled = false
            filters = arrayOf(InputFilter.LengthFilter(4096))
            hint = if (existing) "留空保留原密码" else "密码"
        }
        var handled = false
        val prompt = AlertDialog.Builder(activity).setTitle("加密密码").setView(field)
            .setNegativeButton("取消", null).setPositiveButton("保存", null)
        if (existing) prompt.setNeutralButton("清除密码", null)
        val current = prompt.create()
        fun save(clearPassword: Boolean) {
            val value = field.text.toString()
            if (!clearPassword && !existing && value.isEmpty()) { field.error = "请填写密码"; return }
            handled = true
            current.dismiss()
            val data = JSONObject().put("entry", entry)
            if (clearPassword) data.put("secret", "")
            else if (value.isNotEmpty()) data.put("secret", value)
            CoreRuntime.privateCall("notebook.saveSecret", data, respond)
        }
        show(current) {
            field.text.clear()
            if (!handled) respond(DocumentBridge.success(JSONObject.NULL))
        }
        current.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener { save(false) }
        if (existing) current.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener { save(true) }
    }

    private fun read(params: JSONObject, method: String, respond: (JSONObject) -> Unit) {
        val current = Any()
        request = current
        val rpc = if (method == "devices.copySecret") "devices.readSecret" else "notebook.readSecret"
        CoreRuntime.privateCall(rpc, JSONObject().put("id", params.optString("id"))) { reply ->
            if (request !== current || !accessible()) {
                respond(DocumentBridge.success(JSONObject.NULL))
                return@privateCall
            }
            request = null
            val value = reply.opt("result") as? String
            if (value.isNullOrEmpty()) { respond(errorReply("无法读取密码")); return@privateCall }
            if (method != "notebook.secretShow") {
                try {
                    val label = CLIP_PREFIX + UUID.randomUUID()
                    setClip(label, value)
                    copiedLabel = label
                    deadline = SystemClock.elapsedRealtime() + TTL
                    main.removeCallbacks(clear)
                    main.postDelayed(clear, TTL)
                    respond(DocumentBridge.success())
                } catch (_: Exception) { respond(errorReply("无法复制密码")) }
            } else {
                val currentDialog = AlertDialog.Builder(activity).setTitle("笔记本密码").setMessage(value)
                    .setPositiveButton("关闭", null).create()
                show(currentDialog) {}
                if (Build.VERSION.SDK_INT >= 34) {
                    currentDialog.findViewById<View>(android.R.id.message)
                        ?.setAccessibilityDataSensitive(View.ACCESSIBILITY_DATA_SENSITIVE_YES)
                }
                main.postDelayed(hide, 20_000L)
                respond(DocumentBridge.success())
            }
        }
    }

    private fun setClip(label: String, value: String) {
        val clip = ClipData.newPlainText(label, value)
        clip.description.extras = PersistableBundle().apply {
            putBoolean("android.content.extra.IS_SENSITIVE", true)
        }
        clipboard.setPrimaryClip(clip)
    }

    fun copyText(params: JSONObject): JSONObject {
        val value = params.optString("text")
        if (value.length > 131072) return errorReply("内容过长，无法完整复制")
        setClip(activity.getString(R.string.app_name), value)
        return DocumentBridge.success()
    }

    fun pasteText(): JSONObject {
        val clip = clipboard.primaryClip
        if (owns(clip)) return errorReply("请勿将密码粘贴回应用")
        val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).text?.toString().orEmpty() else ""
        if (text.contains("sshdeck://pair?", ignoreCase = true)) return errorReply("请在设置中使用「粘贴配对链接导入」")
        return DocumentBridge.success(text.take(131072))
    }

    private fun show(current: AlertDialog, closed: () -> Unit) {
        dialog = current
        current.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        current.setOnDismissListener {
            dialog = null
            main.removeCallbacks(hide)
            closed()
        }
        current.show()
    }

    fun dismiss() {
        request = null
        dialog?.dismiss()
    }

    fun clearExpired() {
        val label = copiedLabel ?: return
        if (SystemClock.elapsedRealtime() < deadline || !activity.hasWindowFocus()) return
        try {
            if (clipboard.primaryClipDescription?.label?.toString() == label) {
                if (Build.VERSION.SDK_INT >= 28) clipboard.clearPrimaryClip()
                else clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
            }
            copiedLabel = null
        } catch (_: SecurityException) {
            // Android restricts clipboard access when the activity loses focus.
        }
    }

    companion object {
        private const val CLIP_PREFIX = "Soleil password "
        private const val TTL = 45_000L

        fun owns(clip: ClipData?) = clip?.description?.label?.let {
            it.startsWith(CLIP_PREFIX) || it.startsWith("SSH Deck password ")
        } == true
    }
}
