package dev.sshdeck.android

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom

internal data class SessionCounts(val terminals: Int = 0, val tunnels: Int = 0, val pending: Int = 0) {
    val active: Boolean get() = terminals + tunnels + pending > 0
}

/** One Node thread and one authenticated socket for the lifetime of the app process. */
internal object CoreRuntime {
    private val main = Handler(Looper.getMainLooper())
    private val webMethods = setOf(
        "deck.config", "deck.status", "deck.disconnect", "host.save", "host.diagnose", "config.import",
        "config.pairCommit", "config.pairCancel",
        "app.capabilities", "ui.lite", "traffic.live",
        "sshConfig.preview", "sshConfig.import", "sshConfig.export",
        "disks.list", "disks.mount", "disks.unmount", "disks.eject",
        "devices.list", "devices.save", "devices.delete", "devices.wake", "devices.open", "devices.close",
        "tunnel.save", "tunnel.start", "tunnel.stop", "tunnel.remove", "tunnel.groupStart", "tunnel.groupStop",
        "term.open", "term.reconnect", "term.close", "term.attach", "term.detach", "term.write", "term.resize", "term.ack",
        "notebook.list", "notebook.save", "notebook.delete", "notebook.sendSecret",
        "mon.watch", "mon.unwatch", "mon.patrol", "mon.stopPatrol", "ports.list", "prompt.answer",
        "files.list", "files.text", "files.image", "files.rename", "files.remove",
        "jobs.list", "jobs.log", "jobs.stop", "containers.list", "containers.action",
        "services.list", "services.action", "logs.open", "logs.close",
    )
    private val starters = setOf("term.open", "term.reconnect", "tunnel.start", "tunnel.groupStart")
    private lateinit var context: Context
    private var link: CoreSocket? = null
    private var readiness: JSONObject? = null
    private var network: DefaultNetwork? = null
    private var networkOnline: Boolean? = null
    private var failed = false
    private var foreground: Activity? = null
    private var page: ((String) -> Unit)? = null
    private var counts = SessionCounts()
    private var service: SessionService? = null
    private var launchingService = false
    private val waitingForService = mutableListOf<(Boolean) -> Unit>()
    private var restorationStarted = false
    private var restorationHold = false

    private external fun runNode(entry: String, data: String, socket: String, token: String, cache: String): Int

    fun start(application: Context) {
        if (::context.isInitialized) return
        val started = SystemClock.elapsedRealtime()
        context = application.applicationContext
        network = DefaultNetwork(context, main) { transport, online ->
            networkOnline = online
            if (BuildConfig.DEBUG) Log.i("SSHDeck", "network_transport=$transport")
            sendNetworkState()
        }.also { it.start() }
        val data = File(context.noBackupFilesDir, "deck")
        val socketPath = File(data, "core.sock").absolutePath
        val token = ByteArray(32).also(SecureRandom()::nextBytes).joinToString("") { "%02x".format(it) }
        Thread({
            try {
                check(data.isDirectory || data.mkdirs())
                DocumentBridge.clearInterruptedTransfers(context)
                val entry = extractRuntime()
                System.loadLibrary("deck_jni")
                runNode(entry.absolutePath, data.absolutePath, socketPath, token, context.cacheDir.absolutePath)
            } catch (_: LinkageError) {
                Log.e("SSHDeck", "Node native library could not be loaded")
            } catch (_: Exception) {
                Log.e("SSHDeck", "Node runtime could not start")
            } finally {
                main.post { fail() }
            }
        }, "sshdeck-node").start()
        link = CoreSocket(socketPath, token, { info ->
            if (!failed) {
                readiness = info
                if (BuildConfig.DEBUG) {
                    Log.i("SSHDeck", "core_ready_ms=" + (SystemClock.elapsedRealtime() - started) +
                        " node=" + info.getString("node") +
                        " ssh2_native=" + info.getBoolean("ssh2Native") +
                        " cpu_features=" + info.getBoolean("cpuFeatures"))
                }
                sendNetworkState()
                event("deck.ready", info)
                updateVisibility()
                maybeRestore()
            }
        }, { message ->
            if (!failed) {
                if (message.optString("event") == "deck.state") updateCounts(message.getJSONObject("data"))
                page?.invoke(message.toString())
            }
        }, ::fail)
    }

    private fun extractRuntime(): File {
        val update = context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime
        val root = File(context.codeCacheDir, "node-$update")
        val complete = File(root, ".complete")
        if (!complete.isFile) {
            copyAssets("runtime", root)
            complete.createNewFile()
            context.codeCacheDir.listFiles()?.filter { it != root && it.name.startsWith("node-") }
                ?.forEach { it.deleteRecursively() }
        }
        return File(root, "start.cjs")
    }

