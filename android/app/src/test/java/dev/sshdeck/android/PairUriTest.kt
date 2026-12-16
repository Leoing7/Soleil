package dev.sshdeck.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLEncoder
import java.util.Base64

class PairUriTest {
    private val token = "testfixture12345abcd_-"
    private val key = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { it.toByte() })

    private fun encoded(target: String) = URLEncoder.encode(target, "UTF-8")
    private fun link(target: String, secret: String = key) = "sshdeck://pair?v=1&u=${encoded(target)}&k=$secret"
    private fun local(host: String, port: String = "47932", path: String = token) = "http://$host:$port/$path"

    @Test fun acceptsPrivateCgnatAndExactLoopbackIpv4() {
        for (host in listOf("10.0.0.0", "10.0.2.2", "172.16.0.0", "172.31.255.255", "192.168.1.8",
            "100.64.0.0", "100.127.255.255", "127.0.0.1")) {
            assertTrue(PairUri.isValid(link(local(host))))
        }
        assertTrue(PairUri.isValid(link(local("10.0.0.1", "1", "a".repeat(16)))))
        assertTrue(PairUri.isValid(link(local("10.0.0.1", "65535", "a".repeat(64)))))
        assertTrue(PairUri.isValid("sshdeck://pair?k=$key&u=${encoded(local("10.0.0.1"))
            .replace("%3A", "%3a").replace("%2F", "%2f")}&v=1"))
    }

    @Test fun rejectsExternalAndAmbiguousTargets() {
        for (host in listOf("8.8.8.8", "example.test", "localhost", "127.0.0.2", "172.15.255.255",
            "172.32.0.0", "100.63.255.255", "100.128.0.0", "10.0.0.256", "010.0.0.1",
            "127.1", "2130706433", "0x7f000001", "[::1]", "[::ffff:127.0.0.1]", "user@10.0.0.1")) {
            assertFalse(PairUri.isValid(link(local(host))))
        }

        val valid = local("10.0.0.1")
        for (target in listOf(valid.replace("http:", "https:"), valid.replace("http:", "HTTP:"),
            "http://10.0.0.1/$token", valid.replace("http://", "http:\\\\"),
            "$valid?next=yes", "$valid#fragment", "$valid/other", "$valid/",
            local("10.0.0.1", "0"), local("10.0.0.1", "65536"), local("10.0.0.1", "01"),
            local("10.0.0.1", path = "a".repeat(15)), local("10.0.0.1", path = "a".repeat(65)),
            local("10.0.0.1", path = "a".repeat(15) + "%41"))) {
            assertFalse(PairUri.isValid(link(target)))
        }
    }

    @Test fun rejectsExtraOrMalformedParametersAndNonCanonicalKeys() {
        val target = local("127.0.0.1")
        val valid = link(target)
        for (raw in listOf(" $valid", "$valid ", "$valid&k=$key", "$valid&other=value",
            "$valid#", "$valid&", valid.replace("v=1", "v=%31"), valid.replace("v=1", "v=2"),
            valid.replace("v=1", "k=1"), valid.replace("u=", "%75="), valid.replace("://pair", "://user@pair"),
            valid.replace("://pair", "://pair/"), valid.replace("sshdeck:", "SSHDECK:"),
            valid.replace(encoded(target), target), valid.replace("http%3A", "%68ttp%3A"),
            valid.replace("http%3A", "http%253A"), valid.replace("http%3A", "http%XX"),
            link(target, key.dropLast(1)), link(target, key + "="), link(target, key + "A"),
            link(target, key.dropLast(1) + "B"), link(target, "+" + key.drop(1)))) {
            assertFalse(PairUri.isValid(raw))
        }
    }

    @Test fun displayStringRedactsEntireUri() {
        val target = local("192.168.8.1")
        val raw = link(target)
        val parsed = PairUri.parse(raw)
        assertNotNull(parsed)
        val displayed = parsed.toString()
        assertFalse(displayed.contains(raw))
        assertFalse(displayed.contains(key))
        assertFalse(displayed.contains(token))
        assertFalse(displayed.contains("192.168.8.1"))
    }
}
