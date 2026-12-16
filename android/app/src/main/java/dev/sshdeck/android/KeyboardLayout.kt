package dev.sshdeck.android

import android.graphics.Rect
import android.os.Build
import android.view.View
import android.view.Window
import android.view.WindowInsets
import android.view.WindowInsetsAnimation

/** Keep the WebView within the usable window, including throughout IME transitions. */
internal fun installKeyboardLayout(window: Window, root: View, onKeyboard: (Boolean) -> Unit) {
    if (Build.VERSION.SDK_INT >= 30) {
        window.setDecorFitsSystemWindows(false)
        val keyboard = WindowInsets.Type.ime()
        val safeTypes = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or keyboard
        val animations = mutableSetOf<WindowInsetsAnimation>()
        var finalInsets: WindowInsets? = null

        fun apply(insets: WindowInsets) {
            val safe = insets.getInsets(safeTypes)
            if (safe.left != root.paddingLeft || safe.top != root.paddingTop ||
                safe.right != root.paddingRight || safe.bottom != root.paddingBottom
            ) root.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            onKeyboard(insets.isVisible(keyboard) || insets.getInsets(keyboard).bottom > 0)
        }

        root.setOnApplyWindowInsetsListener { _, insets ->
            finalInsets = insets
            if (animations.isEmpty()) apply(insets)
            // Children are measured within the padded root. They must not apply the same IME inset.
            WindowInsets.CONSUMED
        }
        root.setWindowInsetsAnimationCallback(object : WindowInsetsAnimation.Callback(
            WindowInsetsAnimation.Callback.DISPATCH_MODE_STOP,
        ) {
            override fun onPrepare(animation: WindowInsetsAnimation) {
                if (animation.typeMask and keyboard != 0) animations.add(animation)
            }

            override fun onProgress(insets: WindowInsets, running: MutableList<WindowInsetsAnimation>): WindowInsets {
                if (animations.isNotEmpty()) apply(insets)
                return insets
            }

            override fun onEnd(animation: WindowInsetsAnimation) {
                if (animations.remove(animation) && animations.isEmpty()) finalInsets?.let(::apply)
            }
        })
    } else {
        // adjustResize handles the geometry on older Android. Distinguish an IME from system bars.
        val frame = Rect()
        val threshold = 100 * root.resources.displayMetrics.density
        root.viewTreeObserver.addOnGlobalLayoutListener {
            root.getWindowVisibleDisplayFrame(frame)
            onKeyboard(root.rootView.height - frame.bottom > threshold)
        }
    }
}
