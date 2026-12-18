package tech.fengli.app.cast

import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.view.Surface
import tech.fengli.app.Diag
import java.io.ByteArrayOutputStream

/**
 * 一次编码会话：MediaCodec 输入 Surface 直接接收 VirtualDisplay 的合成画面，
 * 不经过 ImageReader/纹理/Bitmap（与 scrcpy 相同的零拷贝采集路径）。
 * 分辨率变化或运行时回退编码器时由 CastSender 重建整个会话。
 */
class ScreenAvcEncoder(
    private val projection: MediaProjection,
    val spec: AvcSupport.EncoderSpec,
    val plan: AvcSupport.FormatPlan,
    bitrateKbps: Int,
    private val dpi: Int,
    private val onFrame: (ScreenAvcEncoder, ByteArray, Long, Boolean) -> Unit,
    private val onError: (ScreenAvcEncoder, String) -> Unit
) {
    @Volatile private var running = false
    @Volatile private var errorReported = false
    @Volatile private var lastSyncRequestAt = 0L

    private var codec: MediaCodec? = null
    private var inputSurface: Surface? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var outputThread: Thread? = null
    private val configLock = Any()
    private var configBytes: ByteArray = ByteArray(0)
    private var currentBitrateKbps: Int = bitrateKbps

    val isRunning: Boolean get() = running

    fun start(): Boolean {
        if (running) return true
        val configured = AvcSupport.configure(spec, plan.width, plan.height, plan.fps, currentBitrateKbps)
        if (configured == null) {
            Diag.log("编码会话启动失败：无法 configure " + spec.name)
            return false
        }
        val c = configured.codec
        codec = c
        return try {
            val surface = c.createInputSurface()
            inputSurface = surface
            c.start()
            val display = projection.createVirtualDisplay(
                "FengliCast",
                plan.width,
                plan.height,
                dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                surface,
                null,
                Handler(Looper.getMainLooper())
            )
            if (display == null) {
                Diag.log("编码会话启动失败：VirtualDisplay 为空")
                stop()
                return false
            }
            virtualDisplay = display
            running = true
            outputThread = Thread({ outputLoop(c) }, "FengliEncOut").apply {
                isDaemon = true
                start()
            }
            Diag.log(
                "编码会话已启动 " + spec.name + " 硬件=" + spec.hardware +
                    " " + plan.width + "x" + plan.height + "@" + plan.fps +
                    " " + currentBitrateKbps + "kbps dpi=" + dpi +
                    " 禁B帧=" + configured.bFramesDisabled + " Baseline=" + configured.profileForced
            )
            true
        } catch (e: Throwable) {
            Diag.log("编码会话启动异常：" + e.javaClass.simpleName + " " + (e.message ?: ""))
            stop()
            false
        }
    }

    fun stop() {
        running = false
        val vd = virtualDisplay
        virtualDisplay = null
        try {
            vd?.release()
        } catch (_: Throwable) {
        }
        val c = codec
        try {
            c?.stop()
        } catch (_: Throwable) {
        }
        val t = outputThread
        outputThread = null
        if (t != null && t !== Thread.currentThread()) {
            try {
                t.join(700)
            } catch (_: InterruptedException) {
            }
        }
        try {
            inputSurface?.release()
        } catch (_: Throwable) {
        }
        inputSurface = null
        try {
            c?.release()
        } catch (_: Throwable) {
        }
        codec = null
    }

    /** 运行时修改码率上限（ABR 分辨率已到底后使用）；失败返回 false。 */
    fun updateBitrate(kbps: Int): Boolean {
        val c = codec ?: return false
        // 运行时同样做码率范围校验，避免 ABR 目标低于编码器下限导致 setParameters 被忽略
        val range = runCatching {
            spec.info.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC).videoCapabilities.bitrateRange
        }.getOrNull()
        val requestedBps = kbps.toLong().coerceAtLeast(1L) * 1000L
        val clampedBps = if (range != null) {
            requestedBps.coerceIn(range.lower.toLong(), range.upper.toLong())
        } else {
            requestedBps
        }
        val safe = (clampedBps / 1000L).toInt().coerceAtLeast(200)
        if (safe == currentBitrateKbps) return true
        return try {
            val params = Bundle()
            params.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, safe * 1000)
            c.setParameters(params)
            currentBitrateKbps = safe
            Diag.log("编码码率已更新为 " + safe + "kbps")
            true
        } catch (e: Throwable) {
            Diag.log("更新编码码率失败：" + e.javaClass.simpleName + " " + (e.message ?: ""))
            false
        }
    }

    /** 请求编码器下一帧输出 IDR（接收端 NACK 丢帧 / 关键帧请求）。 */
    @Synchronized
    fun requestSyncFrame() {
        if (!running) return
        val now = System.currentTimeMillis()
        if (now - lastSyncRequestAt < 80) return
        lastSyncRequestAt = now
        val c = codec ?: return
        try {
            val params = Bundle()
            params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
            c.setParameters(params)
        } catch (_: Throwable) {
        }
    }

    private fun outputLoop(c: MediaCodec) {
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_DISPLAY)
        } catch (_: Throwable) {
        }
        val info = MediaCodec.BufferInfo()
        while (running) {
            val index = try {
                c.dequeueOutputBuffer(info, 10_000L)
            } catch (e: IllegalStateException) {
                if (running) reportError("编码器出队异常：" + (e.message ?: ""))
                break
            } catch (e: Throwable) {
                if (running) reportError("编码器异常：" + e.javaClass.simpleName + " " + (e.message ?: ""))
                break
            }
            if (index == MediaCodec.INFO_TRY_AGAIN_LATER) continue
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                runCatching { readCodecConfigFromFormat(c.outputFormat) }
                continue
            }
            if (index < 0) continue
            var handled = false
            try {
                val buffer = c.getOutputBuffer(index)
                val flags = info.flags
                val isConfig = flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
                val isEos = flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
                if (buffer != null && info.size > 0) {
                    val copy = buffer.duplicate()
                    copy.position(info.offset)
                    copy.limit(info.offset + info.size)
                    val data = ByteArray(info.size)
                    copy.get(data)
                    if (isConfig) {
                        cacheConfig(data)
                    } else if (!isEos) {
                        val keyframe = (flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0) || AvcUtils.containsIdr(data)
                        val out = if (keyframe) withParameterSets(data) else data
                        if (out.isNotEmpty()) {
                            onFrame(this, out, info.presentationTimeUs, keyframe)
                        }
                        handled = true
                    }
                }
                if (isEos && running) {
                    reportError("编码器输出结束")
                }
            } catch (e: Throwable) {
                if (running) reportError("读取编码输出失败：" + e.javaClass.simpleName + " " + (e.message ?: ""))
            } finally {
                try {
                    c.releaseOutputBuffer(index, false)
                } catch (_: Throwable) {
                }
            }
            if (!running) break
            if (handled) {
                // 无需额外处理：每帧编码结果都立即通过 UDP 发送，不存在 B 帧重排队列
            }
        }
    }

    private fun readCodecConfigFromFormat(format: MediaFormat) {
        val out = ByteArrayOutputStream()
        for (key in arrayOf("csd-0", "csd-1", "csd-2")) {
            val buffer = try {
                format.getByteBuffer(key)
            } catch (_: Throwable) {
                null
            } ?: continue
            val dup = buffer.duplicate()
            val bytes = ByteArray(dup.remaining())
            dup.get(bytes)
            if (bytes.isNotEmpty()) out.write(AvcUtils.ensureAnnexB(bytes))
        }
        val merged = out.toByteArray()
        if (merged.isNotEmpty()) cacheConfig(merged)
    }

    private fun cacheConfig(data: ByteArray) {
        if (data.isEmpty()) return
        val normalized = AvcUtils.ensureAnnexB(data)
        synchronized(configLock) {
            if (!normalized.contentEquals(configBytes)) {
                configBytes = normalized
                Diag.log("编码器 SPS/PPS 已缓存 " + normalized.size + "B")
            }
        }
    }

    private fun withParameterSets(frame: ByteArray): ByteArray {
        if (AvcUtils.containsParameterSets(frame)) return frame
        val config = synchronized(configLock) { configBytes }
        if (config.isEmpty()) return frame
        return AvcUtils.concat(config, frame)
    }

    private fun reportError(message: String) {
        if (errorReported) return
        errorReported = true
        running = false
        Diag.log("编码会话错误 " + spec.name + "：" + message)
        try {
            onError(this, message)
        } catch (_: Throwable) {
        }
    }
}
