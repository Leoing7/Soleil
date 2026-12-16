package dev.sshdeck.android

import javax.crypto.AEADBadTagException
import javax.crypto.spec.SecretKeySpec
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class SecretCodecTest {
    private val key = SecretKeySpec(ByteArray(32), "AES")
    private val bytes = "测试凭据\r\n".toByteArray()

    @Test fun sealAndOpenPreservesUtf8() {
        assertArrayEquals(bytes, SecretCodec.openEnvelope(SecretCodec.sealEnvelope(bytes, key), key))
    }

    @Test fun sameInputUsesDifferentIvs() {
        val first = SecretCodec.sealEnvelope(bytes, key)
        val second = SecretCodec.sealEnvelope(bytes, key)
        assertFalse(first.copyOfRange(1, 13).contentEquals(second.copyOfRange(1, 13)))
    }

    @Test(expected = AEADBadTagException::class)
    fun tamperedCiphertextFailsAuthentication() {
        val envelope = SecretCodec.sealEnvelope(bytes, key)
        envelope[13] = (envelope[13].toInt() xor 1).toByte()
        SecretCodec.openEnvelope(envelope, key)
    }

    @Test(expected = IllegalArgumentException::class)
    fun truncatedEnvelopeIsRejected() {
        SecretCodec.openEnvelope(byteArrayOf(1), key)
    }
}
