package dev.sshdeck.android

import android.content.Context
import android.os.SystemClock
import android.util.Base64
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

internal class LockSession {
    private var authorized = false
    private var leftAt: Long? = null

    fun authorized() { authorized = true; leftAt = null }
    fun left(now: Long) { if (authorized && leftAt == null) leftAt = now }
    fun entered() { leftAt = null }

    fun locked(enabled: Boolean, timeoutMs: Long, now: Long): Boolean {
        if (!enabled) return false
        if (!authorized) return true
        if (leftAt?.let { now - it >= timeoutMs } == true) {
            authorized = false
            return true
        }
        return false
    }
}

internal object AppAccess {
    private val session = LockSession()
    private const val ITERATIONS = 210_000
    private const val SALT_BYTES = 16
    private const val HASH_BYTES = 32
    const val DEFAULT_TIMEOUT = 120

    private fun prefs(context: Context) = context.getSharedPreferences("deck-access", Context.MODE_PRIVATE)
    fun enabled(context: Context) = prefs(context).contains("verifier")
    fun biometric(context: Context) = enabled(context) && prefs(context).getBoolean("biometric", false)
    fun timeout(context: Context) = prefs(context).getInt("timeout", DEFAULT_TIMEOUT)

    fun locked(context: Context): Boolean =
        session.locked(enabled(context), timeout(context) * 1000L, SystemClock.elapsedRealtime())

    fun enter(context: Context): Boolean {
        val blocked = locked(context)
        session.entered()
        return blocked
    }

    fun leave() = session.left(SystemClock.elapsedRealtime())
    fun unlock() = session.authorized()

    fun verify(context: Context, password: String): Boolean {
        val value = prefs(context).getString("verifier", null) ?: return false
        if (password.isEmpty() || password.length > 256) return false
        return runCatching {
            val stored = SecretCodec.open(Base64.decode(value, Base64.NO_WRAP))
            try {
                require(stored.size == 1 + SALT_BYTES + HASH_BYTES)
                require(stored[0] == 1.toByte() || stored[0] == 2.toByte())
                val actual = derive(password, stored.copyOfRange(1, 1 + SALT_BYTES), stored[0] == 2.toByte())
                try { MessageDigest.isEqual(actual, stored.copyOfRange(1 + SALT_BYTES, stored.size)) }
                finally { actual.fill(0) }
            } finally { stored.fill(0) }
        }.getOrDefault(false)
    }

    fun configure(context: Context, enable: Boolean, password: String, current: String, seconds: Int, bio: Boolean) {
        val configured = enabled(context)
        if (configured && (!enable || password.isNotEmpty()) && !verify(context, current)) {
            throw IllegalArgumentException("当前密码不正确")
        }
        val editor = prefs(context).edit()
        if (!enable) {
            check(editor.clear().commit())
            return
        }
        if (password.isNotEmpty() || !configured) {
            require(password.length in 6..256) { "密码至少 6 个字符，最多 256 个字符" }
            val salt = ByteArray(SALT_BYTES).also(SecureRandom()::nextBytes)
            val sha256 = android.os.Build.VERSION.SDK_INT >= 26
            val hash = derive(password, salt, sha256)
            try {
                val sealed = SecretCodec.seal(byteArrayOf(if (sha256) 2 else 1) + salt + hash)
                editor.putString("verifier", Base64.encodeToString(sealed, Base64.NO_WRAP))
            } finally { hash.fill(0) }
        }
        check(editor.putInt("timeout", seconds.coerceIn(0, 3600)).putBoolean("biometric", bio).commit())
    }

    private fun derive(password: String, salt: ByteArray, sha256: Boolean): ByteArray {
        val chars = password.toCharArray()
        // HMAC-SHA-256 is preferred; the SHA-1 variant is available on API 24 and 25.
        val spec = PBEKeySpec(chars, salt, if (sha256) ITERATIONS else 600_000, HASH_BYTES * 8)
        try {
            val algorithm = if (sha256) "PBKDF2WithHmacSHA256" else "PBKDF2WithHmacSHA1"
            return SecretKeyFactory.getInstance(algorithm).generateSecret(spec).encoded
        } finally { spec.clearPassword(); chars.fill('\u0000') }
    }
}
