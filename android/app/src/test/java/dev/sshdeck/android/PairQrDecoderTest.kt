package dev.sshdeck.android

import com.google.zxing.BarcodeFormat
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.qrcode.QRCodeWriter
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.Base64
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairQrDecoderTest {
    @Test fun scansCanonicalPairUriAndRejectsNonLanTargets() {
        val random = SecureRandom()
        val key = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(random::nextBytes))
        val token = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(24).also(random::nextBytes))
        fun link(host: String) = "sshdeck://pair?v=1&u=" + URLEncoder.encode("http://$host:43456/$token", "UTF-8") + "&k=$key"
        val scanner = PairQrDecoder()
        val local = link("10.0.2.2")
        assertTrue(scanner.decode(frame(local))?.forPrivateRpc() == local)
        assertNull(scanner.decode(frame(link("203.0.113.10"))))
    }

    private fun frame(text: String): PlanarYUVLuminanceSource {
        val width = 640
        val height = 480
        val qr = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, width, height)
        val pixels = ByteArray(width * height) { i -> if (qr[i % width, i / width]) 0 else 255.toByte() }
        return PlanarYUVLuminanceSource(pixels, width, height, 0, 0, width, height, false)
    }
}
