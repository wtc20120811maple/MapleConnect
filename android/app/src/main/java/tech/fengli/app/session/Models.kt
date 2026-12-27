package tech.fengli.app.session

import tech.fengli.app.net.Capability
import tech.fengli.app.net.ConnectionAttempt
import tech.fengli.app.net.DiscoveredPc

enum class ConnPhase { IDLE, CONNECTING, NEED_CODE, CONNECTED }

data class ConnectionUi(
    val phase: ConnPhase = ConnPhase.IDLE,
    val pcName: String? = null,
    val pcIp: String? = null,
    val trusted: Boolean = false,
    val rttMs: Int? = null,
    val discovered: List<DiscoveredPc> = emptyList(),
    val error: String? = null,
    val lastHost: String? = null,
    val lastPcName: String? = null,
    /** 电脑本次授予本机的权限（缺失 session.perm 的旧电脑按全权处理） */
    val permissions: Set<Capability> = emptySet(),
    /** 权限受限：顶部横幅提示「本次连接仅允许投屏」等 */
    val permLimited: Boolean = false,
    val permWarn: String? = null,
    val connectMs: Long? = null
)

enum class CastDirection(val wire: String) {
    PHONE_TO_PC("phone_to_pc"),
    PC_TO_PHONE("pc_to_phone");

    companion object {
        fun fromWire(wire: String?): CastDirection? =
            entries.firstOrNull { it.wire == wire }
    }
}

enum class UnavailableReason(val label: String, val tooltip: String) {
    NOT_MEASURED("不可用", "尚未采集到样本"),
    NOT_SUPPORTED("不可用", "当前链路不支持该指标"),
    STALE("不可用", "超过 3 秒未更新")
}

/**
 * 质量指标：`null` 与 0 严格区分（协议 §5.1/§5.2）。
 * UI 只消费本类型，从类型层面杜绝 `?: 0` 把「不可用」渲染成 0。
 */
sealed class Metric {
    data class Value(val v: Double, val src: String, val at: Long) : Metric()
    data class Unavailable(val reason: UnavailableReason) : Metric()

    val valueOrNull: Double? get() = (this as? Value)?.v

    fun isAvailable(): Boolean = this is Value

    companion object {
        fun of(v: Double, src: String, at: Long = System.currentTimeMillis()): Metric = Value(v, src, at)
        fun of(v: Int, src: String, at: Long = System.currentTimeMillis()): Metric = Value(v.toDouble(), src, at)
        fun of(v: Long, src: String, at: Long = System.currentTimeMillis()): Metric = Value(v.toDouble(), src, at)

        fun notMeasured(): Metric = Unavailable(UnavailableReason.NOT_MEASURED)
        fun notSupported(): Metric = Unavailable(UnavailableReason.NOT_SUPPORTED)
        fun stale(): Metric = Unavailable(UnavailableReason.STALE)

        /** 超过 3 秒未更新的样本自动降级为 stale */
        fun fresh(metric: Metric, now: Long = System.currentTimeMillis(), maxAgeMs: Long = 3000L): Metric =
            when (metric) {
                is Value -> if (now - metric.at > maxAgeMs) stale() else metric
                is Unavailable -> metric
            }
    }
}

/** 质量面板的历史采样点（内存环形缓冲，约 2 分钟 @1s） */
data class QualitySample(
    val t: Long,
    val rttMs: Double?,
    val lossPermille: Double?,
    val kbps: Double?,
    val fps: Double?
)

/** 连接质量面板的数据模型（协议 §5.2 的 Android 发送端视角） */
data class QualityUi(
    val controlRttMs: Metric = Metric.notMeasured(),
    val mediaRttMs: Metric = Metric.notMeasured(),
    val jitterMs: Metric = Metric.notMeasured(),
    val lossPermille: Metric = Metric.notMeasured(),
    val sentKbps: Metric = Metric.notMeasured(),
    val targetKbps: Metric = Metric.notMeasured(),
    val recvKbps: Metric = Metric.notMeasured(),
    /** 链路可用带宽：Android 发送端不测量 → 永远不可用 */
    val capacityKbps: Metric = Metric.notSupported(),
    val encodedFps: Metric = Metric.notMeasured(),
    val decodedFps: Metric = Metric.notMeasured(),
    val encodeMs: Metric = Metric.notMeasured(),
    val decodeMs: Metric = Metric.notSupported(),
    val renderMs: Metric = Metric.notSupported(),
    val nacks: Metric = Metric.notMeasured(),
    val resends: Metric = Metric.notMeasured(),
    val fragSent: Metric = Metric.notMeasured(),
    val fragRecv: Metric = Metric.notMeasured(),
    val connectMs: Metric = Metric.notMeasured(),
    val reconnects: Metric = Metric.notMeasured(),
    val resolution: String? = null,
    val disconnectReason: String? = null,
    val phoneNetType: String = "unknown",
    val pcNetType: String? = null,
    val subnet: String? = null,
    val health: String = "unknown",
    val diagCode: String? = null,
    val diagAdvice: String? = null,
    val history: List<QualitySample> = emptyList()
) {
    companion object {
        const val MAX_HISTORY = 120
    }
}

