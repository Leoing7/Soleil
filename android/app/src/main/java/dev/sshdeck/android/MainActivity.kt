package dev.sshdeck.android

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.text.InputFilter
import android.text.InputType
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.fragment.app.FragmentActivity
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : FragmentActivity() {
    private class PairFlow(val page: (String) -> Unit, val respond: (JSONObject) -> Unit) {
        var scan: QrScanRequest? = null
        var scanReturned = false
    }

    private lateinit var root: FrameLayout
    private lateinit var documents: DocumentBridge
    internal val rdp = RdpHandoff(this) { resumed && hasAccessiblePage() }
    private val notebookSecrets by lazy { NotebookSecrets(this) { resumed && hasAccessiblePage() } }
    private var web: WebView? = null
    private var endpoint: WebMessagePort? = null
    private var pageSink: ((String) -> Unit)? = null
    private var permissionRequest: ((Boolean) -> Unit)? = null
    private var biometricPrompt: BiometricPrompt? = null
    private var started = false
    private var resumed = false
    private var pairFlow: PairFlow? = null
    private var pairDialog: AlertDialog? = null
    private var pairInput: EditText? = null
    private var scanCode = 100
    private var showingLock = false
    private var keyboardVisible = false
    private var lockEpoch = 0
    private val backgroundLock = Runnable {
        if (!started && !isDestroyed && AppAccess.locked(this)) showLock()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        CoreRuntime.start(applicationContext)
        documents = DocumentBridge(this)
        root = FrameLayout(this)
        installKeyboardLayout(window, root) { visible ->
            if (keyboardVisible != visible) {
                keyboardVisible = visible
                postKeyboard()
            }
        }
        setContentView(root)
        updateChrome()
    }

    override fun onStart() {
        super.onStart()
        started = true
        root.removeCallbacks(backgroundLock)
        CoreRuntime.foreground(this)
        if (AppAccess.enter(this)) showLock() else showWeb()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (AppAccess.enter(this)) showLock()
        if (hasAccessiblePage()) {
            pairFlow?.scan?.acknowledgeReturn()
            postPreferences()
        }
        postKeyboard()
        drainScan()
    }

    override fun onPause() {
        resumed = false
        notebookSecrets.dismiss()
        closePairPaste()
        val flow = pairFlow
        if (flow?.scan?.returnedToCaller == true) completePair(flow, DocumentBridge.success(JSONObject.NULL))
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            notebookSecrets.clearExpired()
            drainScan()
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        updateChrome()
        if (hasAccessiblePage()) postPreferences()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (BuildConfig.DEBUG) Log.i("SSHDeck", "trim_memory_level=$level")
    }

    override fun onStop() {
        val scanning = pairFlow?.scan?.ownsForeground == true
        if (!scanning) pairFlow?.let { completePair(it, DocumentBridge.success(JSONObject.NULL)) }
        started = false
        CoreRuntime.background(this)
        if (!isChangingConfigurations && !scanning) {
            AppAccess.leave()
            if (AppAccess.enabled(this)) root.postDelayed(backgroundLock, AppAccess.timeout(this) * 1000L)
        }
        super.onStop()
    }

    internal fun hasAccessiblePage() = started && web != null && !showingLock && !AppAccess.locked(this)

    internal fun acceptsResponse(sink: (String) -> Unit): Boolean =
        !isDestroyed && pageSink === sink && !showingLock && !AppAccess.locked(this)

    @Suppress("DEPRECATION")
    private fun showWeb() {
        showingLock = false
        biometricPrompt?.cancelAuthentication()
        biometricPrompt = null
        val existing = web
        if (existing != null) {
            pageSink?.let { CoreRuntime.bind(this, it) }
            return
        }
        root.removeAllViews()
        val view = object : WebView(this) {
            override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
                val input = super.onCreateInputConnection(outAttrs)
                outAttrs.imeOptions = outAttrs.imeOptions or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
                return input
            }
        }
        web = view
        view.apply {
            setBackgroundColor(surface())
            if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                allowFileAccessFromFileURLs = false
                allowUniversalAccessFromFileURLs = false
                blockNetworkLoads = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                saveFormData = false
            }
            webViewClient = DeckWebClient(context, ::openChannel) {
                if (web === view) {
                    releaseWeb(rendererLost = true)
                    if (started && !AppAccess.locked(this@MainActivity)) showWeb()
                }
            }
        }
        root.addView(view, FrameLayout.LayoutParams(-1, -1))
        view.loadUrl(DeckWebClient.PAGE)
    }

    private fun openChannel(view: WebView) {
        if (view !== web || isDestroyed || endpoint != null) return
        val channel = view.createWebMessageChannel()
        val port = channel[0]
        endpoint = port
        val send: (String) -> Unit = { message ->
            if (endpoint === port) {
                try { port.postMessage(WebMessage(message)) }
                catch (_: IllegalStateException) { }
            }
        }
        pageSink = send
        port.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(port: WebMessagePort, message: WebMessage) {
                if (endpoint === port) message.data?.let { CoreRuntime.request(this@MainActivity, it, send) }
            }
        })
        view.postWebMessage(WebMessage("sshdeck", arrayOf(channel[1])), DeckWebClient.ORIGIN)
        if (hasAccessiblePage()) {
            CoreRuntime.bind(this, send)
            postKeyboard()
        }
    }

    private fun postKeyboard() {
        if (!hasAccessiblePage()) return
        val data = JSONObject().put("visible", keyboardVisible)
        pageSink?.invoke(JSONObject().put("event", "deck.keyboard").put("data", data).toString())
    }

    private fun releaseWeb(rendererLost: Boolean = false) {
        notebookSecrets.dismiss()
        pairFlow?.let(::clearPair)
        closePairPaste()
        CoreRuntime.unbind(this)
        val old = web
        web = null
        pageSink = null
        val port = endpoint
        endpoint = null
        if (!rendererLost) port?.close()
        if (old != null) { root.removeView(old); old.destroy() }
    }

    private fun showLock() {
        if (showingLock) return
        showingLock = true
        val epoch = ++lockEpoch
        releaseWeb()
        root.removeAllViews()
        updateChrome()

        val foreground = if (isLight()) Color.rgb(28, 28, 31) else Color.rgb(246, 246, 248)
        val frame = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        val title = TextView(this).apply { text = getString(R.string.app_name); textSize = 30f; setTextColor(foreground) }
        val label = TextView(this).apply { text = "应用已锁定"; textSize = 16f; setTextColor(foreground) }
        val password = EditText(this).apply {
            hint = "应用密码"
            contentDescription = "应用密码"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(true)
            setTextColor(foreground)
            setHintTextColor(if (isLight()) Color.DKGRAY else Color.LTGRAY)
            if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }
        val status = TextView(this).apply { setTextColor(foreground) }
        val unlock = Button(this).apply { text = "解锁"; minimumHeight = dp(48) }
        unlock.setOnClickListener {
            if (!started || epoch != lockEpoch) return@setOnClickListener
            val value = password.text.toString()
            password.text.clear()
            unlock.isEnabled = false
            authentication.execute {
                val accepted = AppAccess.verify(applicationContext, value)
                runOnUiThread {
                    if (!started || isDestroyed || epoch != lockEpoch || !showingLock) {
                        unlock.isEnabled = true
                    } else if (accepted) unlock(epoch)
                    else {
                        status.text = "密码不正确"
                        unlock.postDelayed({ unlock.isEnabled = true }, 500)
                    }
                }
            }
        }
        password.setOnEditorActionListener { _, _, _ -> unlock.performClick(); true }
        frame.addView(title)
        frame.addView(label)
        frame.addView(password, LinearLayout.LayoutParams(-1, dp(56)))
        frame.addView(unlock, LinearLayout.LayoutParams(-1, dp(52)))
        if (AppAccess.biometric(this) && DeviceSettings.canBiometric(this)) {
            frame.addView(Button(this).apply {
                text = "使用指纹或人脸"
                minimumHeight = dp(48)
                setOnClickListener { authenticateBiometric(epoch, status) }
            })
        }
        frame.addView(status)
        root.addView(frame, FrameLayout.LayoutParams(-1, -1))
        frame.isFocusableInTouchMode = true
        frame.requestFocus()
    }

    private fun authenticateBiometric(epoch: Int, status: TextView) {
        if (!started || !showingLock || !AppAccess.biometric(this)) return
        val prompt = BiometricPrompt(this, mainExecutorCompat(), object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                unlock(epoch)
            }
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                if (epoch == lockEpoch && errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON) status.text = "请使用应用密码解锁"
                biometricPrompt = null
            }
        })
        biometricPrompt = prompt
        prompt.authenticate(BiometricPrompt.PromptInfo.Builder()
            .setTitle("解锁 " + getString(R.string.app_name))
            .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK)
            .setNegativeButtonText("使用密码")
            .build())
    }

    private fun mainExecutorCompat() = androidx.core.content.ContextCompat.getMainExecutor(this)

    private fun unlock(epoch: Int) {
        if (!started || isDestroyed || !showingLock || epoch != lockEpoch) return
        lockEpoch++
        AppAccess.unlock()
        (getSystemService(INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager)
            .hideSoftInputFromWindow(root.windowToken, 0)
        showWeb()
    }

    internal fun nativeRequest(method: String, params: JSONObject, respond: (JSONObject) -> Unit): Boolean {
        try {
            when (method) {
                "app.haptic" -> {
                    MobileFeedback.play(root, params.optString("style"))
                    respond(DocumentBridge.success())
                }
                "app.privacy" -> respond(DocumentBridge.success(MobileFeedback.privacy(this, params)))
                "settings.get" -> respond(DocumentBridge.success(DeviceSettings.view(this)))
                "settings.save" -> {
                    DeviceSettings.save(this, params)
                    updateChrome()
                    respond(DocumentBridge.success(DeviceSettings.view(this)))
                }
                "settings.open" -> {
                    DeviceSettings.open(this, params.optString("target"))
                    respond(DocumentBridge.success())
                }
                "lock.save" -> saveLock(params, respond)
                "pair.scan", "pair.paste" -> beginPair(method == "pair.scan", respond)
                "document.config" -> documents.pickText(false, respond)
                "document.key" -> documents.pickText(true, respond)
                "document.upload" -> documents.upload(params, respond)
                "document.download" -> documents.download(params, respond)
                "clipboard.copy" -> respond(notebookSecrets.copyText(params))
                "clipboard.paste" -> respond(notebookSecrets.pasteText())
                "app.openLink" -> {
                    MobileFeedback.openLink(this, params)
                    respond(DocumentBridge.success())
                }
                "app.restart" -> {
                    if (!CoreRuntime.hasFailed()) { respond(errorReply("本地核心仍在运行")); return true }
                    startActivity(Intent(this, RestartActivity::class.java).putExtra("deck_pid", Process.myPid()))
                    finish()
                }
                else -> return notebookSecrets.request(method, params, respond)
            }
        } catch (_: Exception) {
            respond(errorReply("无法完成本机操作"))
        }
        return true
    }

    @Suppress("DEPRECATION")
    private fun beginPair(scan: Boolean, respond: (JSONObject) -> Unit) {
        val page = pageSink
        if (page == null || !resumed || !hasAccessiblePage() || pairFlow != null) {
            respond(errorReply("请返回设置后重试"))
            return
        }
        val flow = PairFlow(page, respond).also { pairFlow = it }
        try {
            if (scan) {
                val request = QrScanRequest(scanCode).also {
                    scanCode = if (scanCode == 65535) 100 else scanCode + 1
                    flow.scan = it
                }
                QrScanActivity.queue(request)
                startActivityForResult(Intent(this, QrScanActivity::class.java), request.code)
            } else showPairPaste(flow)
        } catch (_: Exception) {
            completePair(flow, errorReply(if (scan) "无法打开相机，请使用「粘贴配对链接导入」" else "无法打开配对输入框"))
        }
    }

    private fun showPairPaste(flow: PairFlow) {
        val input = EditText(this).apply {
            hint = "配对链接"
            contentDescription = "配对链接"
            isSaveEnabled = false
            setSaveFromParentEnabled(false)
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or
                InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or
                EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
            filters = arrayOf(InputFilter.LengthFilter(PairUri.MAX_LENGTH))
            if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            if (Build.VERSION.SDK_INT >= 29) importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO
        }
        val container = FrameLayout(this).apply {
            setPadding(dp(24), dp(4), dp(24), 0)
            addView(input, FrameLayout.LayoutParams(-1, -2))
        }
        var submitted = false
        val dialog = AlertDialog.Builder(this).setTitle("粘贴配对链接").setView(container)
            .setNegativeButton("取消", null)
            .setPositiveButton("继续") { _, _ ->
                submitted = true
                val uri = PairUri.parse(input.text.toString().trim())
                input.text.clear()
                if (uri == null) completePair(flow, errorReply("配对链接无效"))
                else previewPair(flow, uri)
            }.create()
        pairDialog = dialog
        pairInput = input
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)
        dialog.setOnDismissListener {
            input.text.clear()
            if (pairDialog === dialog) {
                pairDialog = null
                pairInput = null
            }
            if (!submitted) completePair(flow, DocumentBridge.success(JSONObject.NULL))
        }
        input.setOnEditorActionListener { _, action, _ ->
            if (action != EditorInfo.IME_ACTION_DONE) false
            else { dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick(); true }
        }
        input.requestFocus()
        dialog.show()
    }

    private fun closePairPaste() {
        pairInput?.text?.clear()
        pairDialog?.dismiss()
    }

    private fun drainScan() {
        val flow = pairFlow ?: return
        val scan = flow.scan ?: return
        if (!flow.scanReturned || !resumed || !hasWindowFocus()) return
        val uri = scan.uri
        val error = scan.error
        scan.clear()
        flow.scan = null
        if (uri != null) previewPair(flow, uri)
        else completePair(flow, if (error == null) DocumentBridge.success(JSONObject.NULL) else errorReply(error))
    }

    private fun previewPair(flow: PairFlow, uri: PairUri) {
        if (!resumed || !canCompletePair(flow)) {
            clearPair(flow)
            return
        }
        CoreRuntime.privateCall("config.pairPreview", JSONObject().put("uri", uri.forPrivateRpc())) { reply ->
            val preview = reply.optJSONObject("result")
            if (!resumed || !canCompletePair(flow)) {
                preview?.optString("pairId")?.takeIf { it.isNotEmpty() }?.let {
                    CoreRuntime.privateCall("config.pairCancel", JSONObject().put("pairId", it)) {}
                }
                completePair(flow, DocumentBridge.success(JSONObject.NULL))
                return@privateCall
            }
            val fields = listOf("pairId", "source", "hosts", "existingHosts", "newHosts", "updatedHosts", "tunnels",
                "credentials", "privateKeys", "skipped", "notebook", "notebookCredentials", "devices", "deviceCredentials")
            val safe = JSONObject()
            if (preview != null) for (field in fields) safe.put(field, preview.opt(field))
            val result = if (preview != null) DocumentBridge.success(safe)
                else errorReply(reply.optJSONObject("error")?.optString("message") ?: "无法生成配对预览")
            completePair(flow, result)
        }
    }

    private fun canCompletePair(flow: PairFlow) =
        pairFlow === flow && pageSink === flow.page && hasAccessiblePage()

    private fun clearPair(flow: PairFlow) {
        flow.scan?.let {
            QrScanActivity.unqueue(it)
            it.clear()
        }
        if (pairFlow === flow) pairFlow = null
    }

    private fun completePair(flow: PairFlow, result: JSONObject) {
        val deliver = canCompletePair(flow)
        clearPair(flow)
        if (deliver) flow.respond(result)
    }

    private fun saveLock(params: JSONObject, respond: (JSONObject) -> Unit) {
        val oldPage = pageSink
        authentication.execute {
            val result = try {
                AppAccess.configure(applicationContext, params.optBoolean("enabled"), params.optString("password"),
                    params.optString("current"), params.optInt("timeout", AppAccess.DEFAULT_TIMEOUT),
                    params.optBoolean("biometric") && DeviceSettings.canBiometric(applicationContext))
                null
            } catch (error: IllegalArgumentException) { error.message ?: "应用锁设置无效" }
              catch (_: Exception) { "无法保存应用锁设置" }
            runOnUiThread {
                if (result != null) respond(errorReply(result))
                else if (started && oldPage === pageSink && !showingLock) {
                    AppAccess.unlock()
                    respond(DocumentBridge.success(DeviceSettings.view(this)))
                }
            }
        }
    }

    private fun postPreferences() {
        pageSink?.invoke(JSONObject().put("event", "preferences.changed").put("data", DeviceSettings.view(this)).toString())
    }

    fun withNotificationPermission(callback: (Boolean) -> Unit) {
        if (CoreRuntime.notificationsAllowed()) callback(true)
        else if (Build.VERSION.SDK_INT >= 33 && permissionRequest == null &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            permissionRequest = callback
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 71)
        } else callback(false)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 71) {
            val callback = permissionRequest
            permissionRequest = null
            callback?.invoke(CoreRuntime.notificationsAllowed())
        }
    }

    @Deprecated("Activity result dispatch for the Storage Access Framework")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (rdp.result(requestCode, resultCode)) return
        val flow = pairFlow
        if (flow != null && flow.scan?.code == requestCode) {
            if (resultCode != RESULT_OK) flow.scan?.clear()
            flow.scanReturned = true
            drainScan()
        } else if (!documents.result(requestCode, resultCode, data)) super.onActivityResult(requestCode, resultCode, data)
    }

    @Deprecated("Legacy back dispatch for the companion navigation")
    override fun onBackPressed() {
        val view = web
        if (!hasAccessiblePage() || view == null) super.onBackPressed()
        else view.evaluateJavascript("window.sshDeckBack?.() === true") { handled ->
            if (handled != "true" && !isFinishing) super.onBackPressed()
        }
    }

    override fun onDestroy() {
        root.removeCallbacks(backgroundLock)
        biometricPrompt?.cancelAuthentication()
        permissionRequest = null
        documents.destroy()
        CoreRuntime.background(this)
        releaseWeb()
        super.onDestroy()
    }

    private fun isLight(): Boolean = when (DeviceSettings.theme(this)) {
        "light" -> true
        "dark" -> false
        else -> resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK != Configuration.UI_MODE_NIGHT_YES
    }

    private fun surface() = if (isLight()) Color.rgb(246, 246, 248) else Color.rgb(28, 28, 31)
    private fun dp(value: Int) = (value * resources.displayMetrics.density + .5f).toInt()

    private fun updateChrome() {
        root.setBackgroundColor(surface())
        if (Build.VERSION.SDK_INT >= 30) {
            val bars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (isLight()) bars else 0, bars)
        }
    }

    private companion object {
        val authentication = Executors.newSingleThreadExecutor()
    }
}
