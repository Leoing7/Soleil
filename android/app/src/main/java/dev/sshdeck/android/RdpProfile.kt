package dev.sshdeck.android

/** Only the fields emitted by buildDeviceRdp may cross the native file boundary. */
internal object RdpProfile {
    private val integerFields = setOf(
        "prompt for credentials", "promptcredentialonce", "authentication level", "enablecredsspsupport",
        "autoreconnection enabled", "connection type", "networkautodetect", "bandwidthautodetect",
        "disable wallpaper", "allow font smoothing", "bitmapcachepersistenable", "redirectclipboard",
        "audiomode", "audiocapturemode", "redirectprinters", "redirectsmartcards", "use multimon",
        "desktopscalefactor", "remoteapplicationmode", "disableremoteappcapscheck", "screen mode id",
        "smart sizing", "dynamic resolution", "desktopwidth", "desktopheight",
    )
    private val stringFields = setOf(
        "full address", "username", "drivestoredirect", "remoteapplicationname",
        "remoteapplicationprogram", "remoteapplicationcmdline", "shell working directory", "alternate shell",
    )

    fun check(text: String, address: String, port: Int, forwarded: Boolean) {
        require(text.length in 1..16384 && text.endsWith("\r\n"))
        require(address.isNotBlank() && port in 1..65535)
        if (forwarded) require(address == "127.0.0.1")
        val endpoint = if (':' in address) "[$address]:$port" else "$address:$port"
        val lines = text.removePrefix("\uFEFF").dropLast(2).split("\r\n")
        require(lines.first() == "full address:s:$endpoint")
        val names = mutableSetOf<String>()
        for (line in lines) {
            require(line.none { it.isISOControl() || it == '\u2028' || it == '\u2029' || it == '\uFEFF' })
            val fields = line.split(':', limit = 3)
            require(fields.size == 3)
            val (key, type, value) = fields
            require(names.add(key))
            when (key) {
                in stringFields -> require(type == "s")
                in integerFields -> require(type == "i" && value.length in 1..4 && value.all { it in '0'..'9' })
                else -> throw IllegalArgumentException("Unsupported RDP field")
            }
        }
    }
}
