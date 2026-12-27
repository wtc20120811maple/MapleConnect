package tech.fengli.app.session

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 回归测试（D6 剩余项）：`session.kick.code` 必须参与提示文案与断开原因分类，
 * 旧服务端只给 `reason` 时保持原文案兜底（协议 §3.9 / §5.5）。
 */
class KickNoticeTest {

    @Test
    fun permRevokedCodeMapsToTemporaryGrantNotice() {
        val text = KickNotice.reason("perm_revoked", "电脑已断开连接")
        assertTrue(text.contains("撤销"))
        assertTrue(text.contains("临时授权"))
        assertTrue("应指导用户重新配对", text.contains("受限连接码"))
        assertEquals(DisconnectReason.PERM_REVOKED, KickNotice.disconnectReason("perm_revoked", null))
    }

    @Test
    fun codeRevokedCodeMapsToCodeNotice() {
        val text = KickNotice.reason("code_revoked", "电脑已断开连接")
        assertTrue(text.contains("连接码"))
        assertTrue(text.contains("作废"))
        assertEquals(DisconnectReason.CODE_REVOKED, KickNotice.disconnectReason("code_revoked", null))
    }

    @Test
    fun securityViolationCodeMapsToSecurityNotice() {
        val text = KickNotice.reason("security_violation", "电脑已断开连接")
        assertTrue(text.contains("安全校验"))
        assertTrue("应提示升级/核对绑定", text.contains("最新版本"))
        assertEquals(
            DisconnectReason.SECURITY_VIOLATION,
            KickNotice.disconnectReason("security_violation", null)
        )
    }

    @Test
    fun legacyServerWithoutCodeKeepsReasonText() {
        val legacyReason = "连接超时，请检查网络"
        assertEquals(legacyReason, KickNotice.reason(null, legacyReason))
        assertEquals(KickNotice.DEFAULT, KickNotice.reason("", ""))
        assertEquals(
            DisconnectReason.TIMEOUT,
            KickNotice.disconnectReason(null, legacyReason)
        )
    }

    @Test
    fun unknownCodeFallsBackToReason() {
        val reason = "电脑正在关机"
        assertEquals(reason, KickNotice.reason("future_code", reason))
        assertEquals(DisconnectReason.fromMessage(reason), KickNotice.disconnectReason("future_code", reason))
    }

    @Test
    fun missingEverythingUsesDefaultText() {
        assertEquals(KickNotice.DEFAULT, KickNotice.reason(null, null))
        assertEquals(KickNotice.DEFAULT, KickNotice.reason(null, "  "))
        assertEquals(DisconnectReason.UNKNOWN, KickNotice.disconnectReason(null, null))
    }

    @Test
    fun mappedTextsAreClassifiedCorrectlyByDisconnectReason() {
        listOf("perm_revoked", "code_revoked", "security_violation").forEach { code ->
            val expected = KickNotice.disconnectReason(code, null)
            val fromText = DisconnectReason.fromMessage(KickNotice.reason(code, null))
            assertEquals("文案与 code 分类应一致：$code", expected, fromText)
        }
        assertEquals(DisconnectReason.PEER, DisconnectReason.fromMessage("电脑已断开连接"))
        assertEquals(DisconnectReason.USER, DisconnectReason.fromMessage("已断开连接"))
        assertEquals(DisconnectReason.SECURITY_VIOLATION, DisconnectReason.fromMessage("电脑身份校验失败"))
    }
}
