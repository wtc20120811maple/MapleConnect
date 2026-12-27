package tech.fengli.app.cast

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** 回归测试（D3）：sender.stats 必须携带 resends / nacksReceived，电脑端重传指标才可用。 */
class SenderStatsMessageTest {

    private fun stats(resends: Int, nacks: Int, encodeMs: Double) = CastSender.SenderStats(
        width = 1280,
        height = 720,
        fps = 60,
        kbps = 6000,
        rttMs = 20,
        lossPermille = 0,
        jitterMs = 4,
        bufferDelayMs = 30,
        targetKbps = 6000,
        peakKbps = 8000,
        scalePercent = 75,
        encoderName = "c2.android.avc.encoder",
        hardware = true,
        nacksReceived = nacks,
        resends = resends,
        encodeMs = encodeMs,
        fragSent = 1234L,
        framesSent = 567L
    )

    @Test
    fun carriesRetransmissionCounters() {
        val msg = CastSender.statsMessage("cast-1", stats(resends = 12, nacks = 7, encodeMs = 8.5))
        assertEquals("sender.stats", msg.optString("t"))
        assertEquals("cast-1", msg.optString("castId"))
        assertEquals(12, msg.optInt("resends", -1))
        assertEquals(7, msg.optInt("nacksReceived", -1))
        assertEquals(75, msg.optInt("scalePercent", -1))
        assertEquals(6000, msg.optInt("targetKbps", -1))
        assertEquals(1234L, msg.optLong("fragSent", -1L))
        assertEquals(567L, msg.optLong("framesSent", -1L))
        assertEquals(8.5, msg.optDouble("encodeMs", -1.0), 0.001)
    }

    @Test
    fun encodeMsOmittedWhenNotSampled() {
        val msg = CastSender.statsMessage("cast-2", stats(resends = 0, nacks = 0, encodeMs = -1.0))
        assertFalse("无采样时不应写 encodeMs", msg.has("encodeMs"))
        assertEquals(0, msg.optInt("resends", -1))
        assertEquals(0, msg.optInt("nacksReceived", -1))
    }

    @Test
    fun messageIsValidJsonRoundTrip() {
        val msg = CastSender.statsMessage("cast-3", stats(resends = 3, nacks = 1, encodeMs = 2.0))
        val parsed = JSONObject(msg.toString())
        assertEquals(3, parsed.getInt("resends"))
        assertEquals(1, parsed.getInt("nacksReceived"))
    }
}