data class CastUi(
    val active: Boolean = false,
    val dir: CastDirection? = null,
    val castId: String? = null,
    val phase: String = "",
    val blackout: String? = null,
    val width: Int = 0,
    val height: Int = 0,
    val fps: Int = 0,
    val kbps: Int = 0,
    val rttMs: Int = 0,
    val needProjection: Boolean = false,
    val encoderName: String = "",
    val hardwareEncoder: Boolean = true,
    val targetKbps: Int = 0,
    val peakKbps: Int = 0,
    val scalePercent: Int = 100,
    val lossPermille: Int = 0,
    val jitterMs: Int = 0,
    val bufferDelayMs: Int = 0,
    val quality: QualityUi = QualityUi()
) {
    /** 已被 ABR 降档（分辨率或码率低于峰值），且非手动模式时展示恢复入口 */
    val abrDegraded: Boolean
        get() = active && (scalePercent < 100 || (peakKbps > 0 && targetKbps in 1 until peakKbps))
}

enum class TransferStatus { WAITING, ACTIVE, DONE, FAILED, CANCELED }
enum class TransferDirection { IN, OUT }

data class TransferUi(
    val taskId: String,
    val direction: TransferDirection,
    val title: String,
    val fileCount: Int,
    val totalSize: Long,
    val transferred: Long = 0,
    val speed: Long = 0,
    val status: TransferStatus = TransferStatus.WAITING,
    val message: String? = null,
    val createdAt: Long = System.currentTimeMillis()
)

data class OfferFile(
    val idx: Int,
    val name: String,
    val size: Long,
    val mime: String?,
    val relPath: String?
)

data class IncomingOfferUi(
    val taskId: String,
    val deviceName: String,
    val files: List<OfferFile>,
    val totalSize: Long,
    val dangerous: List<String>
)

/** 结构化断开原因（协议 §5.1 的 Android 映射） */
enum class DisconnectReason(val wire: String, val label: String) {
    USER("user", "用户主动断开"),
    PEER("peer", "电脑端断开"),
    KICK("kick", "被电脑端移出会话"),
    CODE_REVOKED("code_revoked", "连接码已作废"),
    PERM_REVOKED("perm_revoked", "授权已撤销"),
    SECURITY_VIOLATION("security_violation", "安全校验失败"),
    TIMEOUT("timeout", "连接超时"),
    NETWORK("network", "网络中断"),
    UNKNOWN("unknown", "连接已断开");

    companion object {
        fun fromMessage(message: String?): DisconnectReason {
            val text = message ?: return UNKNOWN
            return when {
                text.isEmpty() -> UNKNOWN
                text.contains("移出") -> KICK
                text.contains("授权") || text.contains("权限") -> PERM_REVOKED
                text.contains("连接码") || text.contains("配对码") -> CODE_REVOKED
                text.contains("身份") || text.contains("签名") || text.contains("安全") -> SECURITY_VIOLATION
                text.contains("超时") -> TIMEOUT
                text.contains("网络") || text.contains("连接失败") || text.contains("不可达") -> NETWORK
                (text.startsWith("电脑") || text.contains("对方")) && text.contains("断开") -> PEER
                text.contains("已断开连接") || text.contains("已停止") || text.contains("已取消") -> USER
                else -> PEER
            }
        }

        /** `session.kick.code`（§3.9 扩展：perm_revoked / code_revoked / security_violation）优先 */
        fun fromKick(code: String?, message: String?): DisconnectReason = when (code?.trim()) {
            "perm_revoked" -> PERM_REVOKED
            "code_revoked" -> CODE_REVOKED
            "security_violation" -> SECURITY_VIOLATION
            else -> fromMessage(message)
        }
    }
}

/**
 * `session.kick` 的提示文案（协议 §3.9）。
 *
 * 新电脑在 `code` 中给出结构化断开原因，这里映射为能指导用户下一步操作的中文提示；
 * 旧电脑只下发 `reason` 时原样保留，保持既有文案；两者都没有时用通用兜底文案。
 */
object KickNotice {
    const val DEFAULT = "电脑已断开连接"

    fun reason(code: String?, reason: String?): String {
        val fallback = reason?.takeIf { it.isNotBlank() } ?: DEFAULT
        return when (code?.trim()) {
            "perm_revoked" ->
                "电脑已撤销本机的临时授权，本次连接已断开。如需继续使用，请让电脑重新生成受限连接码后再配对。"
            "code_revoked" ->
                "本次连接使用的连接码已被电脑作废，请向电脑重新申请连接码后配对。"
            "security_violation" ->
                "电脑判定本次连接没有通过安全校验（设备身份或消息签名异常），已断开。请确认两端均为最新版本、设备绑定未被篡改后重试。"
            else -> fallback
        }
    }

    fun disconnectReason(code: String?, reason: String?): DisconnectReason =
        DisconnectReason.fromKick(code, reason)
}

/** 连接记录（最近 20 条展示用） */
typealias AccessAttempt = ConnectionAttempt
