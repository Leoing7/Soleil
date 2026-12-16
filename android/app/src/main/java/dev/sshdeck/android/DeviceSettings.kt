package dev.sshdeck.android

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.biometric.BiometricManager
import org.json.JSONObject

internal object DeviceSettings {
    private fun prefs(context: Context) = context.getSharedPreferences("deck-appearance", Context.MODE_PRIVATE)
    fun theme(context: Context) = prefs(context).getString("theme", "system") ?: "system"
    fun font(context: Context) = prefs(context).getInt("font", 14)
    fun canBiometric(context: Context) = BiometricManager.from(context)
        .canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK) == BiometricManager.BIOMETRIC_SUCCESS

    fun view(context: Context): JSONObject {
        val power = context.getSystemService(PowerManager::class.java)
        val activity = context.getSystemService(ActivityManager::class.java)
        return JSONObject()
            .put("theme", theme(context))
            .put("systemDark", (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)
            .put("font", font(context))
            .put("lockEnabled", AppAccess.enabled(context))
            .put("biometric", AppAccess.biometric(context))
            .put("biometricAvailable", canBiometric(context))
            .put("timeout", AppAccess.timeout(context))
            .put("batteryExempt", power.isIgnoringBatteryOptimizations(context.packageName))
            .put("notifications", CoreRuntime.notificationsAllowed())
            .put("backgroundRestricted", if (Build.VERSION.SDK_INT >= 28) activity.isBackgroundRestricted else JSONObject.NULL)
    }

    fun save(context: Context, config: JSONObject) {
        val theme = config.optString("theme")
        require(theme in setOf("system", "dark", "light"))
        check(prefs(context).edit().putString("theme", theme).putInt("font", config.optInt("font", 14).coerceIn(10, 28)).commit())
    }

    fun open(context: MainActivity, target: String) {
        val uri = Uri.fromParts("package", context.packageName, null)
        val info = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, uri)
        val intent = when (target) {
            "battery" -> Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, uri)
            "notifications" -> if (Build.VERSION.SDK_INT >= 26) Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName) else info
            "app" -> info
            else -> throw IllegalArgumentException("系统设置项不存在")
        }
        try { context.startActivity(intent) }
        catch (_: android.content.ActivityNotFoundException) { context.startActivity(info) }
    }
}
