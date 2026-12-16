package dev.sshdeck.android

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

internal class PairQrDecoder {
    private val reader = QRCodeReader()
    private val hints = mapOf(DecodeHintType.TRY_HARDER to true)

    fun decode(luminance: LuminanceSource): PairUri? {
        val text = reader.decode(BinaryBitmap(HybridBinarizer(luminance)), hints).text
        return PairUri.parse(text)
    }
}
