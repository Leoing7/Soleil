package dev.sshdeck.android

import org.junit.Assert.assertThrows
import org.junit.Test

class RdpProfileTest {
    private val target = "\uFEFFfull address:s:127.0.0.1:49517\r\n"
    private fun check(text: String) = RdpProfile.check(text, "127.0.0.1", 49517, true)

    @Test fun acceptsDesktopAndRemoteAppProfiles() {
        check(target + "username:s:DOMAIN\\demo\r\nauthentication level:i:2\r\n" +
            "redirectclipboard:i:1\r\ndrivestoredirect:s:\r\ndesktopheight:i:900\r\n")
        check(target + "remoteapplicationmode:i:1\r\nremoteapplicationname:s:示例\r\n" +
            "remoteapplicationprogram:s:||demo\r\nremoteapplicationcmdline:s:C:\\temp\\readme\r\n")
        RdpProfile.check("full address:s:[::1]:3389\r\n", "::1", 3389, false)
    }

    @Test fun rejectsControlCharactersAlternativeTargetsAndSecretFields() {
        for (line in listOf(
            "username:s:a\tb", "username:s:a\nb", "username:s:a\rb", "username:s:a\u0085b",
            "username:s:a\u0000b", "username:s:a\u2028b", "username:s:a\u2029b",
            "password:s:", "password 51:b:", "gatewayhostname:s:demo", "full address:s:demo:3389",
            "username:s:one\r\nusername:s:two", "username:s:demo\r\npassword:s:", "redirectclipboard:i:x",
        )) {
            assertThrows(IllegalArgumentException::class.java) { check(target + line + "\r\n") }
        }
        assertThrows(IllegalArgumentException::class.java) { check(target.trimEnd()) }
        assertThrows(IllegalArgumentException::class.java) { check(target.replace("49517", "3389")) }
        assertThrows(IllegalArgumentException::class.java) {
            RdpProfile.check("full address:s:demo:3389\r\n", "demo", 3389, true)
        }
    }
}
