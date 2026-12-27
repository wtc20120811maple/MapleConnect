package tech.fengli.app.session

import tech.fengli.app.net.PairFailReason

/**
 * 网络诊断分类（协议 §5.5）。枚举与文案与 Windows `diagnostics.ts` 保持一致，
 * 判定输入由 Android 侧实际能观测到的信号组成（配对失败原因、TCP/UDP 现象、ABR 阈值）。
 *
 * 纯函数实现，可在 JVM 单元测试中覆盖。
 */
enum class DiagCode(val wire: String, val title: String, val advice: String) {
    PAIRING_INVALID("pairing_invalid", "连接码已失效", "连接码已失效或不匹配，请在电脑上刷新后重新配对。"),
    AUTH_FAILED("auth_failed", "身份/权限校验失败", "请检查设备绑定与授权；必要时在电脑上删除该设备后重新配对。"),
    NETWORK_UNREACHABLE("network_unreachable", "网络不可达", "确认手机与电脑在同一网络、电脑端已启动枫连，并放行专用网络访问。"),
    PORT_BLOCKED("port_blocked", "端口可能被拦截", "请放行 TCP 47651/47653 与 UDP 47655，或检查防火墙与路由器。"),
    VIRTUAL_NIC_ANOMALY("virtual_nic_anomaly", "虚拟网卡/异地组网异常", "检查 Tailscale/ZeroTier/EasyTier/WireGuard 状态与 MTU。"),
    MEDIA_NEGOTIATION_FAILED("media_negotiation_failed", "媒体协商失败", "更新两端版本，检查编码器与端口占用后重试。"),
    DEGRADED("degraded", "网络质量差", "已自动降档以保证流畅，可稍后点击「恢复画质」。"),
    HEALTHY("healthy", "网络正常", "当前链路质量良好。");

    companion object {
        fun fromWire(value: String?): DiagCode? = entries.firstOrNull { it.wire == value?.trim() }
    }
}

object NetDiagnosis {
    /** ABR 异常阈值（与 AbrController 同口径，避免两个标准打架） */
    const val LOSS_THRESHOLD_PERMILLE = 40 // 4%
    const val RTT_THRESHOLD_MS = 90
    const val JITTER_THRESHOLD_MS = 40
    const val BUFFER_THRESHOLD_MS = 60

    data class Inputs(
        val nowMs: Long,
        /** 最近一次配对失败原因（PairFailReason.wire） */
        val pairReason: String? = null,
        /** 签名/身份/权限校验失败、被踢 */
        val authFailed: Boolean = false,
        /** 连接失败且从未收到任何字节（12s 内） */
        val unreachable: Boolean = false,
        /** 控制面在，但投屏后迟迟没有 UDP 数据报 */
        val udpStalled: Boolean = false,
        /** transport proto/version 不匹配、screen.start_result 失败 */
        val mediaNegotiationFailed: Boolean = false,
        /** 有 RTP 但 5s 内没有关键帧 */
        val rtpWithoutKeyframe: Boolean = false,
        val manyReconnects: Boolean = false,
        val virtualNic: Boolean = false,
        val lossPermille: Int? = null,
        val rttMs: Int? = null,
        val jitterMs: Int? = null,
        val bufferMs: Int? = null,
        val fps: Int? = null,
        val targetFps: Int? = null,
        val mediaFlowing: Boolean = false
    )

    private val PAIRING_REASONS = setOf(
        PairFailReason.BAD_CODE.wire,
        PairFailReason.EXPIRED.wire,
        PairFailReason.USED.wire,
        PairFailReason.REVOKED.wire,
        PairFailReason.LOCKED.wire,
        PairFailReason.BINDING_MISMATCH.wire,
        PairFailReason.BAD_STATE.wire
    )

    fun classify(input: Inputs): DiagCode {
        if (input.pairReason != null && input.pairReason in PAIRING_REASONS) return DiagCode.PAIRING_INVALID
        if (input.authFailed) return DiagCode.AUTH_FAILED
        if (input.unreachable) return DiagCode.NETWORK_UNREACHABLE
        if (input.udpStalled) {
            return if (input.virtualNic) DiagCode.VIRTUAL_NIC_ANOMALY else DiagCode.PORT_BLOCKED
        }
        if (input.virtualNic && ((input.lossPermille ?: 0) > 100 || input.rtpWithoutKeyframe)) {
            return DiagCode.VIRTUAL_NIC_ANOMALY
        }
        if (input.mediaNegotiationFailed || input.rtpWithoutKeyframe) return DiagCode.MEDIA_NEGOTIATION_FAILED
        if (degraded(input)) return DiagCode.DEGRADED
        if (input.mediaFlowing || input.manyReconnects) return DiagCode.HEALTHY
        return DiagCode.HEALTHY
    }

    private fun degraded(input: Inputs): Boolean {
        val loss = input.lossPermille ?: 0
        val rtt = input.rttMs ?: 0
        val jitter = input.jitterMs ?: 0
        val buffer = input.bufferMs ?: 0
        val fps = input.fps
        val target = input.targetFps
        val lowFps = fps != null && target != null && target > 0 && fps < (target * 0.7).toInt()
        return loss > LOSS_THRESHOLD_PERMILLE || rtt > RTT_THRESHOLD_MS ||
            jitter > JITTER_THRESHOLD_MS || buffer > BUFFER_THRESHOLD_MS || lowFps
    }

    /** 质量聚合（供诊断包 quality.json 与摘要使用） */
    data class Aggregate(
        val rttAvg: Double?,
        val rttPeak: Double?,
        val lossAvg: Double?,
        val lossPeak: Double?,
        val fpsAvg: Double?,
        val samples: Int,
        val degradedSamples: Int
    )

    fun aggregate(samples: List<QualitySample>): Aggregate {
        if (samples.isEmpty()) return Aggregate(null, null, null, null, null, 0, 0)
        fun avg(values: List<Double>): Double? =
            if (values.isEmpty()) null else values.sum() / values.size
        val rtt = samples.mapNotNull { it.rttMs }
        val loss = samples.mapNotNull { it.lossPermille }
        val fps = samples.mapNotNull { it.fps }
        val degraded = samples.count { (it.lossPermille ?: 0.0) > LOSS_THRESHOLD_PERMILLE || (it.rttMs ?: 0.0) > RTT_THRESHOLD_MS }
        return Aggregate(
            rttAvg = avg(rtt),
            rttPeak = rtt.maxOrNull(),
            lossAvg = avg(loss),
            lossPeak = loss.maxOrNull(),
            fpsAvg = avg(fps),
            samples = samples.size,
            degradedSamples = degraded
        )
    }
}
