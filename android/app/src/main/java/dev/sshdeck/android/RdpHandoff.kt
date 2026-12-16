package dev.sshdeck.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import org.json.JSONObject

internal class RdpHandoff(private val activity: MainActivity, private val accessible: () -> Boolean) {
    private var pending: Uri? = null

    /** Accept only the authenticated core reply. Neither a URI nor RDP text comes from the WebView. */
    fun launch(params: JSONObject, result: JSONObject?, current: Boolean): JSONObject {
        if (result == null) return errorReply("无法生成远程桌面文件")
        val forwarded = result.optBoolean("forwarded")
        val id = params.optString("id")
        val address = result.optString("address")
        val port = result.optInt("port")
        val created = forwarded && !result.optBoolean("reused")
        val unused = {
            if (created) {
                val target = JSONObject().put("id", id).put("port", port)
                CoreRuntime.privateCall("devices.close", target) { CoreRuntime.refreshCounts() }
            }
        }
        if (!current || !accessible() || activity.isFinishing || pending != null) {
            unused()
            return errorReply("请返回远程桌面页面后重试")
        }
        return try {
            val profile = result.getString("rdp")
            RdpProfile.check(profile, address, port, forwarded)
            val uri = RdpFileProvider.issue(activity, profile, unused)
            pending = uri
            start(uri, params.optBoolean("share"))
            DocumentBridge.success(JSONObject().put("address", address).put("port", port).put("forwarded", forwarded))
        } catch (error: Exception) {
            pending?.let { RdpFileProvider.cancel(activity, it) } ?: unused()
            pending = null
            if (error is ActivityNotFoundException) errorReply("未找到兼容的远程桌面客户端，可改用分享 .rdp")
            else errorReply("无法打开远程桌面文件")
        }
    }

    @Suppress("DEPRECATION")
    private fun start(uri: Uri, share: Boolean) {
        val intent = Intent().apply {
            if (share) {
                action = Intent.ACTION_SEND
                type = RdpFileProvider.MIME
                putExtra(Intent.EXTRA_STREAM, uri)
            } else {
                action = Intent.ACTION_VIEW
                setDataAndType(uri, RdpFileProvider.MIME)
            }
            clipData = ClipData.newRawUri("Soleil RDP", uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        if (share) activity.startActivityForResult(Intent.createChooser(intent, "分享 .rdp 文件"), REQUEST)
        else try {
            activity.startActivityForResult(intent, REQUEST)
        } catch (_: ActivityNotFoundException) {
            activity.startActivityForResult(intent.setDataAndType(uri, "application/rdp"), REQUEST)
        }
    }

    fun result(request: Int, result: Int): Boolean {
        if (request != REQUEST) return false
        val uri = pending
        pending = null
        if (uri != null && result == Activity.RESULT_CANCELED) {
            // Some clients return before a worker has opened the URI. Never close an already read session.
            val app = activity.applicationContext
            Handler(Looper.getMainLooper()).postDelayed({ RdpFileProvider.cancel(app, uri) }, 2_000L)
        }
        return true
    }

    private companion object { const val REQUEST = 95 }
}
