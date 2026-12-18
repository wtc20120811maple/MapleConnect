package tech.fengli.app.cast

/**
 * 枫连自研投屏 RTP/反馈协议（与 Windows 端 rtpProtocol.ts 完全一致）。
 *
 * RTP 媒体包 = 12B RTP 固定头 + 18B 枫连负载头 + 分片负载：
 *   token(8) frameId(4) fragIndex(2) fragCount(2) flags(1) reserved(1)
 * 所有多字节整数为大端。载荷是 Annex-B H.264；每个关键帧自带 SPS/PPS。
 *
 * 反馈（Windows → 手机，同一 UDP 端口，按来源地址回发）：
 *   FLFB REPORT / NACK / KEYFRAME_REQ / ECHO；手机发送 FLPB 探针测 RTT。
 */
object RtpProtocol {
    const val UDP_PORT = 47655
    const val PROTOCOL_NAME = "fengli-rtp"
    const val PROTOCOL_VERSION = 1

    const val RTP_PAYLOAD_TYPE = 96
    const val RTP_FIXED_HEADER_BYTES = 12
    const val RTP_MEDIA_HEADER_BYTES = 18
    const val RTP_HEADER_BYTES = 30
    const val MAX_FRAGMENT_PAYLOAD = 1200

    const val FLAG_KEYFRAME = 0x01
    const val FLAG_CONFIG = 0x02
    const val FLAG_LAST_FRAG = 0x04

    const val FEEDBACK_VERSION = 1
    const val FEEDBACK_REPORT = 1
    const val FEEDBACK_NACK = 2
    const val FEEDBACK_KEYFRAME = 3
    const val FEEDBACK_ECHO = 4

    const val FEEDBACK_HEADER_BYTES = 16
    const val FEEDBACK_REPORT_BYTES = 56
    const val NACK_BODY_BYTES = 4
    const val NACK_MAX_SEQUENCES = 64
    const val PROBE_BYTES = 28

    sealed class Feedback {
        data class Report(
            val intervalMs: Int,
            val highestSeq: Long,
            val packetsReceived: Int,
            val packetsLost: Int,
            val nackSent: Int,
            val framesCompleted: Int,
            val framesDropped: Int,
            val recvKbps: Int,
            val jitterUs: Int,
            val bufferDelayMs: Int
        ) : Feedback()

        data class Nack(val sequences: IntArray) : Feedback()
        data class Echo(val probeId: Int, val senderTimeUs: Long) : Feedback()
        object Keyframe : Feedback()
    }

    fun buildRtpPacket(
        seq: Int,
        timestamp: Int,
        ssrc: Int,
        token: Long,
        frameId: Int,
        fragIndex: Int,
        fragCount: Int,
        flags: Int,
        payload: ByteArray,
        offset: Int,
        length: Int
    ): ByteArray {
        val out = ByteArray(RTP_HEADER_BYTES + length)
        out[0] = 0x80.toByte() // V=2, P=0, X=0, CC=0
        val marker = if (flags and FLAG_LAST_FRAG != 0) 0x80 else 0
        out[1] = (marker or RTP_PAYLOAD_TYPE).toByte()
        putShort(out, 2, seq)
        putInt(out, 4, timestamp)
        putInt(out, 8, ssrc)
        putLong(out, 12, token)
        putInt(out, 20, frameId)
        putShort(out, 24, fragIndex)
        putShort(out, 26, fragCount)
        out[28] = flags.toByte()
        out[29] = 0
        System.arraycopy(payload, offset, out, RTP_HEADER_BYTES, length)
        return out
    }

    fun buildProbe(token: Long, probeId: Int, senderTimeUs: Long): ByteArray {
        val out = ByteArray(PROBE_BYTES)
        out[0] = 'F'.code.toByte()
        out[1] = 'L'.code.toByte()
        out[2] = 'P'.code.toByte()
        out[3] = 'B'.code.toByte()
        out[4] = FEEDBACK_VERSION.toByte()
        out[5] = 1
        putLong(out, 8, token)
        putInt(out, 16, probeId)
        putLong(out, 20, senderTimeUs)
        return out
    }

