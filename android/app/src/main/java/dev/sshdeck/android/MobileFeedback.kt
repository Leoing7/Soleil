package dev.sshdeck.android

import android.content.Context
import android.content.Intent
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import org.json.JSONObject

internal object MobileFeedback {
    fun play(view: View, style: String) {
        val effect = when (style) {
            "light" -> HapticFeedbackConstants.KEYBOARD_TAP
            "medium" -> HapticFeedbackConstants.VIRTUAL_KEY
            "success" -> if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.KEYBOARD_TAP
            "warning" -> if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
            else -> return
        }
        view.performHapticFeedback(effect)
    }

    fun openLink(activity: MainActivity, params: JSONObject) {
        val url = java.net.URI(params.optString("url"))
        require(url.scheme in setOf("http", "https") && url.host != null && url.userInfo == null)
        activity.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url.toASCIIString()))
            .addCategory(Intent.CATEGORY_BROWSABLE))
    }

    fun privacy(context: Context, params: JSONObject): Boolean {
        val preferences = context.getSharedPreferences("mobile-display", Context.MODE_PRIVATE)
        val enabled = params.opt("enabled")
        if (enabled is Boolean) preferences.edit().putBoolean("privacy", enabled).apply()
        return preferences.getBoolean("privacy", false)
    }
}
