package tech.fengli.app.cast

import tech.fengli.app.Diag
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 手机端 UDP 发送/反馈接收器。
 *  - 一帧切成若干 RTP 分片，顺序发送，同时写入环形重传缓存；
 *  - 接收 Windows 发回的 REPORT / NACK / KEYFRAME_REQ / ECHO；
 *  - NACK 命中缓存则立即重传原包；探针回显用于 RTT 估计。
 * 接收线程和编码线程共享同一个 DatagramSocket，发送用 sendLock 串行化。
 */
class UdpCastTransport(
    private val host: String,
    private val port: Int,
    private val token: Long,
    private val ssrc: Int,
    private val onKeyframeRequested: () -> Unit,
    private val onTransportError: (String) -> Unit
) {
    data class NetSnapshot(
        val reportSeq: Int,
        val report: RtpProtocol.Feedback.Report?,
        val rttMs: Int,
        val reportsReceived: Int,
        val nacksReceived: Int,
        val resends: Int,
        val bytesSent: Long,
        val packetsSent: Long,
        val fragSent: Long = 0L,
        val framesSent: Long = 0L
    )

    private val sendLock = Any()
    private val ringLock = Any()
    private val ring = LinkedHashMap<Int, ByteArray>(2048)
    private val seqCounter = AtomicInteger(java.util.Random().nextInt(0x10000))
    private val probeCounter = AtomicInteger(1)
    private val bytesSent = AtomicLong(0)
    private val packetsSent = AtomicLong(0)
    private val resendCount = AtomicLong(0)
    private val nackReceivedCount = AtomicLong(0)
    private val reportReceivedCount = AtomicLong(0)
    private val fragSentCount = AtomicLong(0)
    private val framesSentCount = AtomicLong(0)

    @Volatile private var socket: DatagramSocket? = null
    @Volatile private var target: InetAddress? = null
    @Volatile private var receiveThread: Thread? = null
    @Volatile private var running = false
    @Volatile private var lastErrorNotifyAt = 0L

    @Volatile private var latestReport: RtpProtocol.Feedback.Report? = null
    @Volatile private var latestReportSeq = 0
    @Volatile private var rttMs = 0

    /** 绑定本地临时端口并启动反馈接收线程；失败抛出 IO 异常。 */
    fun start() {
        if (running) return
        val address = InetAddress.getByName(host)
        val s = DatagramSocket(0)
        runCatching { s.sendBufferSize = 1 shl 20 }
        runCatching { s.receiveBufferSize = 1 shl 20 }
        runCatching { s.soTimeout = 500 }
        target = address
        socket = s
        running = true
        receiveThread = Thread({ receiveLoop(s) }, "FengliRtpRecv").apply {
            isDaemon = true
            start()
        }
        Diag.log("UDP 发送就绪 目标=" + host + ":" + port + " 缓存=" + RING_MAX_PACKETS + "包")
    }

    fun snapshot(): NetSnapshot = NetSnapshot(
        reportSeq = latestReportSeq,
        report = latestReport,
        rttMs = rttMs,
        reportsReceived = reportReceivedCount.get().toInt(),
        nacksReceived = nackReceivedCount.get().toInt(),
        resends = resendCount.get().toInt(),
        bytesSent = bytesSent.get(),
        packetsSent = packetsSent.get(),
        fragSent = fragSentCount.get(),
        framesSent = framesSentCount.get()
    )

    /** 发送一帧 H.264 Annex-B 访问单元；返回本次发送的分片数。 */
    fun sendFrame(frameId: Int, ptsUs: Long, keyframe: Boolean, data: ByteArray): Int {
        val s = socket ?: return 0
        val total = data.size
        if (total <= 0 || !running) return 0
        val fragCount = (total + RtpProtocol.MAX_FRAGMENT_PAYLOAD - 1) / RtpProtocol.MAX_FRAGMENT_PAYLOAD
        if (fragCount <= 0 || fragCount > 0xffff) return 0
        val seqBase = seqCounter.getAndAdd(fragCount) and 0xffff
        val rtpTimestamp = ((ptsUs * 90L) / 1000L).toInt()
        var sent = 0
        for (i in 0 until fragCount) {
            val offset = i * RtpProtocol.MAX_FRAGMENT_PAYLOAD
            val length = minOf(RtpProtocol.MAX_FRAGMENT_PAYLOAD, total - offset)
            var flags = 0
            if (keyframe) flags = flags or RtpProtocol.FLAG_KEYFRAME
            if (i == fragCount - 1) flags = flags or RtpProtocol.FLAG_LAST_FRAG
            val seq = (seqBase + i) and 0xffff
            val bytes = RtpProtocol.buildRtpPacket(
                seq = seq,
                timestamp = rtpTimestamp,
                ssrc = ssrc,
                token = token,
                frameId = frameId,
                fragIndex = i,
                fragCount = fragCount,
                flags = flags,
                payload = data,
                offset = offset,
                length = length
            )
            remember(seq, bytes)
            if (sendRaw(s, bytes)) sent += 1
        }
        if (sent > 0) {
            fragSentCount.addAndGet(sent.toLong())
            framesSentCount.incrementAndGet()
        }
        return sent
    }

    /** 发送一个 FLPB 探针，接收端会立刻回 ECHO，用于测量 UDP 往返时延。 */
    fun sendProbe() {
        val s = socket ?: return
        if (!running) return
        val bytes = RtpProtocol.buildProbe(token, probeCounter.getAndIncrement(), System.nanoTime() / 1000L)
        sendRaw(s, bytes)
    }

    fun close() {
        running = false
        val s = socket
        socket = null
        try {
            s?.close()
        } catch (_: Throwable) {
        }
        receiveThread?.interrupt()
        receiveThread = null
        synchronized(ringLock) { ring.clear() }
    }

    private fun remember(seq: Int, bytes: ByteArray) {
        synchronized(ringLock) {
            ring[seq] = bytes
            if (ring.size > RING_MAX_PACKETS) {
                val it = ring.entries.iterator()
                while (ring.size > RING_MAX_PACKETS && it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
        }
    }

    private fun sendRaw(s: DatagramSocket, bytes: ByteArray): Boolean {
        val addr = target ?: return false
        return try {
            val packet = DatagramPacket(bytes, bytes.size, addr, port)
            synchronized(sendLock) { s.send(packet) }
            bytesSent.addAndGet(bytes.size.toLong())
            packetsSent.incrementAndGet()
            true
        } catch (e: IOException) {
            if (running) notifyError("UDP 发送失败：" + e.javaClass.simpleName + " " + (e.message ?: ""))
            false
        }
    }

    private fun resend(sequences: IntArray) {
        val s = socket ?: return
        if (!running) return
        for (seq in sequences) {
            val bytes = synchronized(ringLock) { ring[seq] } ?: continue
            if (sendRaw(s, bytes)) resendCount.incrementAndGet()
        }
    }

    private fun receiveLoop(s: DatagramSocket) {
        val buffer = ByteArray(2048)
        while (running) {
            val packet = DatagramPacket(buffer, buffer.size)
            try {
                s.receive(packet)
            } catch (_: SocketTimeoutException) {
                continue
            } catch (e: SocketException) {
                if (running) notifyError("UDP 接收异常：" + (e.message ?: "socket closed"))
                break
            } catch (e: IOException) {
                if (running) notifyError("UDP 接收异常：" + (e.message ?: e.javaClass.simpleName))
                continue
            }
            if (packet.length <= 0) continue
            val data = buffer.copyOf(packet.length)
            when (val feedback = RtpProtocol.parseFeedback(data, packet.length, token)) {
                is RtpProtocol.Feedback.Report -> {
                    latestReport = feedback
                    latestReportSeq += 1
                    reportReceivedCount.incrementAndGet()
                }
                is RtpProtocol.Feedback.Nack -> {
                    nackReceivedCount.incrementAndGet()
                    resend(feedback.sequences)
                }
                is RtpProtocol.Feedback.Echo -> {
                    val sampleUs = System.nanoTime() / 1000L - feedback.senderTimeUs
                    if (sampleUs in 0..5_000_000L) {
                        val sample = (sampleUs / 1000L).toInt()
                        val old = rttMs
                        rttMs = if (old <= 0) sample else ((old * 3 + sample) / 4)
                    }
                }
                RtpProtocol.Feedback.Keyframe -> {
                    try {
                        onKeyframeRequested()
                    } catch (_: Throwable) {
                    }
                }
                null -> {
                }
            }
        }
    }

    private fun notifyError(message: String) {
        val now = System.currentTimeMillis()
        if (now - lastErrorNotifyAt < 1500) return
        lastErrorNotifyAt = now
        try {
            onTransportError(message)
        } catch (_: Throwable) {
        }
    }

    companion object {
        private const val RING_MAX_PACKETS = 2048
    }
}