    fun parseFeedback(data: ByteArray, length: Int, token: Long): Feedback? {
        if (length < FEEDBACK_HEADER_BYTES) return null
        if (data[0] != 'F'.code.toByte() || data[1] != 'L'.code.toByte() ||
            data[2] != 'F'.code.toByte() || data[3] != 'B'.code.toByte()
        ) return null
        if ((data[4].toInt() and 0xff) != FEEDBACK_VERSION) return null
        if (getLong(data, 8) != token) return null
        return when (data[5].toInt() and 0xff) {
            FEEDBACK_REPORT -> {
                if (length < FEEDBACK_REPORT_BYTES) return null
                Feedback.Report(
                    intervalMs = getInt(data, 16),
                    highestSeq = getInt(data, 20).toLong() and 0xffffffffL,
                    packetsReceived = getInt(data, 24),
                    packetsLost = getInt(data, 28),
                    nackSent = getInt(data, 32),
                    framesCompleted = getInt(data, 36),
                    framesDropped = getInt(data, 40),
                    recvKbps = getInt(data, 44),
                    jitterUs = getInt(data, 48),
                    bufferDelayMs = getInt(data, 52)
                )
            }
            FEEDBACK_NACK -> {
                if (length < FEEDBACK_HEADER_BYTES + NACK_BODY_BYTES) return null
                val count = getShort(data, 16)
                if (count > NACK_MAX_SEQUENCES || length < FEEDBACK_HEADER_BYTES + NACK_BODY_BYTES + count * 2) {
                    return null
                }
                val seqs = IntArray(count) { i -> getShort(data, 20 + i * 2) }
                Feedback.Nack(seqs)
            }
            FEEDBACK_KEYFRAME -> Feedback.Keyframe
            FEEDBACK_ECHO -> {
                if (length < PROBE_BYTES) return null
                Feedback.Echo(getInt(data, 16), getLong(data, 20))
            }
            else -> null
        }
    }

    /** 把 16 位序列号按参考值展开，处理回绕（仅用于日志/统计）。 */
    fun unwrapSeq16(seq: Int, reference: Int): Int {
        var diff = (seq - (reference and 0xffff)) and 0xffff
        if (diff > 0x7fff) diff -= 0x10000
        return reference + diff
    }

    private fun putShort(out: ByteArray, offset: Int, value: Int) {
        out[offset] = ((value ushr 8) and 0xff).toByte()
        out[offset + 1] = (value and 0xff).toByte()
    }

    private fun putInt(out: ByteArray, offset: Int, value: Int) {
        out[offset] = ((value ushr 24) and 0xff).toByte()
        out[offset + 1] = ((value ushr 16) and 0xff).toByte()
        out[offset + 2] = ((value ushr 8) and 0xff).toByte()
        out[offset + 3] = (value and 0xff).toByte()
    }

    private fun putLong(out: ByteArray, offset: Int, value: Long) {
        out[offset] = ((value ushr 56) and 0xff).toByte()
        out[offset + 1] = ((value ushr 48) and 0xff).toByte()
        out[offset + 2] = ((value ushr 40) and 0xff).toByte()
        out[offset + 3] = ((value ushr 32) and 0xff).toByte()
        out[offset + 4] = ((value ushr 24) and 0xff).toByte()
        out[offset + 5] = ((value ushr 16) and 0xff).toByte()
        out[offset + 6] = ((value ushr 8) and 0xff).toByte()
        out[offset + 7] = (value and 0xff).toByte()
    }

    private fun getShort(data: ByteArray, offset: Int): Int =
        ((data[offset].toInt() and 0xff) shl 8) or (data[offset + 1].toInt() and 0xff)

    private fun getInt(data: ByteArray, offset: Int): Int =
        ((data[offset].toInt() and 0xff) shl 24) or
            ((data[offset + 1].toInt() and 0xff) shl 16) or
            ((data[offset + 2].toInt() and 0xff) shl 8) or
            (data[offset + 3].toInt() and 0xff)

    private fun getLong(data: ByteArray, offset: Int): Long {
        var value = 0L
        for (i in 0 until 8) {
            value = (value shl 8) or (data[offset + i].toLong() and 0xff)
        }
        return value
    }
}
