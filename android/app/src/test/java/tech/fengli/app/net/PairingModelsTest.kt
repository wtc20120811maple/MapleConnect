package tech.fengli.app.net

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingModelsTest {

    @Test
    fun effectivePermissionsDropReservedCapabilities() {
        val requested = setOf(Capability.SCREEN_CAST, Capability.CLIPBOARD, Capability.CLI)
        val effective = Capabilities.effective(requested)
        assertEquals(setOf(Capability.SCREEN_CAST), effective)
        assertFalse(effective.contains(Capability.CLIPBOARD))
        assertFalse(effective.contains(Capability.CLI))
    }

    @Test
    fun expandAddsBaselineAndScreenCastForRemoteInput() {
        val expanded = Capabilities.expand(setOf(Capability.REMOTE_INPUT))
        assertTrue(expanded.contains(Capability.STATUS_VIEW))
        assertTrue(expanded.contains(Capability.SCREEN_CAST))
        assertTrue(expanded.contains(Capability.REMOTE_INPUT))
        assertFalse(expanded.contains(Capability.FILE_TRANSFER))
    }

    @Test
    fun parseIgnoresUnknownCapabilities() {
        val arr = JSONArray()
            .put("status.view")
            .put("screen.cast")
            .put("future.capability")
            .put(123)
        val parsed = Capability.parse(arr)
        assertEquals(setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST), parsed)
    }

    @Test
    fun describeFullAndLimited() {
        assertEquals("完整权限", Capabilities.describe(Capabilities.IMPLEMENTED))
        assertEquals("仅查看状态", Capabilities.describe(setOf(Capability.STATUS_VIEW)))
        assertTrue(
            Capabilities.describe(setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST))
                .contains(Capability.SCREEN_CAST.label)
        )
    }

    @Test
    fun bindingMismatchMessageContainsConstraintAndValues() {
        val detail = JSONObject()
            .put("constraint", "platform")
            .put("expected", "android")
            .put("actual", "windows")
            .put("strength", "weak")
        val message = PairFailReason.describe("binding_mismatch", detail, "fallback")
        assertTrue(message.contains("设备平台"))
        assertTrue(message.contains("android"))
        assertTrue(message.contains("windows"))
        assertTrue(message.contains("自报"))
        assertFalse(message.contains("fallback"))
    }

    @Test
    fun failureReasonFallsBackToServerMessage() {
        val message = PairFailReason.describe("perm_denied", null, "本次连接仅允许投屏。")
        assertEquals("本次连接仅允许投屏。", message)
    }

    @Test
    fun codeStateMapping() {
        assertEquals(CodeState.USED, CodeState.ofAttempt(RESULT_SUCCESS, null))
        assertEquals(CodeState.BINDING_MISMATCH, CodeState.ofAttempt("binding_mismatch", null))
        assertEquals(CodeState.EXPIRED, CodeState.ofAttempt("expired", null))
        assertEquals(CodeState.REVOKED, CodeState.ofAttempt("revoked", null))
        assertEquals(CodeState.FAILED, CodeState.ofAttempt("bad_code", "bad_code"))
    }

    @Test
    fun attemptJsonRoundTrip() {
        val attempt = ConnectionAttempt(
            auditId = "a_1",
            pcName = "书房电脑",
            host = "192.168.1.8",
            startedAt = 1_700_000_000_000L,
            finishedAt = 1_700_000_001_000L,
            result = RESULT_SUCCESS,
            connectMs = 1000,
            perms = setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST),
            permRequested = Capabilities.IMPLEMENTED.toSet(),
            limited = true,
            reconnect = true
        )
        val restored = ConnectionAttempt.fromJson(attempt.toJson())
        assertEquals(attempt.copy(), restored)
        assertEquals(CodeState.USED, restored.state)
        assertTrue(restored.stateLabel().contains("受限"))
    }

    @Test
    fun redactedAttemptMasksHostAndName() {
        val attempt = ConnectionAttempt(
            auditId = "a_2",
            pcName = "书房电脑",
            host = "192.168.1.8",
            startedAt = 1L,
            finishedAt = 2L,
            result = "bad_code"
        )
        val json = ConnectionAttempt.redacted(attempt)
        assertEquals("书*", json.optString("pcName"))
        assertEquals("192.168.*.*", json.optString("host"))
        assertTrue(json.optString("failReason").isEmpty())
    }
}
