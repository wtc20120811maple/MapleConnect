package tech.fengli.app.cast

import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjection
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpParameters
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import tech.fengli.app.Diag
import tech.fengli.app.net.TurnConfig
import tech.fengli.app.net.TurnConfigValidator
import java.util.concurrent.atomic.AtomicLong

/**
 * 单次投屏会话的 WebRTC 端点。
 * 发送端（手机投电脑）使用 MediaProjection 采集屏幕；接收端（电脑投手机）渲染远端视频。
 */
class WebRtcEngine(
    private val context: Context,
    val castId: String,
    private val sender: Boolean,
    private val targetFps: Int,
    private val maxWidth: Int,
    private val preferredCodec: String,
    private val bitrateMode: String,
    private val bitrateKbps: Int,
    /** 用户自备 TURN；null = 未配置，跳过中继分支 */
    private val turnConfig: TurnConfig?,
    private val signal: (JSONObject) -> Unit,
    private val listener: Listener
) {
    interface Listener {
        fun onConnected()
        fun onFailed(message: String)
        fun onStats(width: Int, height: Int, fps: Int, kbps: Int, rttMs: Int)
        fun onQuality(message: String)
    }

    companion object {
        @Volatile private var initialized = false
        @Volatile var hardwareEncoderAvailable: Boolean? = null

        /** 自适应码率的下限（kbps） */
        private const val MIN_TARGET_KBPS = 1200
        /** 网络不良时优先放大该缩放系数来降低编码分辨率（1.0 = 不缩放） */
        private const val MAX_RESOLUTION_SCALE = 2.0
        private const val RESOLUTION_STEP = 1.25
        /** 关键帧间隔：1 秒一个 IDR，缩短弱网/画面突变后的恢复延迟 */
        private const val KEY_FRAME_INTERVAL_MS = 1000L
        /** SDP 中给编码器的码率下限（kbps），避免 BWE 从几百 kbps 起步 */
        private const val SDP_MIN_BITRATE_KBPS = 1000

        /** 首次投屏时才加载 native 库；失败可重试且不会影响应用启动 */
        @Synchronized
        fun initialize(context: Context) {
            if (initialized) return
            Diag.log("WebRTC initialize 开始")
            PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                    .setEnableInternalTracer(false)
                    .createInitializationOptions()
            )
            val probe = CodecProbe.probe()
            hardwareEncoderAvailable = probe.anyHardware
            Diag.log("硬件编码器: AVC=${probe.hardwareAvc} HEVC=${probe.hardwareHevc}")
            initialized = true
            Diag.log("WebRTC initialize 完成")
        }
    }

    private val eglBase = EglBase.create()
    /** 编码器回调上报的“采集→编码完成”耗时聚合，单位微秒 */
    private val captureToEncodeSumUs = AtomicLong(0)
    private val captureToEncodeCount = AtomicLong(0)
    /** 采集探针：统计实际采集帧率以及采集时间戳到进入编码管线之间的延迟 */
    private val captureProbe = CaptureProbeSink()
    private var captureWidth = 0
    private var captureHeight = 0
    // 该 SDK 的 Builder 不会自动提供视频编解码器工厂，必须显式配置，
    // 否则生成的 offer 没有任何 rtpmap（m=video 0 ... 0），既无法建流还会触发原生断言
    private val factory: PeerConnectionFactory =
        PeerConnectionFactory.builder()
            .setOptions(PeerConnectionFactory.Options())
            .setVideoEncoderFactory(
                KeyFrameVideoEncoderFactory(
                    // 第三个参数关闭 H.264 High Profile：只协商 Constrained Baseline，
                    // Baseline 不含 B 帧，避免 B 帧引入编码重排延迟。
                    DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, false),
                    KEY_FRAME_INTERVAL_MS
                ) { latencyMs ->
                    captureToEncodeSumUs.addAndGet((latencyMs * 1000).toLong())
                    captureToEncodeCount.incrementAndGet()
                }
            )
            .setVideoDecoderFactory(
                DefaultVideoDecoderFactory(eglBase.eglBaseContext)
            )
            .createPeerConnectionFactory()
    private var pc: PeerConnection? = null
    private var videoSource: VideoSource? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var localTrack: VideoTrack? = null
    @Volatile private var localSender: RtpSender? = null
    private var remoteTrack: VideoTrack? = null
    private var sinkAttached = false
    /** 自动模式下对编码分辨率的手动缩放（1.0~2.0），网络不良时优先压分辨率 */
    @Volatile private var resolutionScale: Double = 1.0
    private var senderParamsLogged = false
    private var localEncoderName = ""
    private val proxySink = ProxyVideoSink()
    private var remoteRenderer: SurfaceViewRenderer? = null
    private val pendingCandidates = mutableListOf<JSONObject>()
    private var remoteDescriptionSet = false
    private var streamingSent = false
    private var statsThread: Thread? = null
    private var lastBytes = -1L
    private var lastAt = 0L
    @Volatile private var disposed = false

    fun start(permissionData: Intent?): String? {
        Diag.log("engine.start sender=$sender cast=$castId")
        createPeerConnection() ?: return "WebRTC 初始化失败".also { Diag.log("createPeerConnection 失败") }
        if (sender) {
            if (permissionData == null) return "缺少屏幕采集授权"
            if (!startCapture(permissionData)) return "屏幕采集启动失败"
            createOffer()
        }
        startStatsLoop()
        return null
    }

    private fun createPeerConnection(): PeerConnection? {
        // [TURN] 只加入用户自行填写并通过校验的 TURN；null 时不添加任何中继服务器，
        // ICE 仅使用主机/反射候选进行直连或打洞，绝不会访问官方/第三方 TURN。
        val iceServers = ArrayList<PeerConnection.IceServer>()
        val turn = turnConfig
        if (turn != null) {
            try {
                iceServers.add(
                    PeerConnection.IceServer.builder(turn.url)
                        .setUsername(turn.username)
                        .setPassword(turn.credential)
                        .createIceServer()
                )
                // 只记录地址，不记录账号/凭证
                Diag.log("WebRTC TURN 中继已启用：${turn.url}")
            } catch (t: Throwable) {
                Diag.warn("TURN 配置不可用，已跳过中继分支：${t.message}")
            }
        } else {
            Diag.log("WebRTC 未配置 TURN：仅直连/打洞")
        }
        val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            // 使用 BALANCED 容忍对端 answer 未携带 BUNDLE 组的情况（部分浏览器实现）
            bundlePolicy = PeerConnection.BundlePolicy.BALANCED
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            if (sender) {
                // 屏幕共享的最小发送码率（kbps）：低运动画面时用填充维持带宽估计，
                // 避免画面一有动作就因 BWE 停在低位而迟迟拉不起来。
                screencastMinBitrate = minOf(
                    bitrateKbps.coerceAtLeast(MIN_TARGET_KBPS),
                    1500
                )
            }
        }
        val connection = try {
            factory.createPeerConnection(rtcConfig, pcObserver)
        } catch (_: Exception) {
            null
        }
        pc = connection
        return connection
    }

    private fun startCapture(permissionData: Intent): Boolean {
        return try {
            val source = factory.createVideoSource(true)
            videoSource = source
            val helper = SurfaceTextureHelper.create("FengliScreen", eglBase.eglBaseContext)
            surfaceHelper = helper
            // ScreenCapturerAndroid 内部以 RESULT_OK + 授权 Intent 创建 MediaProjection，
            // 此处不可预先 getMediaProjection，否则 Android 14+ 会因授权令牌重复使用而失败
            val cap = ScreenCapturerAndroid(permissionData, object : MediaProjection.Callback() {
                override fun onStop() {
                    // 回调运行在采集线程，需切换线程后再关闭引擎，避免 stopCapture 同步自锁
                    if (!disposed) Thread { listener.onFailed("屏幕录制已被系统停止。") }.start()
                }
            })
            capturer = cap
            cap.initialize(helper, context, source.capturerObserver)
            val dm = context.resources.displayMetrics
            var w = dm.widthPixels
            var h = dm.heightPixels
            val longest = maxOf(w, h)
            if (longest > maxWidth) {
                val scale = maxWidth.toFloat() / longest
                w = (w * scale).toInt()
                h = (h * scale).toInt()
            }
            w = maxOf(320, w - w % 2)
            h = maxOf(320, h - h % 2)
            cap.startCapture(w, h, targetFps)
            captureWidth = w
            captureHeight = h
            Diag.log("屏幕采集已启动 ${w}x$h @${targetFps}fps codec=$preferredCodec keyFrame=1s")
            val track = factory.createVideoTrack("fengli-screen", source)
            localTrack = track
            // 保存 addTrack 返回的 sender 实例：WebRTC Android 的 getSenders() 每次
            // 都会新建 Java 包装对象，不能用 track 的对象引用去匹配 sender（否则永远匹配不到，
            // maxBitrate/maxFramerate 等发送参数根本不会生效）。
            localSender = pc?.addTrack(track, listOf("fengli"))
            track.addSink(captureProbe)
            targetBitrateKbps = bitrateKbps
            currentTargetKbps = bitrateKbps.coerceAtLeast(MIN_TARGET_KBPS)
            applySenderParams()
            true
        } catch (e: Throwable) {
            Diag.log("startCapture 异常: ${e.javaClass.simpleName}: ${e.message}")
            false
        }
    }

    /** 重排视频 m= 行的 payload 顺序，优先所选编码；缺失时自然回落 */
    private fun preferCodec(sdp: String, codec: String): String {
        val target = if (codec == "h265") Regex("H265|HEVC", RegexOption.IGNORE_CASE) else Regex("H264", RegexOption.IGNORE_CASE)
        val pts = HashSet<String>()
        val lines = sdp.split("\r\n").toMutableList()
        for (line in lines) {
            val m = Regex("^a=rtpmap:(\\d+) ([^/]+)", RegexOption.IGNORE_CASE).find(line) ?: continue
            if (target.containsMatchIn(m.groupValues[2])) pts.add(m.groupValues[1])
        }
        if (pts.isEmpty()) return sdp
        val idx = lines.indexOfFirst { it.startsWith("m=video ") }
        if (idx < 0) return sdp
        val parts = lines[idx].split(" ")
        if (parts.size < 4) return sdp
        val head = parts.subList(0, 3)
        val payloads = parts.subList(3, parts.size)
        val preferred = payloads.filter { pts.contains(it) }
        val rest = payloads.filterNot { pts.contains(it) }
        lines[idx] = (head + preferred + rest).joinToString(" ")
        return lines.joinToString("\r\n")
    }

    /**
     * 在本地 offer 的视频 m= 段写入带宽提示：
     * - b=AS / b=TIAS：声明媒体级带宽上限；
     * - x-google-start-bitrate：让编码器/带宽估计直接从配置码率起步，避免默认 300kbps 起步、
     *   爬升缓慢造成的“码率低、画面糊”；
     * - x-google-min/max-bitrate：给自动码率一个合理范围。
     */
    private fun applyBandwidthHints(sdp: String, targetKbps: Int): String {
        val lines = sdp.split("\r\n").toMutableList()
        val videoIdx = lines.indexOfFirst { it.startsWith("m=video ") }
        if (videoIdx < 0) return sdp
        val header = lines[videoIdx].split(" ")
        if (header.size < 4) return sdp
        // preferCodec 之后，m= 行第一个 payload 就是将要使用的编码
        val payload = header[3]
        val start = targetKbps.coerceIn(1000, 14000)
        val min = minOf(start, SDP_MIN_BITRATE_KBPS)
        val hints = "x-google-start-bitrate=$start;x-google-max-bitrate=$start;x-google-min-bitrate=$min"

        var sectionEnd = lines.size
        for (i in videoIdx + 1 until lines.size) {
            if (lines[i].startsWith("m=")) {
                sectionEnd = i
                break
            }
        }
        var fmtpIdx = -1
        for (i in videoIdx + 1 until sectionEnd) {
            if (lines[i].startsWith("a=fmtp:$payload ")) {
                fmtpIdx = i
                break
            }
        }
        if (fmtpIdx >= 0) {
            if (!lines[fmtpIdx].contains("x-google-start-bitrate", ignoreCase = true)) {
                lines[fmtpIdx] = lines[fmtpIdx] + ";" + hints
            }
        } else {
            var rtpmapAt = videoIdx + 1
            for (i in videoIdx + 1 until sectionEnd) {
                if (lines[i].startsWith("a=rtpmap:$payload ")) {
                    rtpmapAt = i + 1
                    break
                }
            }
            lines.add(rtpmapAt, "a=fmtp:$payload $hints")
        }

        // 移除该媒体段已有 b= 行，再插到 c= 之后（没有 c= 时放在第一个 a= 之前）
        var i = videoIdx + 1
        while (i < lines.size) {
            if (lines[i].startsWith("m=")) break
            if (lines[i].startsWith("b=AS:") || lines[i].startsWith("b=TIAS:")) {
                lines.removeAt(i)
            } else {
                i++
            }
        }
        var end = lines.size
        for (j in videoIdx + 1 until lines.size) {
            if (lines[j].startsWith("m=")) {
                end = j
                break
            }
        }
        var bwAt = videoIdx + 1
        for (j in videoIdx + 1 until end) {
            if (lines[j].startsWith("c=")) {
                bwAt = j + 1
                break
            }
            if (lines[j].startsWith("a=")) break
        }
        lines.add(bwAt, "b=AS:$start")
        lines.add(bwAt + 1, "b=TIAS:${start * 1000}")
        return lines.joinToString("\r\n")
    }

    /** 应用编码参数：帧率、码率、分辨率缩放（手动固定 / 自动由控制器调节） */
    @Synchronized
    private fun applySenderParams() {
        val sender = localSender ?: return
        try {
            val params = sender.parameters
            if (params.encodings.isEmpty()) return
            val target = currentTargetKbps.coerceAtLeast(MIN_TARGET_KBPS)
            // 网络受限时优先由 WebRTC 降分辨率保帧率，而不是只压码率
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
            params.encodings.forEach { enc ->
                enc.maxFramerate = targetFps
                enc.maxBitrateBps = target * 1000
                enc.minBitrateBps = minOf(target, SDP_MIN_BITRATE_KBPS) * 1000
                enc.scaleResolutionDownBy = resolutionScale
            }
            val ok = sender.setParameters(params)
            if (!ok) {
                Diag.log("设置发送参数被拒绝: target=${target}kbps fps=$targetFps scale=$resolutionScale encoder=$localEncoderName")
            } else if (!senderParamsLogged) {
                senderParamsLogged = true
                Diag.log("发送参数已应用: target=${target}kbps fps=$targetFps scale=$resolutionScale encoder=$localEncoderName")
            }
        } catch (t: Throwable) {
            Diag.log("设置发送参数失败: ${t.message}")
        }
    }

    @Volatile private var currentTargetKbps: Int = 0
    private var targetBitrateKbps: Int = 0
    private var lastAdaptAt = 0L
    private var lastQualityAt = 0L
    private var fpsLowTicks = 0
    private var fpsWarned = false

    private fun adaptBitrate(loss: Double, rttMs: Int, fpsOut: Int) {
        if (!sender) return
        val peak = bitrateKbps.coerceAtLeast(MIN_TARGET_KBPS)
        if (currentTargetKbps <= 0) currentTargetKbps = peak
        if (bitrateMode == "auto") {
            val now = System.currentTimeMillis()
            if (now - lastAdaptAt >= 1500) {
                lastAdaptAt = now
                val bad = loss > 0.05 || rttMs > 100
                if (bad) {
                    if (now - lastQualityAt > 15000) {
                        lastQualityAt = now
                        runCatching {
                            listener.onQuality("局域网延迟/丢包偏高，已优先降低画面分辨率以保证流畅")
                        }
                    }
                    // 网络不良：先把编码分辨率一档一档降下来；分辨率已经降到底，
                    // 仍然丢包/高延迟时才降低码率上限。
                    if (resolutionScale < MAX_RESOLUTION_SCALE - 0.001) {
                        resolutionScale = minOf(MAX_RESOLUTION_SCALE, resolutionScale * RESOLUTION_STEP)
                    } else {
                        currentTargetKbps = maxOf(MIN_TARGET_KBPS, (currentTargetKbps * 0.85).toInt())
                    }
                } else {
                    // 网络恢复：先恢复分辨率，再把码率上限逐步抬回配置峰值，
                    // 避免一次抖动后码率被长期锁死在低位。
                    if (resolutionScale > 1.0001) {
                        resolutionScale = maxOf(1.0, resolutionScale / RESOLUTION_STEP)
                    }
                    currentTargetKbps = minOf(
                        peak,
                        currentTargetKbps + maxOf(200, ((peak - currentTargetKbps) * 0.30).toInt())
                    )
                }
                applySenderParams()
            }
        }
        if (fpsOut > 0 && fpsOut < targetFps * 0.7) {
            fpsLowTicks++
            if (fpsLowTicks >= 3 && !fpsWarned) {
                fpsWarned = true
                runCatching { listener.onQuality("当前画面帧率受限，请检查设备性能或降低分辨率/帧率") }
            }
        } else {
            fpsLowTicks = 0
        }
    }

    private fun createOffer() {
        val connection = pc ?: return
        connection.createOffer(object : SdpAdapter() {
            override fun onCreateSuccess(sdp: SessionDescription?) {
                sdp ?: return
                val body = sdp.description ?: ""
                // 1) 把所选编码排到最前；2) 为选中的视频编码写入带宽/起步码率提示
                val munged = applyBandwidthHints(preferCodec(body, preferredCodec), bitrateKbps)
                val desc = if (munged != body) SessionDescription(SessionDescription.Type.OFFER, munged) else sdp
                Diag.log("发送 offer: bundle=${munged.contains("a=group:BUNDLE")} codec=$preferredCodec 起步码率=${bitrateKbps}kbps len=${munged.length}")
                Diag.log("LOCAL_OFFER_SDP<<\n$munged\n>>")
                connection.setLocalDescription(SdpAdapter(), desc)
                signal(JSONObject().put("t", "rtc.offer").put("castId", castId).put("sdp", desc.description))
            }

            override fun onCreateFailure(reason: String?) {
                Diag.log("创建投屏邀请失败: $reason")
                runCatching { listener.onFailed("创建投屏邀请失败：${reason ?: ""}") }
            }
        }, MediaConstraints())
    }

    fun setRemoteOffer(sdp: String) {
        val connection = pc ?: return
        Diag.log("收到 offer: bundle=${sdp.contains("a=group:BUNDLE")} len=${sdp.length}")
        Diag.log("OFFER_SDP<<\n$sdp\n>>")
        connection.setRemoteDescription(object : SdpAdapter() {
            override fun onSetSuccess() {
                try {
                    remoteDescriptionSet = true
                    Diag.log("已设置远端 offer")
                    flushCandidates()
                    connection.createAnswer(object : SdpAdapter() {
                        override fun onCreateSuccess(answer: SessionDescription?) {
                            answer ?: return
                            connection.setLocalDescription(SdpAdapter(), answer)
                            signal(JSONObject().put("t", "rtc.answer").put("castId", castId).put("sdp", answer.description))
                            Diag.log("已发送 rtc.answer")
                        }

                        override fun onCreateFailure(reason: String?) {
                            Diag.log("创建应答失败: $reason")
                            runCatching { listener.onFailed("创建应答失败：${reason ?: ""}") }
                        }
                    }, MediaConstraints())
                } catch (t: Throwable) {
                    Diag.log("处理 offer 异常: ${t.message}")
                    runCatching { listener.onFailed("处理投屏邀请失败：${t.message ?: "未知错误"}") }
                }
            }

            override fun onSetFailure(reason: String?) {
                Diag.log("设置远端 offer 失败: $reason")
                runCatching { listener.onFailed("处理投屏邀请失败：${reason ?: ""}") }
            }
        }, SessionDescription(SessionDescription.Type.OFFER, sdp))
    }

    fun setRemoteAnswer(sdp: String) {
        val connection = pc ?: return
        Diag.log("收到 answer: bundle=${sdp.contains("a=group:BUNDLE")} len=${sdp.length}")
        Diag.log("ANSWER_SDP<<\n$sdp\n>>")
        connection.setRemoteDescription(object : SdpAdapter() {
            override fun onSetSuccess() {
                remoteDescriptionSet = true
                Diag.log("已设置远端 answer")
                flushCandidates()
                // answer 协商完成后 sender 的 encodings 才稳定，这里再应用一次
                // 码率/帧率/分辨率缩放参数，确保手动/自动设置真正生效。
                if (sender) applySenderParams()
            }

            override fun onSetFailure(reason: String?) {
                Diag.log("设置远端 answer 失败: $reason")
                runCatching { listener.onFailed("处理投屏应答失败：${reason ?: ""}") }
            }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    fun addRemoteCandidate(candidate: JSONObject) {
        val obj = JSONObject().put("candidate", candidate.optString("candidate"))
            .put("sdpMid", candidate.optString("sdpMid"))
            .put("sdpMLineIndex", candidate.optInt("sdpMLineIndex", 0))
        synchronized(pendingCandidates) {
            if (!remoteDescriptionSet) {
                pendingCandidates.add(obj)
                return
            }
        }
        applyCandidate(obj)
    }

    private fun flushCandidates() {
        val list: List<JSONObject>
        synchronized(pendingCandidates) {
            list = pendingCandidates.toList()
            pendingCandidates.clear()
        }
        list.forEach { applyCandidate(it) }
    }

    private fun applyCandidate(obj: JSONObject) {
        val sdpLine = obj.optString("candidate")
        if (sdpLine.isEmpty()) return
        try {
            pc?.addIceCandidate(
                IceCandidate(
                    obj.optString("sdpMid").takeIf { it.isNotEmpty() },
                    obj.optInt("sdpMLineIndex", 0),
                    sdpLine
                )
            )
        } catch (_: Exception) {
        }
    }

    /** 供界面初始化 SurfaceViewRenderer 使用 */
    val eglContext: EglBase.Context get() = eglBase.eglBaseContext

    /** 接收端渲染器由界面初始化并绑定；解绑不会释放渲染器 */
    @Synchronized
    fun bindRenderer(renderer: SurfaceViewRenderer) {
        if (disposed) return
        if (renderer == remoteRenderer) return
        unbindRenderer()
        remoteRenderer = renderer
        proxySink.setTarget(renderer)
        if (!sinkAttached) {
            remoteTrack?.addSink(proxySink)
            sinkAttached = remoteTrack != null
        }
        Diag.log("渲染器已绑定 track=${remoteTrack != null}")
    }

    @Synchronized
    fun unbindRenderer() {
        if (remoteRenderer == null) return
        proxySink.setTarget(null)
        if (sinkAttached) {
            remoteTrack?.removeSink(proxySink)
            sinkAttached = false
        }
        remoteRenderer = null
    }

    @Synchronized
    private fun attachRemoteTrack(track: VideoTrack) {
        if (disposed) return
        Diag.log("收到远端视频轨")
        remoteTrack = track
        if (!sinkAttached) {
            track.addSink(proxySink)
            sinkAttached = true
        }
    }

    private fun startStatsLoop() {
        statsThread?.interrupt()
        statsThread = Thread {
            try {
                while (!disposed) {
                    Thread.sleep(1000)
                    // 远端描述就绪前不采集统计，避免在未完成的会话上触发原生断言
                    if (!remoteDescriptionSet) continue
                    val connection = pc ?: break
                    connection.getStats { report -> handleStats(report) }
                }
            } catch (_: InterruptedException) {
            }
        }.also { it.isDaemon = true; it.start() }
    }

    private fun handleStats(report: RTCStatsReport?) {
        try {
            handleStatsInner(report)
        } catch (t: Throwable) {
            Diag.log("stats 处理异常: ${t.message}")
        }
    }

    private fun handleStatsInner(report: RTCStatsReport?) {
        report ?: return
        if (disposed) return
        var width = 0
        var height = 0
        var fps = 0
        var outFps = 0
        var rtt = 0
        var loss = 0.0
        var bytesNow = -1L
        var encodeMs = -1.0
        var decodeMs = -1.0
        var jitterMs = -1.0
        var encoderImpl = ""
        var qualityLimited = ""
        var captureFpsFromStats = 0
        for (stat in report.statsMap.values) {
            val m = stat.members
            val kind = (m["kind"] ?: m["mediaType"])?.toString()
            when (stat.type) {
                "outbound-rtp" -> if (kind == "video") {
                    width = m["frameWidth"]?.toString()?.toDoubleOrNull()?.toInt() ?: width
                    height = m["frameHeight"]?.toString()?.toDoubleOrNull()?.toInt() ?: height
                    fps = m["framesPerSecond"]?.toString()?.toDoubleOrNull()?.toInt() ?: fps
                    outFps = fps
                    bytesNow = m["bytesSent"]?.toString()?.toDoubleOrNull()?.toLong() ?: bytesNow
                    // 编码耗时：totalEncodeTime(秒) / framesEncoded，单位毫秒
                    val totalEncode = m["totalEncodeTime"]?.toString()?.toDoubleOrNull() ?: 0.0
                    val framesEncoded = m["framesEncoded"]?.toString()?.toDoubleOrNull() ?: 0.0
                    if (totalEncode > 0 && framesEncoded > 0) {
                        encodeMs = totalEncode * 1000.0 / framesEncoded
                    }
                    val impl = m["encoderImplementation"]?.toString()
                    if (!impl.isNullOrEmpty()) {
                        encoderImpl = impl
                        localEncoderName = impl
                    }
                    val limitation = m["qualityLimitationReason"]?.toString()
                    if (!limitation.isNullOrEmpty()) qualityLimited = limitation
                }
                "media-source" -> {
                    val v = m["framesPerSecond"]?.toString()?.toDoubleOrNull() ?: 0.0
                    if (v > 0) captureFpsFromStats = v.toInt()
                }
                "inbound-rtp" -> if (kind == "video") {
                    width = m["frameWidth"]?.toString()?.toDoubleOrNull()?.toInt() ?: width
                    height = m["frameHeight"]?.toString()?.toDoubleOrNull()?.toInt() ?: height
                    fps = m["framesPerSecond"]?.toString()?.toDoubleOrNull()?.toInt() ?: fps
                    bytesNow = m["bytesReceived"]?.toString()?.toDoubleOrNull()?.toLong() ?: bytesNow
                    val totalDecode = m["totalDecodeTime"]?.toString()?.toDoubleOrNull() ?: 0.0
                    val framesDecoded = m["framesDecoded"]?.toString()?.toDoubleOrNull() ?: 0.0
                    if (totalDecode > 0 && framesDecoded > 0) {
                        decodeMs = totalDecode * 1000.0 / framesDecoded
                    }
                    val jbDelay = m["jitterBufferDelay"]?.toString()?.toDoubleOrNull() ?: 0.0
                    val jbEmitted = m["jitterBufferEmittedCount"]?.toString()?.toDoubleOrNull() ?: 0.0
                    if (jbDelay > 0 && jbEmitted > 0) jitterMs = jbDelay * 1000.0 / jbEmitted
                }
                "remote-inbound-rtp" -> if (kind == "video") {
                    loss = m["fractionLost"]?.toString()?.toDoubleOrNull() ?: loss
                    val seconds = m["roundTripTime"]?.toString()?.toDoubleOrNull() ?: 0.0
                    if (seconds > 0) rtt = maxOf(rtt, (seconds * 1000).toInt())
                }
                "candidate-pair" -> if (m["state"]?.toString() == "succeeded") {
                    val seconds = m["currentRoundTripTime"]?.toString()?.toDoubleOrNull() ?: 0.0
                    rtt = maxOf(rtt, (seconds * 1000).toInt())
                }
            }
        }
        captureProbe.snapshot()
        val captureFps = if (captureProbe.fps > 0) captureProbe.fps else captureFpsFromStats
        val captureLatencyMs = captureProbe.delayMs
        val capToEncSamples = captureToEncodeCount.getAndSet(0)
        val capToEncSumUs = captureToEncodeSumUs.getAndSet(0)
        val captureToEncodeMs =
            if (capToEncSamples > 0) capToEncSumUs / 1000.0 / capToEncSamples else -1.0
        var kbps = 0
        val now = System.currentTimeMillis()
        if (bytesNow >= 0) {
            if (lastBytes >= 0 && now - lastAt >= 200) {
                kbps = (((bytesNow - lastBytes) * 8) / (now - lastAt)).toInt().coerceAtLeast(0)
            }
            lastBytes = bytesNow
            lastAt = now
        }
        if (sender) {
            Diag.log(
                "发送统计 采集=${captureWidth}x${captureHeight}@${captureFps}fps " +
                    "编码尺寸=${width}x${height} " +
                    "采集时间=${fmtMs(captureLatencyMs)}ms 编码耗时=${fmtMs(encodeMs)}ms " +
                    "采集到编码=${fmtMs(captureToEncodeMs)}ms RTT=${rtt}ms 码率=${kbps}kbps " +
                    "发送fps=${fps} 目标码率=${currentTargetKbps}kbps 缩放=${"%.2f".format(resolutionScale)} " +
                    "编码器=${encoderImpl.ifEmpty { "未知" }} 受限=${qualityLimited.ifEmpty { "none" }} " +
                    "丢包=${"%.3f".format(loss)}"
            )
        } else {
            Diag.log(
                "接收统计 ${width}x${height}@${fps}fps 解码耗时=${fmtMs(decodeMs)}ms " +
                    "抖动缓冲=${fmtMs(jitterMs)}ms RTT=${rtt}ms 码率=${kbps}kbps " +
                    "丢包=${"%.3f".format(loss)}"
            )
        }
        runCatching { listener.onStats(width, height, fps, kbps, rtt) }
        adaptBitrate(loss, rtt, outFps)
    }

    private fun fmtMs(value: Double): String =
        if (value >= 0) "%.1f".format(value) else "—"

    private val pcObserver = object : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState?) {}

        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
            when (state) {
                PeerConnection.IceConnectionState.CONNECTED,
                PeerConnection.IceConnectionState.COMPLETED -> {
                    if (!disposed && !streamingSent) {
                        streamingSent = true
                        Diag.log("ICE 已连接")
                        if (sender) applySenderParams()
                        runCatching { listener.onConnected() }
                    }
                }
                PeerConnection.IceConnectionState.FAILED -> {
                    // [TURN] 打洞失败：使用固定提示文案（不内置官方中继）
                    Diag.warn("ICE 打洞失败：${TurnConfigValidator.FALLBACK_HINT}")
                    if (!disposed) {
                        runCatching { listener.onFailed(TurnConfigValidator.FALLBACK_HINT) }
                    }
                }
                else -> {}
            }
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) {}

        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}

        override fun onIceCandidate(candidate: IceCandidate?) {
            if (candidate == null || disposed) return
            val obj = JSONObject()
                .put("candidate", candidate.sdp)
                .put("sdpMid", candidate.sdpMid ?: "")
                .put("sdpMLineIndex", candidate.sdpMLineIndex)
            signal(JSONObject().put("t", "rtc.ice").put("castId", castId).put("candidate", obj))
        }

        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}

        override fun onAddStream(stream: MediaStream?) {}

        override fun onRemoveStream(stream: MediaStream?) {}

        override fun onDataChannel(channel: DataChannel?) {}

        override fun onRenegotiationNeeded() {}

        override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {
            val track = receiver?.track()
            if (track is VideoTrack) attachRemoteTrack(track)
        }

        override fun onTrack(transceiver: RtpTransceiver?) {
            val track = transceiver?.receiver?.track()
            if (track is VideoTrack) attachRemoteTrack(track)
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true
        Diag.log("engine.dispose cast=$castId")
        statsThread?.interrupt()
        statsThread = null
        // 先摘除业务侧帧回调，避免停止采集过程中的在途帧继续回调到已释放资源
        try {
            localTrack?.removeSink(captureProbe)
        } catch (_: Exception) {
        }
        unbindRenderer()
        // 停止采集会在 SurfaceTextureHelper 的线程上同步执行 stopListening()，
        // 必须早于 surfaceHelper.dispose()/localTrack.dispose()，避免在途帧回调
        // 访问已销毁的纹理/VideoFrame 资源。
        try {
            capturer?.stopCapture()
        } catch (_: Exception) {
        }
        // 双保险：即使 stopCapture 因状态异常未执行到 stopListening，
        // 也在销毁 SurfaceTextureHelper 前同步解除帧回调，避免在途帧访问已释放资源。
        try {
            surfaceHelper?.stopListening()
        } catch (_: Exception) {
        }
        try {
            capturer?.dispose()
        } catch (_: Exception) {
        }
        capturer = null
        try {
            surfaceHelper?.dispose()
        } catch (_: Exception) {
        }
        surfaceHelper = null
        try {
            localTrack?.dispose()
        } catch (_: Exception) {
        }
        localTrack = null
        try {
            videoSource?.dispose()
        } catch (_: Exception) {
        }
        videoSource = null
        remoteTrack = null
        try {
            pc?.close()
        } catch (_: Exception) {
        }
        pc = null
        localSender = null
        try {
            factory.dispose()
        } catch (_: Exception) {
        }
        try {
            eglBase.release()
        } catch (_: Exception) {
        }
    }

    private open class SdpAdapter : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription?) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(reason: String?) {}
        override fun onSetFailure(reason: String?) {}
    }

    /**
     * 采集探针：作为本地视频轨的额外 sink，统计实际采集帧率，并通过
     * 当前时间与 VideoFrame.timestampNs 的差值估算“采集时间”（采集完成到进入
     * 编码管线前的延迟）。只作为统计使用，不参与渲染/编码。
     */
    private class CaptureProbeSink : VideoSink {
        @Volatile var fps: Int = 0
            private set
        @Volatile var delayMs: Double = -1.0
            private set

        private var framesInWindow = 0L
        private var lastSnapshotNs = System.nanoTime()
        private var delaySumNs = 0L
        private var delaySamples = 0L

        override fun onFrame(frame: VideoFrame?) {
            if (frame == null) return
            // 注意：VideoSink.onFrame 传入的 VideoFrame 归 WebRTC 回调方所有，
            // 只有本类调用过 retain() 才需要配对 release()。这里只读取时间戳做统计，
            // 绝不能手动 release，否则会把上层(采集/编码)的引用计数减到 0，
            // 触发 TextureBufferImpl.release: "release() called on an object with refcount < 1"。
            val now = System.nanoTime()
            val ts = frame.timestampNs
            if (ts > 0) {
                val d = now - ts
                // 过滤时间基准不一致或异常大的样本
                if (d in 0..2_000_000_000L) {
                    delaySumNs += d
                    delaySamples++
                }
            }
            framesInWindow++
        }

        fun snapshot() {
            val now = System.nanoTime()
            val elapsed = now - lastSnapshotNs
            if (elapsed < 500_000_000L) return
            fps = (framesInWindow * 1_000_000_000L / elapsed).toInt()
            framesInWindow = 0
            lastSnapshotNs = now
            if (delaySamples > 0) {
                delayMs = delaySumNs / delaySamples / 1_000_000.0
                delaySumNs = 0
                delaySamples = 0
            }
        }
    }

    private class ProxyVideoSink : VideoSink {
        @Volatile private var target: VideoSink? = null
        private var frames = 0L

        fun setTarget(sink: VideoSink?) {
            target = sink
        }

        override fun onFrame(frame: VideoFrame?) {
            try {
                if (frames++ == 0L) Diag.log("收到远端首帧")
                val sink = target
                if (sink != null) {
                    sink.onFrame(frame)
                }
                // target == null 时直接丢弃：帧的所有权属于 WebRTC 回调方，
                // 这里没有 retain 过就不能 release（原实现会二次释放导致崩溃）。
            } catch (t: Throwable) {
                Diag.log("渲染帧异常: ${t.message}")
            }
        }
    }
}
