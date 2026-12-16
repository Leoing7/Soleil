package dev.sshdeck.android

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors

internal class DocumentBridge(private val activity: MainActivity) {
    private val resolver get() = activity.contentResolver
    private class Selection(val finish: (Uri?) -> Unit)
    private var pending: Selection? = null

    @Suppress("DEPRECATION")
    private fun select(intent: Intent, finish: (Uri?) -> Unit) {
        check(pending == null) { "请先完成当前文件选择" }
        pending = Selection(finish)
        try { activity.startActivityForResult(intent, REQUEST) }
        catch (error: Exception) { pending = null; throw error }
    }

    fun result(request: Int, result: Int, intent: Intent?): Boolean {
        if (request != REQUEST) return false
        val selected = pending
        pending = null
        val uri = intent?.data?.takeIf { result == Activity.RESULT_OK && it.scheme == "content" }
        // The picker returns across Activity lifecycle callbacks. Deliver after onStart has restored the page.
        activity.window.decorView.post { selected?.finish?.invoke(uri) }
        return true
    }

    fun destroy() {
        val selected = pending
        pending = null
        selected?.finish?.invoke(null)
    }

    fun pickText(privateKey: Boolean, respond: (JSONObject) -> Unit) {
        select(openDocument(), pick@{ uri ->
            if (uri == null || !activity.hasAccessiblePage()) { respond(success(JSONObject.NULL)); return@pick }
            val max = if (privateKey) 128 * 1024 else 1024 * 1024
            work(respond, "无法读取所选文件") {
                val data = resolver.openInputStream(uri)?.use { input ->
                    val bytes = ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        if (bytes.size() + count > max) throw IOException("文件超过大小限制")
                        bytes.write(buffer, 0, count)
                    }
                    bytes.toString(Charsets.UTF_8.name()).removePrefix("\uFEFF")
                } ?: throw IOException()
                val name = if (privateKey) displayName(uri) else ""
                activity.runOnUiThread {
                    if (!activity.hasAccessiblePage()) respond(errorReply("请解锁应用后重试"))
                    else if (privateKey) respond(success(JSONObject().put("name", name).put("text", data)))
                    else CoreRuntime.privateCall("config.preview", JSONObject().put("text", data), respond)
                }
            }
        })
    }

    fun upload(params: JSONObject, respond: (JSONObject) -> Unit) {
        select(openDocument(), pick@{ uri ->
            if (uri == null || !activity.hasAccessiblePage()) { respond(success(JSONObject.NULL)); return@pick }
            work(respond, "无法准备所选文件") {
                val directory = transferDirectory()
                try {
                    val name = displayName(uri)
                    val local = File(directory, name)
                    resolver.openInputStream(uri)?.use { input -> local.outputStream().use(input::copyTo) }
                        ?: throw IOException()
                    activity.runOnUiThread {
                        if (!activity.hasAccessiblePage()) {
                            directory.deleteRecursively()
                            respond(errorReply("请解锁应用后重试"))
                        } else {
                            params.put("name", name).put("transfer", directory.name)
                            CoreRuntime.privateCall("transfer.upload", params) { reply ->
                                directory.deleteRecursively()
                                respond(reply)
                            }
                        }
                    }
                } catch (error: Exception) {
                    directory.deleteRecursively()
                    throw error
                }
            }
        })
    }

    fun download(params: JSONObject, respond: (JSONObject) -> Unit) {
        val dir = transferDirectory()
        val name = safeName(params.optString("name"))
        val target = File(dir, name)
        params.put("name", name).put("transfer", dir.name)
        CoreRuntime.privateCall("transfer.download", params, transfer@{ reply ->
            if (reply.has("error")) {
                dir.deleteRecursively()
                respond(reply)
                return@transfer
            }
            if (Build.VERSION.SDK_INT >= 29) work(respond, "无法保存到下载目录") {
                try {
                    publishDownload(target)
                    activity.runOnUiThread { respond(success(JSONObject().put("name", name))) }
                } finally { dir.deleteRecursively() }
            } else {
                if (!activity.hasAccessiblePage()) {
                    dir.deleteRecursively()
                    respond(errorReply("请返回应用后保存"))
                    return@transfer
                }
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mime(target)).putExtra(Intent.EXTRA_TITLE, name)
                try {
                    select(intent) { uri ->
                        if (uri == null || !activity.hasAccessiblePage()) {
                            dir.deleteRecursively()
                            respond(success(JSONObject.NULL))
                        } else work(respond, "无法保存文件") {
                            try {
                                copyToUri(target, uri)
                                activity.runOnUiThread { respond(success(JSONObject().put("name", name))) }
                            } finally { dir.deleteRecursively() }
                        }
                    }
                } catch (_: Exception) {
                    dir.deleteRecursively()
                    respond(errorReply("无法打开系统保存界面"))
                }
            }
        })
    }

    @android.annotation.TargetApi(29)
    private fun publishDownload(file: File) {
        val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
            put(MediaStore.MediaColumns.MIME_TYPE, mime(file))
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values) ?: throw IOException()
        try {
            copyToUri(file, uri)
            val ready = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            check(resolver.update(uri, ready, null, null) == 1)
        } catch (error: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw error
        }
    }

    private fun copyToUri(file: File, uri: Uri) {
        resolver.openOutputStream(uri, "w")?.use { output -> file.inputStream().use { it.copyTo(output) } }
            ?: throw IOException()
    }

    private fun openDocument() = Intent(Intent.ACTION_OPEN_DOCUMENT)
        .setType("*/*").addCategory(Intent.CATEGORY_OPENABLE)

    private fun transferDirectory() = File(activity.cacheDir, TRANSFERS + "/" + UUID.randomUUID()).apply {
        check(mkdirs())
    }

    private fun displayName(uri: Uri): String {
        val value = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        }
        return safeName(value ?: "文件")
    }

    private fun safeName(name: String): String {
        val clean = name.map { if (it == '/' || it == '\\' || it.isISOControl()) '_' else it }
            .joinToString("").trim().take(120)
        return if (clean.isBlank() || clean == "." || clean == "..") "文件" else clean
    }

    private fun mime(file: File) = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
        ?: "application/octet-stream"

    private fun work(respond: (JSONObject) -> Unit, message: String, operation: () -> Unit) {
        worker.execute {
            try { operation() }
            catch (_: Exception) { activity.runOnUiThread { respond(errorReply(message)) } }
        }
    }

    companion object {
        private const val REQUEST = 94
        private const val TRANSFERS = "deck-transfers"
        private val worker = Executors.newSingleThreadExecutor()

        fun clearInterruptedTransfers(context: Context) {
            File(context.cacheDir, TRANSFERS).deleteRecursively()
        }

        fun success(data: Any = true) = JSONObject().put("result", data)
    }
}
