package dev.sshdeck.android

import java.net.URLDecoder
import java.util.Locale

internal class PairUri private constructor(private val value: String) {
    fun forPrivateRpc(): String = value

    override fun toString(): String = "PairUri([redacted])"

    companion object {
        const val MAX_LENGTH = 512
        private const val PREFIX = "sshdeck://pair?"
        private val encodedUrl = Regex("(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+")
        private val escape = Regex("%[0-9A-Fa-f]{2}")
        private val target = Regex("http://([0-9.]+):([1-9][0-9]{0,4})/[A-Za-z0-9_-]{16,64}")
        private val ipv4 = Regex("(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}")
        // Thirty-two bytes produce 43 sextets with two zero padding bits in the last one.
        private val key = Regex("[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")

        fun isValid(raw: String): Boolean = parse(raw) != null

        fun parse(raw: String): PairUri? {
            if (raw.length > MAX_LENGTH || !raw.startsWith(PREFIX)) return null
            val parts = raw.substring(PREFIX.length).split('&', limit = 4)
            if (parts.size != 3) return null
            val query = mutableMapOf<String, String>()
            for (part in parts) {
                val separator = part.indexOf('=')
                if (separator <= 0) return null
                val name = part.substring(0, separator)
                if (name !in setOf("v", "u", "k") || name in query) return null
                query[name] = part.substring(separator + 1)
            }

            if (query["v"] != "1" || !key.matches(query["k"].orEmpty())) return null
            val encoded = query["u"].orEmpty()
            if (!encodedUrl.matches(encoded)) return null
            val decoded = URLDecoder.decode(encoded, "UTF-8")
            val match = target.matchEntire(decoded) ?: return null
            val canonical = decoded.replace(":", "%3A").replace("/", "%2F")
            if (escape.replace(encoded) { it.value.uppercase(Locale.ROOT) } != canonical) return null
            val (host, port) = match.destructured
            if (port.toInt() > 65535 || !localAddress(host)) return null
            return PairUri(raw)
        }

        private fun localAddress(host: String): Boolean {
            if (!ipv4.matches(host)) return false
            val octets = host.split('.').map(String::toInt)
            if (octets.any { it > 255 }) return false
            val (first, second) = octets
            return first == 10 ||
                (first == 172 && second in 16..31) ||
                (first == 192 && second == 168) ||
                (first == 100 && second in 64..127) ||
                host == "127.0.0.1"
        }
    }
}
