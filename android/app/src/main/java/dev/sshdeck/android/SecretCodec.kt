package dev.sshdeck.android

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

object SecretCodec {
    private const val ALIAS = "sshdeck.config.aes"
    private val store by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }

    @Synchronized
    private fun key(create: Boolean): SecretKey {
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        check(create) { "Keystore entry is missing" }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build())
            generateKey()
        }
    }

    @JvmStatic
    fun seal(plaintext: ByteArray): ByteArray {
        try { return sealEnvelope(plaintext, key(true)) }
        finally { plaintext.fill(0) }
    }

    @JvmStatic
    fun open(envelope: ByteArray): ByteArray = openEnvelope(envelope, key(false))

    internal fun sealEnvelope(plaintext: ByteArray, key: SecretKey): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        check(cipher.iv.size == 12)
        return byteArrayOf(1) + cipher.iv + cipher.doFinal(plaintext)
    }

    internal fun openEnvelope(envelope: ByteArray, key: SecretKey): ByteArray {
        require(envelope.size >= 29 && envelope[0] == 1.toByte())
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val parameters = javax.crypto.spec.GCMParameterSpec(128, envelope, 1, 12)
        cipher.init(Cipher.DECRYPT_MODE, key, parameters)
        return cipher.doFinal(envelope, 13, envelope.size - 13)
    }
}