    private fun copyAssets(path: String, destination: File) {
        val children = context.assets.list(path).orEmpty()
        if (children.isEmpty()) {
            context.assets.open(path).use { input -> destination.outputStream().use(input::copyTo) }
        } else {
            check(destination.isDirectory || destination.mkdirs())
            for (child in children) copyAssets("$path/$child", File(destination, child))
        }
    }

    private fun fail() {
        if (failed) return
        failed = true
        network?.stop()
        network = null
        readiness = null
        counts = SessionCounts()
        restorationHold = false
        completeServiceStart(false)
        reconcileService()
        event("deck.failed", JSONObject())
    }

    private fun sendNetworkState() {
        val online = networkOnline ?: return
        if (readiness != null) link?.call("deck.networkChanged", JSONObject().put("online", online))
    }

    fun foreground(activity: Activity) {
        foreground = activity
        notificationPolicyChanged()
        maybeRestore()
    }

    fun bind(activity: Activity, send: (String) -> Unit) {
        if (foreground !== activity) return
        page = send
        if (failed) event("deck.failed", JSONObject())
        readiness?.let { event("deck.ready", it); updateVisibility() }
    }

    fun background(activity: Activity) {
        if (foreground !== activity) return
        foreground = null
        event("deck.hidden", JSONObject())
        page = null
        updateVisibility()
    }

    fun unbind(activity: Activity) {
        if (foreground !== activity) return
        page = null
        updateVisibility()
    }

    private fun updateVisibility() {
        if (readiness == null) return
        val target = page
        link?.call("deck.visible", JSONObject().put("visible", target != null)) { reply ->
            val result = reply.optJSONObject("result") ?: return@call
            updateCounts(result.getJSONObject("status"))
            if (page === target) event("deck.visible", result)
        }
    }

    fun request(activity: MainActivity, message: String, send: (String) -> Unit) {
        // A device may contain up to 100 RemoteApp entries with paths and arguments.
        if (message.length > 768 * 1024) {
            val requestId = Regex("""^\{"id":([1-9][0-9]{0,9}),""").find(message.take(32))?.groupValues?.get(1)?.toIntOrNull()
            if (requestId != null && activity.acceptsResponse(send)) {
                send(errorReply("请求内容过长").put("id", requestId).toString())
            }
            return
        }
        val body = try { JSONObject(message) } catch (_: Exception) { return }
        val method = body.optString("method")
        val id = body.optInt("id")
        if (id <= 0) return
        val params = body.optJSONObject("params") ?: JSONObject()
        val respond: (JSONObject) -> Unit = { result ->
            if (activity.acceptsResponse(send)) send(result.put("id", id).toString())
        }
        if (method != "devices.save" && message.length > 160 * 1024) {
            respond(errorReply("请求内容过长"))
            return
        }
        val inForeground = foreground === activity && page === send && activity.hasAccessiblePage()
        if (!activity.acceptsResponse(send)) return
        if (inForeground && activity.nativeRequest(method, params, respond)) return
        if (method !in webMethods || readiness == null) {
            respond(errorReply(if (readiness == null) "本地核心未就绪" else "操作不可用"))
            return
        }
        if (!inForeground && method != "deck.config" && method != "deck.status") {
            if (method != "term.ack") respond(errorReply("请返回应用后重试"))
            return
        }
        if (method == "term.ack") {
            link?.call(method, params)
        } else if (method == "devices.open") {
            // Direct RDP does not need a foreground service. The core must check the persisted route.
            privateCall(method, params.put("directOnly", true)) { reply ->
                val result = reply.optJSONObject("result")
                val current = foreground === activity && page === send && activity.hasAccessiblePage()
                when {
                    reply.has("error") -> respond(reply)
                    result?.optBoolean("needsForward") != true -> respond(activity.rdp.launch(params, result, current))
                    !current -> respond(errorReply("请返回应用后重试"))
                    else -> startSession(activity, send, method, params.put("directOnly", false), respond)
                }
            }
        } else if (method in starters) {
            startSession(activity, send, method, params, respond)
        } else {
            link?.call(method, params, respond)
        }
    }

