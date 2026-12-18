package tech.fengli.app.cast

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import tech.fengli.app.Diag
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToInt

/**
 * H.264 编码器探测/能力校验：
 *  - 只接受支持 Surface 输入的 video/avc 编码器；硬件编码器排在前面，软编作为降级后备；
 *  - 分辨率、帧率、码率全部经过 MediaCodec 能力校验并按要求对齐/收缩；
 *  - 不合法的分辨率在进入 MediaCodec.configure 之前即被拦截，避免厂商编码器直接崩溃。
 */
object AvcSupport {
    data class EncoderSpec(
        val name: String,
        val hardware: Boolean,
        val softwareOnly: Boolean,
        val info: MediaCodecInfo
    )

    data class FormatPlan(
        val width: Int,
        val height: Int,
        val fps: Int,
        val bitrateKbps: Int,
        val resolutionScale: Double
    )

    /** 返回按“硬编优先、c2 优先”排序的 H.264 编码器。 */
    fun candidates(): List<EncoderSpec> {
        val result = ArrayList<EncoderSpec>()
        val seen = HashSet<String>()
        val infos = try {
            MediaCodecList(MediaCodecList.ALL_CODECS).codecInfos
        } catch (_: Throwable) {
            return result
        }
        for (info in infos) {
            if (!info.isEncoder) continue
            val avc = info.supportedTypes.any { it.equals(MediaFormat.MIMETYPE_VIDEO_AVC, true) }
            if (!avc) continue
            val name = info.name ?: continue
            if (!seen.add(name)) continue
            val lower = name.lowercase(Locale.US)
            val softwareFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                runCatching { info.isSoftwareOnly }.getOrDefault(false)
            } else {
                false
            }
            val hardwareFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                runCatching { info.isHardwareAccelerated }.getOrDefault(false)
            } else {
                false
            }
            val looksSoftware = softwareFlag || lower.startsWith("omx.google.") ||
                lower.contains(".sw.") || lower.contains("android") || lower.contains("google")
            val hardware = when {
                softwareFlag -> false
                hardwareFlag -> true
                else -> !looksSoftware
            }
            result.add(EncoderSpec(name, hardware, !hardware, info))
        }
        // 硬编优先；同为硬编时 c2 编码器优先（Android 10+ 厂商主推）
        result.sortWith(
            compareByDescending<EncoderSpec> { it.hardware }
                .thenBy { if (it.name.startsWith("c2.")) 0 else 1 }
        )
        return result
    }

    /**
     * 根据真实屏幕尺寸、最大宽度、目标帧率和 ABR 分辨率缩放，求一个编码器真正支持的尺寸/帧率/码率。
     * 优先级：尽量保持目标帧率（必要时缩小尺寸）；若编码器达不到目标帧率，再夹紧帧率。
     */
    fun planFormat(
        spec: EncoderSpec,
        sourceWidth: Int,
        sourceHeight: Int,
        maxWidth: Int,
        targetFps: Int,
        requestedKbps: Int,
        resolutionScale: Double
    ): FormatPlan? {
        val caps = runCatching { spec.info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC) }.getOrNull() ?: return null
        if (!caps.colorFormats.contains(MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)) return null
        val video = caps.videoCapabilities ?: return null
        val alignW = video.widthAlignment.coerceAtLeast(2)
        val alignH = video.heightAlignment.coerceAtLeast(2)
        val srcW = sourceWidth.coerceAtLeast(64)
        val srcH = sourceHeight.coerceAtLeast(64)
        val baseScale = minOf(1.0, maxWidth.toDouble() / maxOf(srcW, srcH).toDouble()) *
            resolutionScale.coerceIn(0.2, 1.0)
        val startW = alignDown((srcW * baseScale).roundToInt(), alignW)
        val startH = alignDown((srcH * baseScale).roundToInt(), alignH)
        if (startW < 64 || startH < 64) return null
        val wantedFps = targetFps.coerceIn(1, 120)

        var width = startW
        var height = startH
        var fps = wantedFps

        // 第一轮：保持目标帧率，逐步缩小尺寸直到编码器接受
        var found = false
        var steps = 0
        while (steps < 14 && width >= 64 && height >= 64) {
            if (supported(video, width, height, fps)) {
                found = true
                break
            }
            width = alignDown((width * 0.9).toInt(), alignW)
            height = alignDown((height * 0.9).toInt(), alignH)
            steps++
        }

        // 第二轮：编码器在常见尺寸下达不到目标帧率（如仅支持 30fps）时夹紧帧率再试
        if (!found) {
            width = startW
            height = startH
            val range = runCatching { video.getSupportedFrameRatesFor(width, height) }.getOrNull()
            var clamped = wantedFps
            if (range != null) {
                if (wantedFps.toDouble() > range.upper) clamped = floor(range.upper).toInt()
                else if (wantedFps.toDouble() < range.lower) clamped = ceil(range.lower).toInt()
            }
            fps = clamped.coerceIn(1, 120)
            steps = 0
            while (steps < 14 && width >= 64 && height >= 64) {
                if (supported(video, width, height, fps)) {
                    found = true
                    break
                }
                width = alignDown((width * 0.9).toInt(), alignW)
                height = alignDown((height * 0.9).toInt(), alignH)
                steps++
            }
        }
        if (!found) return null

        val bitrateRange = video.bitrateRange
        val requestedBps = requestedKbps.toLong().coerceAtLeast(1L) * 1000L
        val clampedBps = requestedBps.coerceIn(bitrateRange.lower.toLong(), bitrateRange.upper.toLong())
        val kbps = ((clampedBps + 500L) / 1000L).toInt().coerceAtLeast(1)
        return FormatPlan(width, height, fps, kbps, resolutionScale)
    }

    /** 选择一组编码参数（含初始分辨率）并完成 MediaCodec.configure；失败返回 null。 */
    fun configure(spec: EncoderSpec, width: Int, height: Int, fps: Int, bitrateKbps: Int): MediaCodecConfig? {
        val caps = runCatching { spec.info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC) }.getOrNull() ?: return null
        if (!caps.colorFormats.contains(MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)) return null
        val encoderCaps = caps.encoderCapabilities
        val bitrateMode = if (runCatching {
                encoderCaps.isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
            }.getOrDefault(false)
        ) {
            MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR
        } else {
            MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR
        }
        val baselineSupported = runCatching {
            caps.profileLevels.any {
                it.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline ||
                    it.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileConstrainedBaseline
            }
        }.getOrDefault(false)

        // 顺序有意义：越靠前越重要。configure 失败时从尾部逐个丢弃可选参数。
        val optional = ArrayList<Pair<String, Int>>()
        optional.add("max-b-frames" to 0) // 禁止 B 帧，避免重排延迟
        if (baselineSupported) optional.add(MediaFormat.KEY_PROFILE to MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
        optional.add(MediaFormat.KEY_BITRATE_MODE to bitrateMode)
        // 静止画面也至少每 250ms 重编一次上一帧，保证关键帧请求/状态统计不会因无画面变化而饿死
        optional.add("repeat-previous-frame-after" to 250_000)
        optional.add("latency" to 0)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            optional.add(MediaFormat.KEY_LOW_LATENCY to 1)
        }
        optional.add("priority" to 0)

        for (keep in optional.size downTo 0) {
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height)
            format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            format.setInteger(MediaFormat.KEY_BIT_RATE, bitrateKbps * 1000)
            format.setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            for (i in 0 until keep) {
                val (key, value) = optional[i]
                format.setInteger(key, value)
            }
            val codec = try {
                MediaCodec.createByCodecName(spec.name)
            } catch (_: Throwable) {
                null
            } ?: continue
            try {
                codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                val bFramesDisabled = keep >= 1
                val profileForced = keep >= 2 && baselineSupported
                Diag.log(
                    "编码器配置成功 " + spec.name + " " + width + "x" + height + "@" + fps +
                        " " + bitrateKbps + "kbps 可选参数=" + keep + "/" + optional.size +
                        " 禁B帧=" + bFramesDisabled + " Baseline=" + profileForced +
                        " bitrateMode=" + if (bitrateMode == MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR) "CBR" else "VBR"
                )
                if (!bFramesDisabled) {
                    Diag.log("警告：编码器 " + spec.name + " 仅接受基础参数，无法显式关闭 B 帧；将继续使用并观察低延迟表现")
                }
                return MediaCodecConfig(codec, bitrateMode, bFramesDisabled, profileForced)
            } catch (e: Throwable) {
                runCatching { codec.release() }
                Diag.log(
                    "编码器配置失败 " + spec.name + " keep=" + keep + "/" + optional.size + "：" +
                        e.javaClass.simpleName + " " + (e.message ?: "")
                )
            }
        }
        return null
    }

    private fun supported(video: MediaCodecInfo.VideoCapabilities, width: Int, height: Int, fps: Int): Boolean {
        return runCatching { video.areSizeAndRateSupported(width, height, fps.toDouble()) }.getOrDefault(false)
    }

    private fun alignDown(value: Int, align: Int): Int {
        if (align <= 1) return value and 0x7ffffffe
        val aligned = (value / align) * align
        return aligned - (aligned and 1)
    }

    data class MediaCodecConfig(
        val codec: MediaCodec,
        val bitrateMode: Int,
        val bFramesDisabled: Boolean,
        val profileForced: Boolean
    )
}
