package dev.sshdeck.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper

class SessionService : Service() {
    private val manager get() = getSystemService(NotificationManager::class.java)
    private var shownText: String? = null
    private var pendingText: String? = null
    private val handler = Handler(Looper.getMainLooper())
    private val refreshNotification = Runnable {
        pendingText = null
        val counts = CoreRuntime.currentCounts()
        if (counts.active) {
            manager.notify(NOTIFICATION_ID, notification(counts))
            shownText = notificationText(counts)
        }
    }
    private val checkLegacyNotifications = object : Runnable {
        override fun run() {
            CoreRuntime.notificationPolicyChanged()
            handler.postDelayed(this, 15_000)
        }
    }
    private val notificationBlocks = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            CoreRuntime.notificationPolicyChanged()
        }
    }

    @Suppress("DEPRECATION")
    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "SSH 连接", NotificationManager.IMPORTANCE_LOW),
            )
        }
        if (Build.VERSION.SDK_INT >= 28) {
            val filter = IntentFilter(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED).apply {
                addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED)
            }
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(notificationBlocks, filter, RECEIVER_NOT_EXPORTED)
            else registerReceiver(notificationBlocks, filter)
        } else {
            handler.postDelayed(checkLegacyNotifications, 15_000)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        CoreRuntime.serviceBoot(this, sticky = intent == null)
        if (intent == null && CoreRuntime.blockedLegacyStickyStart()) {
            CoreRuntime.serviceDeclined()
            stopSelf(startId)
            return START_NOT_STICKY
        }
        val counts = CoreRuntime.currentCounts()
        val notification = notification(counts)
        val promoted = try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
                foregroundServiceType == ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            } else {
                startForeground(NOTIFICATION_ID, notification)
                true
            }
        } catch (_: IllegalStateException) {
            false
        } catch (_: SecurityException) {
            false
        }
        if (!promoted || !CoreRuntime.notificationsAllowed()) {
            CoreRuntime.serviceDeclined()
            stopSelf(startId)
            return START_NOT_STICKY
        }
        shownText = notificationText(counts)
        pendingText = null
        handler.removeCallbacks(refreshNotification)
        CoreRuntime.serviceStarted(this)
        if (intent?.action == DISCONNECT) CoreRuntime.disconnect()
        return START_STICKY
    }

    internal fun update(counts: SessionCounts) {
        val text = notificationText(counts)
        if (pendingText == text || (pendingText == null && shownText == text)) return
        handler.removeCallbacks(refreshNotification)
        // Coalesce pending and established state so Android's update limit cannot retain old counts.
        pendingText = text.takeUnless { it == shownText }
        if (pendingText != null) handler.postDelayed(refreshNotification, 300)
    }

    private fun notificationText(counts: SessionCounts): String =
        if (counts.terminals == 0 && counts.tunnels == 0 && counts.pending > 0) "正在建立 SSH 连接"
        else "终端 ${counts.terminals} · 隧道 ${counts.tunnels} · 后台保持连接"

    @Suppress("DEPRECATION")
    private fun notification(counts: SessionCounts): Notification {
        val show = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val disconnect = PendingIntent.getService(this, 1, Intent(this, SessionService::class.java)
            .setAction(DISCONNECT), PendingIntent.FLAG_IMMUTABLE)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL)
            else Notification.Builder(this)
        return builder.setSmallIcon(R.drawable.deck_notification)
            .setContentTitle(getString(R.string.app_name) + " · SSH 连接")
            .setContentText(notificationText(counts))
            .setContentIntent(show)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "全部断开", disconnect).build())
            .build()
    }

    override fun onDestroy() {
        handler.removeCallbacks(refreshNotification)
        if (Build.VERSION.SDK_INT >= 28) unregisterReceiver(notificationBlocks)
        else handler.removeCallbacks(checkLegacyNotifications)
        stopForeground(STOP_FOREGROUND_REMOVE)
        CoreRuntime.serviceStopped(this)
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        CoreRuntime.refreshCounts()
        super.onTaskRemoved(rootIntent)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    internal companion object {
        const val CHANNEL = "ssh_sessions"
        private const val NOTIFICATION_ID = 401
        private const val DISCONNECT = "dev.sshdeck.android.DISCONNECT"
    }
}