    private fun startSession(
        activity: MainActivity,
        send: (String) -> Unit,
        method: String,
        params: JSONObject,
        respond: (JSONObject) -> Unit,
    ) {
        activity.withNotificationPermission { permitted ->
            if (!permitted || foreground !== activity || page !== send || !activity.hasAccessiblePage()) {
                respond(errorReply("建立连接前请允许通知并启用「SSH 连接」通知类别"))
            } else {
                counts = counts.copy(pending = counts.pending + 1)
                val begin: (Boolean) -> Unit = { started ->
                    if (!started || foreground !== activity || page !== send || !activity.hasAccessiblePage()) {
                        counts = counts.copy(pending = (counts.pending - 1).coerceAtLeast(0))
                        reconcileService()
                        respond(errorReply("无法在前台建立连接"))
                    } else privateCall(method, params) { reply ->
                        if (method == "devices.open" && !reply.has("error")) {
                            val current = foreground === activity && page === send && notificationsAllowed()
                            respond(activity.rdp.launch(params, reply.optJSONObject("result"), current))
                        } else respond(reply)
                        refreshCounts {
                            counts = counts.copy(pending = (counts.pending - 1).coerceAtLeast(0))
                        }
                    }
                }
                if (!reconcileService()) begin(false)
                else if (service != null) begin(true)
                else waitingForService.add(begin)
            }
        }
    }

    fun disconnect() {
        restorationStarted = true
        restorationHold = false
        privateCall("deck.disconnect", JSONObject()) { reply ->
            if (reply.has("error")) refreshCounts()
        }
    }

    fun privateCall(method: String, params: JSONObject, callback: (JSONObject) -> Unit) {
        val current = link
        if (readiness == null || current == null) callback(errorReply("本地核心未就绪"))
        else current.call(method, params, callback)
    }

    fun hasFailed(): Boolean = failed

    fun notificationPolicyChanged() {
        if (currentCounts().active && !notificationsAllowed()) suspendForPolicy()
    }

    fun blockedLegacyStickyStart(): Boolean = foreground == null && Build.VERSION.SDK_INT in 28..33 &&
        context.getSystemService(ActivityManager::class.java).isBackgroundRestricted

    private fun event(name: String, data: JSONObject) {
        page?.invoke(JSONObject().put("event", name).put("data", data).toString())
    }

    private fun updateCounts(status: JSONObject) {
        readiness?.put("autoTunnels", status.optInt("autoTunnels"))
        counts = counts.copy(terminals = status.getInt("sessions"), tunnels = status.getInt("forwards"))
        reconcileService()
    }

    fun notificationsAllowed(): Boolean {
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) return false
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return false
        // The service creates the channel on its first start. A later block must prevent new starts.
        return Build.VERSION.SDK_INT < 26 ||
            manager.getNotificationChannel(SessionService.CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    private fun reconcileService(): Boolean {
        val current = currentCounts()
        if (!current.active) {
            val idleService = service
            service = null
            idleService?.stopSelf()
            return true
        }
        service?.let { it.update(current); return true }
        if (launchingService) return true
        if (foreground == null || !notificationsAllowed()) return false
        val intent = Intent(context, SessionService::class.java)
        return try {
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
            launchingService = true
            true
        } catch (_: IllegalStateException) { false }
          catch (_: SecurityException) { false }
    }

    fun currentCounts(): SessionCounts = if (restorationHold) counts.copy(pending = counts.pending + 1) else counts

    fun serviceBoot(context: Context, sticky: Boolean) {
        start(context)
        if (sticky && !failed && !restorationStarted) restorationHold = true
    }

    private fun maybeRestore() {
        val info = readiness ?: return
        if (restorationStarted) return
        if (info.optInt("autoTunnels") == 0) {
            restorationStarted = true
            restorationHold = false
            reconcileService()
            return
        }
        if (!notificationsAllowed()) {
            restorationHold = false
            reconcileService()
            return
        }
        if (service == null) {
            if (foreground != null) {
                restorationHold = true
                if (!reconcileService()) restorationHold = false
            }
            return
        }
        restorationStarted = true
        restorationHold = true
        privateCall("deck.restore", JSONObject()) { reply ->
            restorationHold = false
            val status = reply.optJSONObject("result")
            if (status != null) updateCounts(status) else reconcileService()
        }
    }

    fun serviceStarted(instance: SessionService) {
        service = instance
        completeServiceStart(true)
        maybeRestore()
        reconcileService()
    }

    fun serviceDeclined() {
        restorationHold = false
        completeServiceStart(false)
        suspendForPolicy()
    }

    private fun suspendForPolicy() {
        restorationHold = false
        restorationStarted = false
        if (readiness != null) privateCall("deck.disconnect", JSONObject()) { refreshCounts() }
    }

    private fun completeServiceStart(started: Boolean) {
        launchingService = false
        val waiting = waitingForService.toList()
        waitingForService.clear()
        for (next in waiting) next(started)
    }

    fun serviceStopped(instance: SessionService) {
        if (service !== instance) return
        service = null
        if (!reconcileService()) suspendForPolicy()
    }

    fun refreshCounts(beforeUpdate: () -> Unit = {}) {
        privateCall("deck.status", JSONObject()) { reply ->
            beforeUpdate()
            reply.optJSONObject("result")?.let(::updateCounts) ?: reconcileService()
        }
    }
}
