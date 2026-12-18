package tech.fengli.app.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 自备 TURN 配置校验回归测试（纯 JVM，不依赖 Android）。
 * 覆盖：默认空禁用中继、部分填写拒绝、非法地址/端口拒绝、有效配置只生成用户自备服务器、固定提示文案。
 */
class TurnConfigValidatorTest {
    @Test
    fun allEmpty_defaultsToDisabled_noRelay() {
        assertEquals(TurnValidation.Disabled, TurnConfigValidator.validate("", "", ""))
        assertEquals(TurnValidation.Disabled, TurnConfigValidator.validate("   ", "  ", "  "))
    }

    @Test
    fun partialConfig_isInvalid() {
        val cases = listOf(
            Triple("turn:turn.example.com:3478", "", ""),
            Triple("", "user", ""),
            Triple("", "", "pass"),
            Triple("turn:turn.example.com:3478", "user", ""),
            Triple("turn:turn.example.com:3478", "", "pass"),
            Triple("", "user", "pass")
        )
        for ((url, user, pass) in cases) {
            val result = TurnConfigValidator.validate(url, user, pass)
            assertTrue(result is TurnValidation.Invalid)
            assertEquals(TurnConfigValidator.INCOMPLETE_MESSAGE, (result as TurnValidation.Invalid).message)
        }
    }

    @Test
    fun invalidUrlOrPort_isRejected() {
        val invalidUrls = listOf(
            "stun:stun.example.com:3478",
            "http://turn.example.com:3478",
            "turn:",
            "turn:turn example.com:3478",
            "turn:turn.example.com:3478/extra",
            "turn:user@turn.example.com:3478"
        )
        for (url in invalidUrls) {
            val result = TurnConfigValidator.validate(url, "u", "p")
            assertTrue("应拒绝 $url", result is TurnValidation.Invalid)
            assertEquals(
                TurnConfigValidator.INVALID_URL_MESSAGE,
                (result as TurnValidation.Invalid).message
            )
        }
        for (port in listOf("0", "65536", "999999")) {
            val result = TurnConfigValidator.validate("turn:turn.example.com:$port", "u", "p")
            assertTrue("应拒绝端口 $port", result is TurnValidation.Invalid)
            assertEquals(
                TurnConfigValidator.INVALID_PORT_MESSAGE,
                (result as TurnValidation.Invalid).message
            )
        }
    }

    @Test
    fun validConfig_generatesOnlyUserSuppliedServer_andNormalizesScheme() {
        val result = TurnConfigValidator.validate(
            "  TURN:turn.example.com:3478?transport=udp  ",
            "  alice  ",
            "  s3cret  "
        )
        assertTrue(result is TurnValidation.Enabled)
        val config = (result as TurnValidation.Enabled).config
        assertEquals("turn:turn.example.com:3478?transport=udp", config.url)
        assertEquals("alice", config.username)
        assertEquals("s3cret", config.credential)
    }

    @Test
    fun supportsTurnsWithoutPortAndIpv6Brackets() {
        val urls = listOf(
            "turns:turn.example.com",
            "turns:turn.example.com:5349",
            "turn:[2001:db8::1]:3478",
            "turn:turn.example.com:3478?transport=tcp"
        )
        for (url in urls) {
            val result = TurnConfigValidator.validate(url, "u", "p")
            assertTrue("应接受 $url", result is TurnValidation.Enabled)
            assertEquals(url, (result as TurnValidation.Enabled).config.url)
        }
    }

    @Test
    fun emptyConfig_neverAddsAnyRelayServer() {
        val result = TurnConfigValidator.validate("", "", "")
        assertFalse(result is TurnValidation.Enabled)
        assertEquals(TurnValidation.Disabled, result)
    }

    @Test
    fun fallbackHint_isExactFixedText() {
        assertEquals(
            "无内置官方中继，可选：异地组网 / 自建 TURN / IPv6 直连",
            TurnConfigValidator.FALLBACK_HINT
        )
    }

    @Test
    fun tooLongFields_areRejected() {
        val long = "a".repeat(513)
        val result = TurnConfigValidator.validate("turn:turn.example.com:3478", long, "p")
        assertTrue(result is TurnValidation.Invalid)
        assertEquals(
            TurnConfigValidator.TOO_LONG_MESSAGE,
            (result as TurnValidation.Invalid).message
        )
    }
}
