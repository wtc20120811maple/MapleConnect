package tech.fengli.app.net

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 回归测试（D1）：Windows 实际下发 `sessionInfo`，旧实现只读 `session` 导致受限连接被当成全权。
 * 这里用真实报文回放，覆盖新字段、旧字段回退与缺失字段的安全默认值（§3.9 旧端兼容表）。
 */
class SessionInfoTest {

    /** Windows 新报文：sessionInfo + hostCaps + warn（受限连接码） */
    private val windowsPayload = """
        {
          "t": "pair.result",
          "ok": true,
          "session": "sid-7f3c",
          "name": "书房电脑",
          "platform": "windows",
          "hostCaps": ["perm-v1", "quality-v1", "code-meta-v1"],
          "sessionInfo": {
            "perm": ["status.view", "screen.cast"],
            "permRequested": ["status.view", "screen.cast", "file.transfer"],
            "grantId": "g_7f3c9a",
            "codeId": "c_91ab02",
            "expiresAt": null
          },
          "warn": {"reason": "perm_limited", "message": "本次连接仅允许投屏。"}
        }
    """.trimIndent()

    @Test
    fun readsWindowsSessionInfoField() {
        val meta = SessionInfo.parse(JSONObject(windowsPayload))
        assertEquals("sessionInfo", meta.source)
        assertEquals(setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST), meta.perm)
        assertEquals(
            setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST, Capability.FILE_TRANSFER),
            meta.permRequested
        )
        assertEquals("g_7f3c9a", meta.grantId)
        assertEquals("c_91ab02", meta.codeId)
        assertNull(meta.expiresAt)
        assertEquals("perm_limited", meta.warnReason)
        assertEquals("本次连接仅允许投屏。", meta.warnMessage)
        assertEquals(setOf("perm-v1", "quality-v1", "code-meta-v1"), meta.hostCaps)
        assertTrue("受限连接必须判定为 limited", meta.limited)
    }

    @Test
    fun legacySessionObjectStillParsed() {
        val legacy = JSONObject(
            """
            {
              "t": "hello.ok",
              "ok": true,
              "session": {"perm": ["status.view"], "grantId": "g_legacy"}
            }
            """.trimIndent()
        )
        val meta = SessionInfo.parse(legacy)
        assertEquals("session", meta.source)
        assertEquals(setOf(Capability.STATUS_VIEW), meta.perm)
        assertEquals("g_legacy", meta.grantId)
        assertEquals(meta.perm, meta.permRequested)
        assertTrue(meta.limited)
    }

    @Test
    fun missingSessionInfoDefaultsToFullPermissions() {
        val plain = JSONObject("""{"t":"hello.ok","ok":true,"session":"sid-1","name":"旧电脑"}""")
        val meta = SessionInfo.parse(plain)
        assertEquals("none", meta.source)
        assertEquals(Capabilities.IMPLEMENTED.toSet(), meta.perm)
        assertEquals(meta.perm, meta.permRequested)
        assertNull(meta.grantId)
        assertNull(meta.codeId)
        assertFalse(meta.limited)
    }

    @Test
    fun missingPermInsideSessionInfoDefaultsToFull() {
        val meta = SessionInfo.parse(
            JSONObject("""{"t":"pair.result","ok":true,"sessionInfo":{"grantId":"g_1"}}""")
        )
        assertEquals("sessionInfo", meta.source)
        assertEquals(Capabilities.IMPLEMENTED.toSet(), meta.perm)
        assertEquals("g_1", meta.grantId)
        assertFalse(meta.limited)
    }

    @Test
    fun unknownCapabilitiesIgnoredAndExpiresAtParsed() {
        val meta = SessionInfo.parse(
            JSONObject(
                """
                {
                  "t": "pair.result",
                  "ok": true,
                  "sessionInfo": {
                    "perm": ["status.view", "screen.cast", "clipboard", "future.cap"],
                    "permRequested": ["status.view", "screen.cast"],
                    "expiresAt": "4102444800000"
                  }
                }
                """.trimIndent()
            )
        )
        assertEquals(setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST), meta.perm)
        assertEquals(4102444800000L, meta.expiresAt)
        assertTrue(meta.limited)
    }
}
