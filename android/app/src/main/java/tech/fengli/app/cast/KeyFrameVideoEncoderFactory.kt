package tech.fengli.app.cast

import org.webrtc.EncodedImage
import org.webrtc.VideoCodecInfo
import org.webrtc.VideoCodecStatus
import org.webrtc.VideoEncoder
import org.webrtc.VideoEncoderFactory
import org.webrtc.VideoFrame

/**
 * Android 端编码器包装（底层仍是 WebRTC 的 MediaCodec 硬件编码器）：
 *
 * 1. 每隔 [keyFrameIntervalMs] 强制一个关键帧。SDK 自带的 HardwareVideoEncoderFactory
 *    把 MediaFormat 的 i-frame-interval 固定写成了 3600 秒，等于不会定期出关键帧；
 *    弱网恢复、画面突变或新窗口出现时只能等对端发 PLI，延迟会明显抖动。
 * 2. 统计“采集到编码完成”的耗时（VideoFrame/EncodedImage 的 captureTimeNs 为采集时刻，
 *    与 System.nanoTime() 同为单调时钟），供实时日志输出，便于定位高延迟出现在采集
 *    还是编码环节。
 *
 * 说明：H.264 采用 Constrained Baseline（见 WebRtcEngine 中 DefaultVideoEncoderFactory
 * 的 enableH264HighProfile=false），Baseline 不带 B 帧，因此无需额外关闭 B 帧。
 */
class KeyFrameVideoEncoderFactory(
    private val delegate: VideoEncoderFactory,
    private val keyFrameIntervalMs: Long,
    private val onCaptureToEncodeMs: ((Double) -> Unit)? = null
) : VideoEncoderFactory {

    override fun createEncoder(info: VideoCodecInfo): VideoEncoder? {
        val encoder = delegate.createEncoder(info) ?: return null
        return KeyFrameVideoEncoder(encoder, keyFrameIntervalMs, onCaptureToEncodeMs)
    }

    override fun getSupportedCodecs(): Array<VideoCodecInfo> = delegate.getSupportedCodecs()
}

private class KeyFrameVideoEncoder(
    private val delegate: VideoEncoder,
    private val keyFrameIntervalMs: Long,
    private val onCaptureToEncodeMs: ((Double) -> Unit)?
) : VideoEncoder {

    private var lastKeyFrameAtNs = 0L

    override fun initEncode(
        settings: VideoEncoder.Settings,
        callback: VideoEncoder.Callback
    ): VideoCodecStatus {
        val wrapped = object : VideoEncoder.Callback {
            override fun onEncodedFrame(frame: EncodedImage, info: VideoEncoder.CodecSpecificInfo) {
                val captureNs = frame.captureTimeNs
                if (captureNs > 0) {
                    val latencyNs = System.nanoTime() - captureNs
                    // 过滤时钟基准不同或异常大的值，避免日志里出现离谱的数据
                    if (latencyNs in 0..5_000_000_000L) {
                        onCaptureToEncodeMs?.invoke(latencyNs / 1_000_000.0)
                    }
                }
                callback.onEncodedFrame(frame, info)
            }
        }
        return delegate.initEncode(settings, wrapped)
    }

    override fun release(): VideoCodecStatus = delegate.release()

    override fun encode(frame: VideoFrame, info: VideoEncoder.EncodeInfo): VideoCodecStatus {
        val now = System.nanoTime()
        val types = info.frameTypes.copyOf()
        var keyFrame = types.any { it == EncodedImage.FrameType.VideoFrameKey }
        if (!keyFrame && types.isNotEmpty() &&
            now - lastKeyFrameAtNs >= keyFrameIntervalMs * 1_000_000L
        ) {
            for (i in types.indices) types[i] = EncodedImage.FrameType.VideoFrameKey
            keyFrame = true
        }
        if (keyFrame) lastKeyFrameAtNs = now
        return delegate.encode(frame, VideoEncoder.EncodeInfo(types))
    }

    override fun setRateAllocation(
        allocation: VideoEncoder.BitrateAllocation,
        framerateFps: Int
    ): VideoCodecStatus = delegate.setRateAllocation(allocation, framerateFps)

    override fun setRates(parameters: VideoEncoder.RateControlParameters): VideoCodecStatus =
        delegate.setRates(parameters)

    override fun getScalingSettings(): VideoEncoder.ScalingSettings = delegate.getScalingSettings()

    override fun getResolutionBitrateLimits(): Array<VideoEncoder.ResolutionBitrateLimits> =
        delegate.getResolutionBitrateLimits()

    override fun getImplementationName(): String = delegate.getImplementationName()

    override fun getEncoderInfo(): VideoEncoder.EncoderInfo = delegate.getEncoderInfo()

    override fun isHardwareEncoder(): Boolean = delegate.isHardwareEncoder()
}
