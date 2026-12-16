package dev.sshdeck.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileNotFoundException
import java.util.UUID

/** One exact URI, one read-only open. A descriptor remains readable after unlink. */
class RdpFileProvider : FileProvider() {
    override fun onCreate(): Boolean {
        // A process restart invalidates all in-memory grants, including interrupted handoffs.
        directory(requireNotNull(context)).listFiles()?.filter { it.extension == "rdp" }?.forEach { it.delete() }
        return super.onCreate()
    }

    override fun getType(uri: Uri) = MIME

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val grant = synchronized(grants) {
            val candidate = grants[uri]
            if (mode != "r" || candidate == null || SystemClock.elapsedRealtime() >= candidate.deadline) {
                throw FileNotFoundException("Connection link unavailable")
            }
            grants.remove(uri)
            candidate
        }
        var opened = false
        try {
            val descriptor = super.openFile(uri, "r") ?: throw FileNotFoundException("Connection link unavailable")
            opened = true
            return descriptor
        } finally {
            grant.file.delete()
            main.post {
                revoke(requireNotNull(context), uri)
                if (!opened) grant.unused()
            }
        }
    }

    companion object {
        internal const val MIME = "application/x-rdp"
        private const val TTL = 120_000L
        private val main = Handler(Looper.getMainLooper())
        private class Grant(val file: File, val unused: () -> Unit) {
            val deadline = SystemClock.elapsedRealtime() + TTL
        }
        private val grants = mutableMapOf<Uri, Grant>()
        private fun directory(context: Context) = File(context.cacheDir, "soleil-rdp")

        internal fun issue(context: Context, profile: String, unused: () -> Unit): Uri {
            val app = context.applicationContext
            val dir = directory(app)
            check(dir.isDirectory || dir.mkdirs())
            val file = File(dir, UUID.randomUUID().toString() + ".rdp")
            check(file.createNewFile())
            try {
                file.writeText(profile, Charsets.UTF_8)
                val uri = getUriForFile(app, app.packageName + ".rdp", file)
                synchronized(grants) { grants[uri] = Grant(file, unused) }
                main.postDelayed({ cancel(app, uri) }, TTL)
                return uri
            } catch (error: Exception) {
                file.delete()
                throw error
            }
        }

        private fun revoke(context: Context, uri: Uri) {
            try { context.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            catch (_: SecurityException) { /* The system may already have revoked a finished activity's grant. */ }
        }

        internal fun cancel(context: Context, uri: Uri) {
            val grant = synchronized(grants) { grants.remove(uri) } ?: return
            grant.file.delete()
            revoke(context, uri)
            grant.unused()
        }
    }
}
