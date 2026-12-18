package tech.fengli.app.cast

import android.media.MediaCodecList

/** 检测是否存在可用的硬件视频编码器（H.264 / H.265） */
object CodecProbe {
    data class Result(val hardwareAvc: Boolean, val hardwareHevc: Boolean) {
        val anyHardware: Boolean get() = hardwareAvc || hardwareHevc
    }

    fun probe(): Result {
        var avc = false
        var hevc = false
        try {
            val list = MediaCodecList(MediaCodecList.ALL_CODECS)
            for (info in list.codecInfos) {
                if (!info.isEncoder) continue
                val hw = runCatching { info.isHardwareAccelerated }.getOrDefault(false)
                if (!hw) continue
                val types = info.supportedTypes.map { it.lowercase() }
                if ("video/avc" in types) avc = true
                if ("video/hevc" in types) hevc = true
            }
        } catch (_: Throwable) {
        }
        return Result(avc, hevc)
    }
}
