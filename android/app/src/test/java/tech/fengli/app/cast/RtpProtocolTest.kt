package tech.fengli.app.cast

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RtpProtocolTest {
    private val token = 0x0123456789abcdefL

    private fun putInt(out: ByteArray, offset: Int, value: Long) {
        out[offset] = ((value ushr 24) and 0xff).toByte()
        out[offset + 1] = ((value ushr 16) and 0xff).toByte()
        out[offset + 2] = ((value ushr 8) and 0xff).toByte()
        out[offset + 3] = (value and 0xff).toByte()
    }

    private fun putShort(out: ByteArray, offset: Int, value: Int) {
        out[offset] = ((value ushr 8) and 0xff).toByte()
        out[offset + 1] = (value and 0xff).toByte()
    }

    private fun putLong(out: ByteArray, offset: Int, value: Long) {
        for (i in 0 until 8) out[offset + i] = ((value ushr (56 - i * 8)) and 0xff).toByte()
    }

    private fun feedbackHeader(type: Int, size: Int): ByteArray {
        val out = ByteArray(size)
        out[0] = 'F'.code.toByte()
        out[1] = 'L'.code.toByte()
        out[2] = 'F'.code.toByte()
        out[3] = 'B'.code.toByte()
        out[4] = 1
        out[5] = type.toByte()
        putLong(out, 8, token)
        return out
    }

    private fun readInt(data: ByteArray, offset: Int): Long =
        ((data[offset].toLong() and 0xff) shl 24) or
            ((data[offset + 1].toLong() and 0xff) shl 16) or
            ((data[offset + 2].toLong() and 0xff) shl 8) or
            (data[offset + 3].toLong() and 0xff)

    @Test
    fun buildsRtpPacketWithExpectedHeaderAndPayload() {
        val payload = byteArrayOf(0, 0, 0, 1, 0x65, 1, 2, 3)
        val packet = RtpProtocol.buildRtpPacket(
            seq = 0x1234,
            timestamp = 0x55667788,
            ssrc = 0x11223344,
            token = token,
            frameId = 7,
            fragIndex = 0,
            fragCount = 1,
            flags = RtpProtocol.FLAG_KEYFRAME or RtpProtocol.FLAG_LAST_FRAG,
            payload = payload,
            offset = 0,
            length = payload.size
        )
        assertEquals(RtpProtocol.RTP_HEADER_BYTES + payload.size, packet.size)
        assertEquals(0x80, packet[0].toInt() and 0xff)
        assertEquals(0x80 or RtpProtocol.RTP_PAYLOAD_TYPE, packet[1].toInt() and 0xff)
        assertEquals(0x1234, ((packet[2].toInt() and 0xff) shl 8) or (packet[3].toInt() and 0xff))
        assertEquals(0x55667788L, readInt(packet, 4))
        assertEquals(0x11223344L, readInt(packet, 8))
        assertEquals(7L, readInt(packet, 20))
        assertEquals(1, ((packet[26].toInt() and 0xff) shl 8) or (packet[27].toInt() and 0xff))
        assertEquals(RtpProtocol.FLAG_KEYFRAME or RtpProtocol.FLAG_LAST_FRAG, packet[28].toInt() and 0xff)
        assertArrayEquals(payload, packet.copyOfRange(RtpProtocol.RTP_HEADER_BYTES, packet.size))
    }

    @Test
    fun parsesNackReportEchoAndKeyframeFeedback() {
        val nack = feedbackHeader(RtpProtocol.FEEDBACK_NACK, 20 + 4)
        putShort(nack, 16, 2)
        putShort(nack, 20, 0xbeef)
        putShort(nack, 22, 0x0042)
        val parsedNack = RtpProtocol.parseFeedback(nack, nack.size, token) as RtpProtocol.Feedback.Nack
        assertArrayEquals(intArrayOf(0xbeef, 0x0042), parsedNack.sequences)
        assertNull("错误令牌必须拒绝", RtpProtocol.parseFeedback(nack, nack.size, token + 1))

        val report = feedbackHeader(RtpProtocol.FEEDBACK_REPORT, RtpProtocol.FEEDBACK_REPORT_BYTES)
        putInt(report, 16, 250)
        putInt(report, 20, 1000)
        putInt(report, 24, 99)
        putInt(report, 28, 1)
        putInt(report, 32, 2)
        putInt(report, 36, 25)
        putInt(report, 40, 0)
        putInt(report, 44, 8000)
        putInt(report, 48, 1500)
        putInt(report, 52, 14)
        val parsedReport = RtpProtocol.parseFeedback(report, report.size, token) as RtpProtocol.Feedback.Report
        assertEquals(250, parsedReport.intervalMs)
        assertEquals(1, parsedReport.packetsLost)
        assertEquals(8000, parsedReport.recvKbps)
        assertEquals(14, parsedReport.bufferDelayMs)

        val keyframe = feedbackHeader(RtpProtocol.FEEDBACK_KEYFRAME, RtpProtocol.FEEDBACK_HEADER_BYTES)
        assertTrue(RtpProtocol.parseFeedback(keyframe, keyframe.size, token) is RtpProtocol.Feedback.Keyframe)

        val echo = feedbackHeader(RtpProtocol.FEEDBACK_ECHO, RtpProtocol.PROBE_BYTES)
        putInt(echo, 16, 123)
        putLong(echo, 20, 456789L)
        val parsedEcho = RtpProtocol.parseFeedback(echo, echo.size, token) as RtpProtocol.Feedback.Echo
        assertEquals(123, parsedEcho.probeId)
        assertEquals(456789L, parsedEcho.senderTimeUs)
    }

    @Test
    fun buildsProbeWithMagicTokenAndSenderTimestamp() {
        val probe = RtpProtocol.buildProbe(token, 42, 999L)
        assertEquals(RtpProtocol.PROBE_BYTES, probe.size)
        assertEquals('F'.code.toByte(), probe[0])
        assertEquals('L'.code.toByte(), probe[1])
        assertEquals('P'.code.toByte(), probe[2])
        assertEquals('B'.code.toByte(), probe[3])
        assertEquals(1, probe[4].toInt() and 0xff)
        putLongCheck(probe)
        assertEquals(42L, readInt(probe, 16))
    }

    private fun putLongCheck(probe: ByteArray) {
        var value = 0L
        for (i in 0 until 8) value = (value shl 8) or (probe[8 + i].toLong() and 0xff)
        assertEquals(token, value)
    }
}
