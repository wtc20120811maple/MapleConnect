package tech.fengli.app.cast

import java.io.ByteArrayOutputStream

/** Annex-B 辅助：缓存/补齐 SPS/PPS，保证每个关键帧都能让接收端独立起播。 */
object AvcUtils {
    /** 数据中是否已同时包含 SPS(7) 与 PPS(8) NAL。 */
    fun containsParameterSets(data: ByteArray): Boolean {
        var hasSps = false
        var hasPps = false
        var i = 0
        while (i + 3 < data.size) {
            val scLen = startCodeLengthAt(data, i)
            if (scLen > 0) {
                val nal = i + scLen
                if (nal < data.size) {
                    when (data[nal].toInt() and 0x1f) {
                        7 -> hasSps = true
                        8 -> hasPps = true
                    }
                    if (hasSps && hasPps) return true
                    i = nal + 1
                    continue
                }
            }
            i++
        }
        return false
    }

    /** 数据中是否含 IDR 切片（NAL 类型 5），用于兜底识别厂商未设置 KEY_FRAME 标志的输出。 */
    fun containsIdr(data: ByteArray): Boolean {
        var i = 0
        while (i + 3 < data.size) {
            val scLen = startCodeLengthAt(data, i)
            if (scLen > 0) {
                val nal = i + scLen
                if (nal < data.size) {
                    if ((data[nal].toInt() and 0x1f) == 5) return true
                    i = nal + 1
                    continue
                }
            }
            i++
        }
        return false
    }

    fun hasAnnexBStartCode(data: ByteArray): Boolean {
        for (i in 0 until minOf(data.size - 2, 64)) {
            if (startCodeLengthAt(data, i) > 0) return true
        }
        return false
    }

    /** 给 MediaCodec csd 缓冲补上 Annex-B 起始码（有的厂商 csd 不带起始码）。 */
    fun ensureAnnexB(data: ByteArray): ByteArray {
        return if (hasAnnexBStartCode(data)) data else byteArrayOf(0, 0, 0, 1) + data
    }

    fun concat(vararg parts: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(parts.sumOf { it.size })
        for (part in parts) out.write(part)
        return out.toByteArray()
    }

    private fun startCodeLengthAt(data: ByteArray, i: Int): Int {
        if (i + 2 >= data.size) return 0
        if (data[i].toInt() != 0 || data[i + 1].toInt() != 0) return 0
        if (data[i + 2].toInt() == 1) return 3
        if (i + 3 < data.size && data[i + 2].toInt() == 0 && data[i + 3].toInt() == 1) return 4
        return 0
    }
}
