package tech.fengli.app.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RedactTest {

    @Test
    fun maskIpv4KeepsTwoOctets() {
        assertEquals("192.168.*.*", Redact.maskIp("192.168.1.8"))
        assertEquals("10.0.*.*", Redact.maskIp("10.0.12.3"))
        assertEquals("", Redact.maskIp(""))
    }

    @Test
    fun maskIpv6KeepsPrefix48() {
        val masked = Redact.maskIp("fd7a:115c:a1e0:ab12:4843:cd96:6260:1")
        assertEquals("fd7a:115c:a1e0::/48", masked)
    }

    @Test
    fun maskCidr() {
        assertEquals("192.168.0.0/16", Redact.maskCidr("192.168.1.0/24"))
        assertEquals("100.101.0.0/16", Redact.maskCidr("100.101.0.0/16"))
    }

    @Test
    fun maskDeviceNameKeepsFirstChar() {
        assertEquals("小*", Redact.maskDeviceName("小明的手机"))
        assertEquals("", Redact.maskDeviceName(" "))
    }

    @Test
    fun maskPathDropsDirectories() {
        assertEquals("<dir>/课件.pptx", Redact.maskPath("/storage/emulated/0/Download/课件.pptx"))
        assertEquals("<dir>/a.txt", Redact.maskPath("C:\\Users\\alice\\Desktop\\a.txt"))
    }

    @Test
    fun scrubPairUrlCode() {
        val text = "扫描 fengli://pair?h=192.168.1.2:47651&c=123456&n=书房"
        val scrubbed = Redact.scrubText(text)
        assertFalse(scrubbed.contains("123456"))
        assertTrue(scrubbed.contains("******"))
    }

    @Test
    fun scrubSecretKeyValuesAndBearer() {
        val text = "token=abcdef0123456789 Authorization: Bearer abc.def.ghi password: hunter2"
        val scrubbed = Redact.scrubText(text)
        assertFalse(scrubbed.contains("abcdef0123456789"))
        assertFalse(scrubbed.contains("abc.def.ghi"))
        assertFalse(scrubbed.contains("hunter2"))
        assertTrue(scrubbed.contains("<redacted>"))
    }

    @Test
    fun scrubPrivateKeyAndSpki() {
        val text = "key=-----BEGIN EC PRIVATE KEY-----\nABCDEF\n-----END EC PRIVATE KEY----- " +
            "spki=MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1234"
        val scrubbed = Redact.scrubText(text)
        assertFalse(scrubbed.contains("ABCDEF"))
        assertFalse(scrubbed.contains("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD"))
        assertTrue(scrubbed.contains("<redacted:private-key>"))
        assertTrue(scrubbed.contains("<redacted:spki>"))
    }

    @Test
    fun scrubLongHexTokens() {
        val text = "device 0123456789abcdef0123456789abcdef done"
        val scrubbed = Redact.scrubText(text)
        assertFalse(scrubbed.contains("0123456789abcdef0123456789abcdef"))
        assertTrue(scrubbed.contains("<redacted:hex>"))
    }

    @Test
    fun normalTextSurvives() {
        val text = "发送统计 编码尺寸=1920x1080@60fps 码率=6000kbps RTT=23ms"
        assertEquals(text, Redact.scrubText(text))
    }
}
