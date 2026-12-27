package tech.fengli.app.cast

import android.content.Context
import android.content.Intent
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import tech.fengli.app.Diag
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 手机→Windows 投屏发送端（自研 RTP/UDP 内核）。
 *
 * 采集：MediaProjection + VirtualDisplay(AUTO_MIRROR) 直接渲染到 MediaCodec 输入 Surface；
 * 编码：H.264 硬编优先、失败降级软编；SPS/PPS 随每个 IDR 发送；
 * 传输：RTP 分片 + UDP，NACK 命中环形缓存立即重传；
 * 控制：探针 RTT、接收端 REPORT/NACK/KEYFRAME_REQ 驱动 ABR 与关键帧恢复。
 *
 * 线程：
 *  - control：单线程调度器，负责编码器生命周期、ABR、统计、探针；
 *  - output：MediaCodec 出队线程，仅做读取与发送；
 *  - receive：UDP 反馈接收线程（在 UdpCastTransport 内部）。
 */
class CastSender(
    context: Context,
    private val castId: String,
    private val host: String,
    private val port: Int,
    private val token: Long,
    private val targetFps: Int,
    private val maxWidth: Int,
    private val bitrateMode: String,
    private val requestedBitrateKbps: Int,
    private val resultCode: Int,
    private val projectionData: Intent,
    private val listener: Listener
) {
    interface Listener {
        fun onStarted(encoderName: String, hardware: Boolean, width: Int, height: Int, fps: Int)
        fun onEncoderChanged(encoderName: String, hardware: Boolean)
        fun onFailed(message: String)
        fun onStats(stats: SenderStats)
        fun onQuality(message: String)
        /** 手动恢复画质的结果（协议 §5.4）；无变化时 changed=false */
        fun onAbrRestoreResult(changed: Boolean, message: String) {}
    }

    data class SenderStats(
        val width: Int,
        val height: Int,
        val fps: Int,
        val kbps: Int,
        val rttMs: Int,
        val lossPermille: Int,
        val jitterMs: Int,
        val bufferDelayMs: Int,
        val targetKbps: Int,
        val peakKbps: Int = 0,
        val scalePercent: Int,
        val encoderName: String,
        val hardware: Boolean,
        val nacksReceived: Int,
        val resends: Int,
        /** 编码耗时（毫秒）；无采样时为 -1，UI 按「不可用」处理 */
        val encodeMs: Double = -1.0,
        val fragSent: Long = -1L,
        val framesSent: Long = -1L
    )

    private val appContext = context.applicationContext
    private val control: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, CONTROL_THREAD_NAME).apply { isDaemon = true }
    }
    private val manual: Boolean = bitrateMode == "manual"
    /**
     * Android 14+ 一个 MediaProjection 只允许调用一次 createVirtualDisplay()。
     * 投屏期间不能为了切换分辨率/降级编码器而重建采集会话，否则会抛 SecurityException。
     * 旧系统仍保留重建能力，新系统走"只调码率 + 无法继续时给出明确提示"的安全路径。
     */
    private val canRebuildSession: Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE
    private val candidates = ArrayList<AvcSupport.EncoderSpec>()
    private var specIndex = 0

    @Volatile private var stopped = false
    private var startRequested = false
    private var cleanedUp = false
    private val cleanupLatch = CountDownLatch(1)
    private val startedNotified = AtomicBoolean(false)
    private val frameCounter = AtomicInteger(0)
    private val encodedWindowCount = AtomicLong(0)
    private val keyframeWindowCount = AtomicLong(0)
    private val encodeLatencySumUs = AtomicLong(0)
    private val encodeLatencyCount = AtomicLong(0)

    private var projection: MediaProjection? = null
    private var projectionCallback: MediaProjection.Callback? = null
    private var displayListener: DisplayManager.DisplayListener? = null
    private var transport: UdpCastTransport? = null
    private var abr: AbrController? = null

    @Volatile private var activeSpec: AvcSupport.EncoderSpec? = null
    @Volatile private var activePlan: AvcSupport.FormatPlan? = null
    @Volatile private var activeSession: ScreenAvcEncoder? = null
    private var lastSourceWidth = 0
    private var lastSourceHeight = 0
    private var lastReportSeqHandled = -1
    private var lastStatsAtMs = 0L
    private var lastStatsBytes = 0L
    private var lastQualityNoticeAtMs = 0L
    private val scheduled = ArrayList<ScheduledFuture<*>>()

    fun start() {
        if (startRequested) return
        startRequested = true
        runOnControl { startInternal() }
    }

    /**
     * 幂等停止：立即阻断后续发送，在控制线程释放编解码器/投影/UDP。
     * 非控制线程调用时会等待清理完成（最多 1.5s），确保 MediaProjection 已停止后再停前台服务，
     * 避免 Android 14+ 出现“服务已停但录屏仍存活”的窗口。
     */
    fun stop() {
        if (!stopped) {
            stopped = true
            runOnControl { cleanupInternal() }
        }
        if (Thread.currentThread().name != CONTROL_THREAD_NAME) {
            try {
                cleanupLatch.await(1500L, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }

    private fun startInternal() {
        if (stopped || cleanedUp) return
        try {
            val manager = appContext.getSystemService(MediaProjectionManager::class.java)
                ?: throw IllegalStateException("MediaProjectionManager 不可用")
            val mp = manager.getMediaProjection(resultCode, projectionData)
                ?: throw IllegalStateException("未获得 MediaProjection")
            projection = mp
            // Android 14+：必须在 createVirtualDisplay 之前注册回调，且授权令牌只能用一次
            val callback = object : MediaProjection.Callback() {
                override fun onStop() {
                    if (!stopped) runOnControl { failInternal("屏幕录制已被系统停止。") }
                }
            }
            projectionCallback = callback
            mp.registerCallback(callback, Handler(Looper.getMainLooper()))

            val tx = UdpCastTransport(
                host = host,
                port = port,
                token = token,
                ssrc = java.util.Random().nextInt(),
                onKeyframeRequested = {
                    runOnControl { if (!stopped) activeSession?.requestSyncFrame() }
                },
                onTransportError = { message ->
                    runOnControl { if (!stopped) failInternal(message) }
                }
            )
            tx.start()
            transport = tx

            val list = AvcSupport.candidates()
            if (list.isEmpty()) {
                failInternal("设备没有可用的 H.264 编码器。")
                return
            }
            candidates.clear()
            candidates.addAll(list)
            val size = displaySize()
            lastSourceWidth = size.x
            lastSourceHeight = size.y
            Diag.log(
                "编码器候选=" + candidates.joinToString { it.name + if (it.hardware) "(硬)" else "(软)" } +
                    " 屏幕=" + size.x + "x" + size.y + " 目标=" + targetFps + "fps 码率=" + requestedBitrateKbps + "kbps"
            )

            var launched = false
            for (i in candidates.indices) {
                val spec = candidates[i]
                val plan = AvcSupport.planFormat(spec, size.x, size.y, maxWidth, targetFps, requestedBitrateKbps, 1.0)
                if (plan == null) {
                    Diag.log("跳过编码器 " + spec.name + "：不支持所需分辨率/帧率")
                    continue
                }
                val abrCandidate = AbrController(plan.bitrateKbps, manual, allowResolutionChanges = canRebuildSession)
                val session = createSession(spec, plan, abrCandidate.targetKbps)
                activeSpec = spec
                activePlan = plan
                abr = abrCandidate
                activeSession = session
                specIndex = i
                if (session.start()) {
                    launched = true
                    break
                }
                activeSession = null
                session.stop()
                Diag.log("编码器启动失败，尝试下一个候选：" + spec.name)
            }
            if (!launched) {
                failInternal("无法启动 H.264 编码器（硬编/软编均失败）。")
                return
            }
            val plan = activePlan ?: return
            if (plan.fps != targetFps) {
                Diag.log("编码器不支持 " + targetFps + "fps，已夹紧到 " + plan.fps + "fps 以保证可用")
            }
            Diag.log(
                "投屏发送端已启动 cast=" + castId + " UDP->" + host + ":" + port +
                    " 编码=" + (activeSpec?.name ?: "?") + " " + plan.width + "x" + plan.height + "@" + plan.fps +
                    " 码率=" + plan.bitrateKbps + "kbps 模式=" + bitrateMode +
                    " 缩放阶梯=" + AbrController.RESOLUTION_LADDER.joinToString { ((it * 100).toInt()).toString() + "%" }
            )
            registerDisplayListener()
            scheduleTasks()
        } catch (e: Throwable) {
            failInternal("启动投屏编码失败：" + e.javaClass.simpleName + " " + (e.message ?: ""))
        }
    }

    private fun createSession(
        spec: AvcSupport.EncoderSpec,
        plan: AvcSupport.FormatPlan,
        bitrateKbps: Int
    ): ScreenAvcEncoder {
        val mp = projection ?: throw IllegalStateException("MediaProjection 尚未就绪")
        return ScreenAvcEncoder(
            projection = mp,
            spec = spec,
            plan = plan,
            bitrateKbps = bitrateKbps,
            dpi = appContext.resources.displayMetrics.densityDpi,
            onFrame = { session, data, ptsUs, keyframe ->
                if (!stopped && session === activeSession) onEncodedFrame(session, data, ptsUs, keyframe)
            },
            onError = { session, message ->
                if (!stopped) runOnControl { handleSessionError(session, message) }
            }
        )
    }

    private fun scheduleTasks() {
        val scheduler = control
        scheduled.add(
            scheduler.scheduleAtFixedRate({
                try {
                    if (!stopped) transport?.sendProbe()
                } catch (e: Throwable) {
                    Diag.log("发送 UDP 探针异常：" + (e.message ?: ""))
                }
            }, 0L, 500L, TimeUnit.MILLISECONDS)
        )
        scheduled.add(
            scheduler.scheduleAtFixedRate({
                try {
                    if (!stopped) activeSession?.requestSyncFrame()
                } catch (_: Throwable) {
                }
            }, 1000L, 1000L, TimeUnit.MILLISECONDS)
        )
        scheduled.add(
            scheduler.scheduleAtFixedRate({
                try {
                    if (!stopped) tickAbr()
                } catch (e: Throwable) {
                    Diag.log("ABR 异常：" + (e.message ?: ""))
                }
            }, 250L, 250L, TimeUnit.MILLISECONDS)
        )
        scheduled.add(
            scheduler.scheduleAtFixedRate({
                try {
                    if (!stopped) tickStats()
                } catch (e: Throwable) {
                    Diag.log("发送统计异常：" + (e.message ?: ""))
                }
            }, 1000L, 1000L, TimeUnit.MILLISECONDS)
        )
    }

    private fun tickAbr() {
        val abr = abr ?: return
        val tx = transport ?: return
        val snapshot = tx.snapshot()
        val report = snapshot.report ?: return
        if (snapshot.reportSeq == lastReportSeqHandled) return
        lastReportSeqHandled = snapshot.reportSeq
        val total = report.packetsReceived + report.packetsLost
        val lossPermille = if (total > 0) report.packetsLost * 1000 / total else 0
        val previousKbps = abr.targetKbps
        val action = abr.onReport(
            nowMs = System.currentTimeMillis(),
            lossPermille = lossPermille,
            rttMs = snapshot.rttMs,
            jitterUs = report.jitterUs,
            nackSent = report.nackSent,
            packetsReceived = report.packetsReceived
        ) ?: return
        Diag.log(
            "ABR " + action.message + " 目标码率=" + action.targetKbps +
                " 缩放=" + ((action.resolutionScale * 100).toInt()) + "% 丢包=" + lossPermille +
                "‰ RTT=" + snapshot.rttMs + "ms NACK=" + report.nackSent + " 重传=" + snapshot.resends
        )
        var applied = true
        if (action.bitrateChanged) {
            val ok = activeSession?.updateBitrate(action.targetKbps) ?: false
            if (!ok) {
                if (canRebuildSession) {
                    val plan = planForScale(abr.resolutionScale, action.targetKbps)
                    if (plan != null) {
                        restartSession(plan, "码率更新失败，重建编码器")
                    } else {
                        applied = false
                    }
                } else {
                    // Android 14+ 不能重建 VirtualDisplay：回滚目标值，继续使用当前编码码率
                    abr.revertBitrate(previousKbps)
                    applied = false
                    Diag.log("ABR 码率更新失败，保持当前码率 " + previousKbps + "kbps（不重建采集会话）")
                }
            }
        }
        if (action.resolutionChanged && applied) {
            val spec = activeSpec
            if (spec != null) {
                val plan = planForScale(action.resolutionScale, action.targetKbps)
                if (plan != null) {
                    restartSession(plan, "ABR 分辨率切换")
                } else {
                    Diag.log("ABR 分辨率切换失败：编码器不支持 " + action.resolutionScale + " 缩放")
                }
            }
        }
        if (applied) notifyQuality(action.message)
    }

    /**
     * 手动恢复画质（协议 §5.4）：由 UI 或电脑端 `cast.abr_restore` 触发。
     *
     * Android 14+（canRebuildSession=false）只把码率提到峰值，绝不重建 VirtualDisplay；
     * Android 13 及以下会按既有流程重建会话以恢复分辨率。
     */
    fun restoreToPeak() {
        runOnControl {
            if (stopped) return@runOnControl
            val current = abr ?: return@runOnControl
            val previousKbps = current.targetKbps
            val action = current.restoreToPeak(System.currentTimeMillis())
            if (action == null) {
                try {
                    listener.onAbrRestoreResult(false, "当前已是峰值画质")
                } catch (_: Throwable) {
                }
                return@runOnControl
            }
            var applied = true
            if (action.bitrateChanged) {
                val ok = activeSession?.updateBitrate(action.targetKbps) ?: false
                if (!ok) {
                    current.revertBitrate(previousKbps)
                    applied = false
                    Diag.log("手动恢复码率失败，保持当前码率 " + previousKbps + "kbps（不重建采集会话）")
                }
            }
            if (applied && action.resolutionChanged) {
                if (canRebuildSession) {
                    val plan = planForScale(action.resolutionScale, action.targetKbps)
                    if (plan != null) {
                        restartSession(plan, "手动恢复画质")
                    } else {
                        applied = false
                    }
                } else {
                    // 理论上不会发生：allowResolutionChanges=false 时 AbrController 固定 scaleIndex=0
                    Diag.log("手动恢复忽略分辨率切换：当前系统不允许重建 VirtualDisplay")
                }
            }
            Diag.log(
                "手动恢复画质 applied=" + applied + " " + action.message +
                    " 目标码率=" + action.targetKbps + "kbps 缩放=" +
                    ((action.resolutionScale * 100).toInt()) + "%"
            )
            try {
                listener.onAbrRestoreResult(applied, action.message)
            } catch (_: Throwable) {
            }
        }
    }

    private fun tickStats() {
        val now = System.currentTimeMillis()
        val tx = transport ?: return
        val settings = abr
        val plan = activePlan ?: return
        val spec = activeSpec ?: return
        val snapshot = tx.snapshot()
        val elapsed = if (lastStatsAtMs > 0) (now - lastStatsAtMs) else 1000L
        val kbps = if (lastStatsAtMs > 0) {
            (((snapshot.bytesSent - lastStatsBytes) * 8L) / maxOf(1L, elapsed)).toInt().coerceAtLeast(0)
        } else {
            0
        }
        lastStatsAtMs = now
        lastStatsBytes = snapshot.bytesSent
        val fps = encodedWindowCount.getAndSet(0).toInt()
        val keyframes = keyframeWindowCount.getAndSet(0).toInt()
        val latencySamples = encodeLatencyCount.getAndSet(0)
        val latencySum = encodeLatencySumUs.getAndSet(0)
        val encodeMs = if (latencySamples > 0) latencySum.toDouble() / latencySamples / 1000.0 else -1.0
        val report = snapshot.report
        val lossPermille = if (report != null) {
            val total = report.packetsReceived + report.packetsLost
            if (total > 0) report.packetsLost * 1000 / total else 0
        } else {
            0
        }
        val jitterMs = (report?.jitterUs ?: 0) / 1000
        val bufferMs = report?.bufferDelayMs ?: 0
        val targetKbps = settings?.targetKbps ?: plan.bitrateKbps
        val encoderLabel = spec.name + if (spec.hardware) "(硬编)" else "(软编)"
        Diag.log(
            "发送统计 编码尺寸=" + plan.width + "x" + plan.height + "@" + plan.fps + "fps " +
                "发送fps=" + fps + " 关键帧=" + keyframes + " 码率=" + kbps + "kbps 目标码率=" + targetKbps + "kbps " +
                "编码耗时=" + (if (encodeMs >= 0) "%.1f".format(encodeMs) else "—") + "ms " +
                "RTT=" + snapshot.rttMs + "ms 丢包=" + lossPermille + "‰ 抖动=" + jitterMs + "ms 缓冲=" + bufferMs + "ms " +
                "NACK=" + snapshot.nacksReceived + " 重传=" + snapshot.resends + " NACK发送=" + (report?.nackSent ?: 0) +
                " 缩放=" + ((settings?.resolutionScale ?: 1.0) * 100).toInt() + "% 编码器=" + encoderLabel
        )
        try {
            listener.onStats(
                SenderStats(
                    width = plan.width,
                    height = plan.height,
                    fps = fps,
                    kbps = kbps,
                    rttMs = snapshot.rttMs,
                    lossPermille = lossPermille,
                    jitterMs = jitterMs,
                    bufferDelayMs = bufferMs,
                    targetKbps = targetKbps,
                    peakKbps = settings?.peakKbps ?: plan.bitrateKbps,
                    scalePercent = ((settings?.resolutionScale ?: 1.0) * 100).toInt(),
                    encoderName = spec.name,
                    hardware = spec.hardware,
                    nacksReceived = snapshot.nacksReceived,
                    resends = snapshot.resends,
                    encodeMs = encodeMs,
                    fragSent = snapshot.fragSent,
                    framesSent = snapshot.framesSent
                )
            )
        } catch (_: Throwable) {
        }
    }

    private fun onEncodedFrame(session: ScreenAvcEncoder, data: ByteArray, ptsUs: Long, keyframe: Boolean) {
        if (stopped || session !== activeSession) return
        val tx = transport ?: return
        val frameId = frameCounter.getAndIncrement()
        val sent = tx.sendFrame(frameId, ptsUs, keyframe, data)
        if (sent <= 0) return
        val latencyUs = System.nanoTime() / 1000L - ptsUs
        if (latencyUs in 0..2_000_000L) {
            encodeLatencySumUs.addAndGet(latencyUs)
            encodeLatencyCount.incrementAndGet()
        }
        encodedWindowCount.incrementAndGet()
        if (keyframe) keyframeWindowCount.incrementAndGet()
        if (startedNotified.compareAndSet(false, true)) {
            val spec = activeSpec
            val plan = activePlan
            if (spec != null && plan != null) {
                runOnControl {
                    if (!stopped) listener.onStarted(spec.name, spec.hardware, plan.width, plan.height, plan.fps)
                }
            }
        }
    }

    private fun restartSession(plan: AvcSupport.FormatPlan, reason: String) {
        if (!canRebuildSession) {
            // 兜底：Android 14+ 不可复用同一个 MediaProjection 再次创建 VirtualDisplay
            failInternal("当前系统不支持在投屏中重建采集会话，请重新发起投屏。")
            return
        }
        val spec = activeSpec ?: return
        val old = activeSession
        activeSession = null
        old?.stop()
        val abrNow = abr
        val bitrate = abrNow?.targetKbps ?: plan.bitrateKbps
        val session = createSession(spec, plan, bitrate)
        activeSession = session
        if (!session.start()) {
            activeSession = null
            session.stop()
            failInternal("重建编码器失败：" + reason)
            return
        }
        activePlan = plan
        Diag.log(
            "编码会话重建：" + reason + " 编码尺寸=" + plan.width + "x" + plan.height + "@" + plan.fps +
                " 码率=" + bitrate + "kbps 编码器=" + spec.name
        )
    }

    private fun handleSessionError(failed: ScreenAvcEncoder, message: String) {
        if (stopped || failed !== activeSession) return
        Diag.log("运行时编码器异常：" + message)
        activeSession = null
        failed.stop()
        if (!canRebuildSession) {
            // Android 14+ 无法用同一投影令牌重建 VirtualDisplay，给出明确失败原因而不是触发系统异常
            Diag.log("Android 14+ 不允许重建 VirtualDisplay，无法在线降级编码器，结束本次投屏")
            failInternal("编码器运行异常，请重新发起投屏。")
            return
        }
        Diag.log("运行时编码器异常，尝试降级到后续编码器")
        val oldScaleIndex = abr?.scaleIndex ?: 0
        val oldScale = abr?.resolutionScale ?: 1.0
        val oldTarget = abr?.targetKbps ?: requestedBitrateKbps
        while (specIndex + 1 < candidates.size) {
            specIndex += 1
            val spec = candidates[specIndex]
            val plan = planForScaleFor(spec, oldScale, oldTarget) ?: continue
            val newAbr = AbrController(plan.bitrateKbps, manual, oldScaleIndex, allowResolutionChanges = canRebuildSession)
            val session = createSession(spec, plan, newAbr.targetKbps)
            activeSpec = spec
            activePlan = plan
            abr = newAbr
            activeSession = session
            if (session.start()) {
                Diag.log("已降级编码器：" + spec.name + " 硬件=" + spec.hardware)
                try {
                    listener.onEncoderChanged(spec.name, spec.hardware)
                } catch (_: Throwable) {
                }
                if (!spec.hardware) notifyQuality("硬件编码器不可用，已切换为软件编码")
                return
            }
            activeSession = null
            session.stop()
            Diag.log("降级编码器启动失败：" + spec.name)
        }
        failInternal("编码器运行异常，且没有可降级的 H.264 编码器。")
    }

    private fun planForScale(scale: Double, requestedKbps: Int): AvcSupport.FormatPlan? {
        val spec = activeSpec ?: return null
        return planForScaleFor(spec, scale, requestedKbps)
    }

    private fun planForScaleFor(spec: AvcSupport.EncoderSpec, scale: Double, requestedKbps: Int): AvcSupport.FormatPlan? {
        val size = displaySize()
        lastSourceWidth = size.x
        lastSourceHeight = size.y
        return AvcSupport.planFormat(spec, size.x, size.y, maxWidth, targetFps, requestedKbps, scale)
    }

    private fun registerDisplayListener() {
        val dm = appContext.getSystemService(DisplayManager::class.java) ?: return
        val listener = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                if (displayId == android.view.Display.DEFAULT_DISPLAY) {
                    runOnControl { handleDisplayChange() }
                }
            }
        }
        displayListener = listener
        try {
            dm.registerDisplayListener(listener, Handler(Looper.getMainLooper()))
        } catch (_: Throwable) {
        }
    }

    /** 横竖屏切换/折叠屏尺寸变化：Android 13 及以下重建编码器；Android 14+ 安全结束并提示重新发起。 */
    private fun handleDisplayChange() {
        if (stopped) return
        val size = displaySize()
        if (size.x == lastSourceWidth && size.y == lastSourceHeight) return
        lastSourceWidth = size.x
        lastSourceHeight = size.y
        if (!canRebuildSession) {
            // Android 14+ 单个 MediaProjection 只能创建一次 VirtualDisplay，不能无缝重建；
            // 明确结束本次投屏并提示用户重新发起，避免旋转后调用 createVirtualDisplay 导致崩溃。
            Diag.log("检测到屏幕尺寸变化：" + size.x + "x" + size.y + "，当前系统不允许重建 VirtualDisplay，结束本次投屏")
            failInternal("屏幕方向或尺寸已变化，请重新发起投屏。")
            return
        }
        val abrNow = abr ?: return
        val plan = planForScaleFor(activeSpec ?: return, abrNow.resolutionScale, abrNow.targetKbps) ?: return
        Diag.log("检测到屏幕尺寸变化：" + size.x + "x" + size.y + "，重建编码器")
        restartSession(plan, "屏幕旋转/尺寸变化")
    }

    private fun notifyQuality(message: String) {
        val now = System.currentTimeMillis()
        if (now - lastQualityNoticeAtMs < 15000L) return
        lastQualityNoticeAtMs = now
        try {
            listener.onQuality(message)
        } catch (_: Throwable) {
        }
    }

    private fun failInternal(message: String) {
        if (stopped) {
            cleanupInternal()
            return
        }
        stopped = true
        cleanupInternal()
        try {
            listener.onFailed(message)
        } catch (_: Throwable) {
        }
    }

    private fun cleanupInternal() {
        if (cleanedUp) {
            cleanupLatch.countDown()
            return
        }
        cleanedUp = true
        stopped = true
        for (future in scheduled) {
            try {
                future.cancel(false)
            } catch (_: Throwable) {
            }
        }
        scheduled.clear()
        val session = activeSession
        activeSession = null
        try {
            session?.stop()
        } catch (_: Throwable) {
        }
        val tx = transport
        transport = null
        try {
            tx?.close()
        } catch (_: Throwable) {
        }
        val dm = appContext.getSystemService(DisplayManager::class.java)
        val dl = displayListener
        displayListener = null
        if (dm != null && dl != null) {
            try {
                dm.unregisterDisplayListener(dl)
            } catch (_: Throwable) {
            }
        }
        val cb = projectionCallback
        projectionCallback = null
        val mp = projection
        projection = null
        if (cb != null) {
            try {
                mp?.unregisterCallback(cb)
            } catch (_: Throwable) {
            }
        }
        try {
            mp?.stop()
        } catch (_: Throwable) {
        }
        try {
            control.shutdown()
        } catch (_: Throwable) {
        }
        cleanupLatch.countDown()
    }

    private fun runOnControl(block: () -> Unit) {
        try {
            control.execute(block)
        } catch (_: RejectedExecutionException) {
        }
    }

    @Suppress("DEPRECATION")
    private fun displaySize(): Point {
        val dm = appContext.getSystemService(DisplayManager::class.java)
        val display = dm?.getDisplay(android.view.Display.DEFAULT_DISPLAY)
        val point = Point()
        if (display != null) {
            display.getRealSize(point)
        }
        if (point.x <= 0 || point.y <= 0) {
            val metrics = appContext.resources.displayMetrics
            point.set(metrics.widthPixels, metrics.heightPixels)
        }
        return point
    }

    companion object {
        private const val CONTROL_THREAD_NAME = "FengliCastCtl"

        /**
         * 构造 `sender.stats` 报文（协议 §3.9/§10）。电脑端用 resends/nacksReceived 计算
         * UDP 重传指标；encodeMs 无采样时不写，电脑端显示「不可用」。
         */
        fun statsMessage(castId: String, stats: SenderStats): org.json.JSONObject {
            val msg = org.json.JSONObject()
                .put("t", "sender.stats")
                .put("castId", castId)
                .put("fps", stats.fps)
                .put("kbps", stats.kbps)
                .put("targetKbps", stats.targetKbps)
                .put("scalePercent", stats.scalePercent)
                .put("encoder", stats.encoderName)
                .put("hardware", stats.hardware)
                .put("fragSent", stats.fragSent)
                .put("framesSent", stats.framesSent)
                .put("resends", stats.resends)
                .put("nacksReceived", stats.nacksReceived)
            if (stats.encodeMs >= 0) msg.put("encodeMs", stats.encodeMs)
            return msg
        }
    }

}
