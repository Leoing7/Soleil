package dev.sshdeck.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.widget.TextView

/** A separate process lets the user restart the one-shot Node runtime from the foreground. */
class RestartActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        setContentView(TextView(this).apply {
            text = "正在重启 Soleil"
            gravity = android.view.Gravity.CENTER
        })
        val pid = intent.getIntExtra("deck_pid", -1)
        if (pid > 0 && pid != Process.myPid()) Process.killProcess(pid)
        Handler(Looper.getMainLooper()).postDelayed({
            startActivity(Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
            finish()
        }, 250)
    }
}
