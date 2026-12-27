package tech.fengli.app.net

import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.util.Redact

/**
 * 连接码安全增强相关模型（协议设计 §3.1 / §3.9）。
 *
 * 本文件只包含纯数据结构与解析逻辑，不依赖 Android 运行时，便于在 JVM 单元测试中覆盖：
 *  - 能力（Capability）与实现状态登记；
 *  - 配对失败原因到中文文案的映射（旧电脑只给 message 时走兜底）；
 *  - 连接记录（ConnectionAttempt）的序列化，供 [tech.fengli.app.data.AccessStore] 持久化。
 */

/** 能力 ID，与 Windows 端 `accessTypes.ts` 的 `Capability` 严格同名 */
enum class Capability(val wire: String, val label: String) {
    STATUS_VIEW("status.view", "查看状态"),
    SCREEN_CAST("screen.cast", "投屏"),
    REMOTE_INPUT("remote.input", "远程操控"),
    FILE_TRANSFER("file.transfer", "文件传输"),
    CLIPBOARD("clipboard", "剪贴板"),
    CLI("cli", "命令行");

    companion object {
        fun fromWire(value: String?): Capability? =
            entries.firstOrNull { it.wire == value?.trim() }

        /** 解析 hello.ok / perm.update 中的能力数组；未知项忽略 */
        fun parse(array: JSONArray?): Set<Capability> {
            if (array == null) return emptySet()
            val result = LinkedHashSet<Capability>()
            for (i in 0 until array.length()) {
                fromWire(array.optString(i))?.let { result.add(it) }
            }
            return result
        }

        fun parseList(values: Collection<String>?): Set<Capability> {
            if (values == null) return emptySet()
            val result = LinkedHashSet<Capability>()
            values.forEach { fromWire(it)?.let(result::add) }
            return result
        }
    }
}

/** 能力集合的语义化封装（协议 §3.1 / §3.8） */
typealias PermSet = Set<Capability>

object Capabilities {
    /** 当前版本真正实现的能力 */
    val IMPLEMENTED: List<Capability> = listOf(
        Capability.STATUS_VIEW,
        Capability.SCREEN_CAST,
        Capability.REMOTE_INPUT,
        Capability.FILE_TRANSFER
    )

    /** 预留能力：可显示但永不生效 */
    val RESERVED: List<Capability> = listOf(Capability.CLIPBOARD, Capability.CLI)

    fun fromWire(array: JSONArray?): Set<Capability> = Capability.parse(array)

    fun toWire(perms: Collection<Capability>): JSONArray {
        val arr = JSONArray()
        Capability.entries.filter { it in perms }.forEach { arr.put(it.wire) }
        return arr
    }

    /** 与 IMPLEMENTED 求交：预留能力永远不生效（§3.1） */
    fun effective(requested: Collection<Capability>): Set<Capability> =
        requested.filter { it in IMPLEMENTED }.toCollection(LinkedHashSet())

    /** 预设展开：remote.input ⇒ screen.cast，status.view 永远包含（§3.8） */
    fun expand(requested: Collection<Capability>): Set<Capability> {
        val result = effective(requested).toMutableSet()
        result.add(Capability.STATUS_VIEW)
        if (Capability.REMOTE_INPUT in result) result.add(Capability.SCREEN_CAST)
        return result
    }

    /** 面向用户的能力摘要，用于连接后的受限提示 */
    fun describe(perms: Collection<Capability>): String {
        val effective = effective(perms)
        if (effective.containsAll(IMPLEMENTED)) return "完整权限"
        if (effective.isEmpty() || effective == setOf(Capability.STATUS_VIEW)) return "仅查看状态"
        return Capability.entries.filter { it in effective }.joinToString("、") { it.label }
    }

    fun missing(perms: Collection<Capability>): List<Capability> = IMPLEMENTED.filter { it !in perms }
}

/** 连接码/配对结果的 UI 状态（协议 §7.1，六态 + 无） */
enum class CodeState(val wire: String, val label: String) {
    PENDING("pending", "待使用"),
    CLAIMING("claiming", "待确认"),
    USED("used", "已使用"),
    EXPIRED("expired", "已过期"),
    REVOKED("revoked", "已作废"),
    BINDING_MISMATCH("binding_mismatch", "绑定不匹配"),
    FAILED("failed", "连接失败"),
    NONE("none", "无");

    companion object {
        fun fromWire(value: String?): CodeState =
            entries.firstOrNull { it.wire == value?.trim() } ?: FAILED

        /** 由一次连接尝试的结果推导状态；Android 侧是请求方，没有码的生命周期 */
        fun ofAttempt(result: String?, failReason: String?): CodeState = when {
            result == RESULT_SUCCESS -> USED
            failReason == "binding_mismatch" || result == "binding_mismatch" -> BINDING_MISMATCH
            result == "expired" -> EXPIRED
            result == "revoked" -> REVOKED
            result == "used" -> USED
            else -> FAILED
        }
    }
}

const val RESULT_SUCCESS = "success"

/**
 * 配对失败原因（协议 §3.9）。旧电脑只下发 `message` 时使用其文案；
 * 新电脑下发 `reason`/`detail` 时生成包含约束与期望值的中文解释。
 */
enum class PairFailReason(val wire: String, val label: String) {
    BAD_CODE("bad_code", "连接码不正确"),
    LOCKED("locked", "尝试次数过多，已临时锁定"),
    EXPIRED("expired", "连接码已过期"),
    USED("used", "连接码已被使用"),
    REVOKED("revoked", "连接码已作废"),
    BINDING_MISMATCH("binding_mismatch", "设备与连接码的绑定条件不匹配"),
    PERM_DENIED("perm_denied", "本次连接权限不足"),
    DENIED("denied", "电脑拒绝了本次配对"),
    BUSY("busy", "电脑正在处理另一次配对，请稍后重试"),
    RATE_LIMITED("rate_limited", "请求过于频繁，请稍后重试"),
    SIGNATURE("signature", "签名校验失败"),
    IDENTITY("identity", "设备身份校验失败"),
    PROTO("proto", "协议版本不兼容"),
    NETWORK("network", "网络不可达"),
    BAD_STATE("bad_state", "会话状态异常"),
    UNKNOWN("unknown", "配对失败，请重试");

    companion object {
        fun fromWire(value: String?): PairFailReason =
            entries.firstOrNull { it.wire == value?.trim() } ?: UNKNOWN

        /** detail 中的弱约束（名称/平台由设备自报，仅用于防误连） */
        private val WEAK_CONSTRAINTS = setOf("name", "platform")

        private val CONSTRAINT_LABELS = mapOf(
            "fingerprint" to "公钥指纹",
            "subnet" to "来源网段",
            "netType" to "网络类型",
            "platform" to "设备平台",
            "name" to "设备名称"
        )

        /**
         * 生成用户可读文案：优先使用服务端 message；绑定不匹配时补全约束细节（不含敏感值）。
         */
        fun describe(reason: String?, detail: JSONObject?, fallback: String): String {
            val known = fromWire(reason)
            if (known == BINDING_MISMATCH && detail != null) {
                val constraint = detail.optString("constraint").takeIf { it.isNotEmpty() }
                val expected = detail.optString("expected")
                val actual = detail.optString("actual")
                val label = constraint?.let { CONSTRAINT_LABELS[it] } ?: "绑定条件"
                val text = buildString {
                    append("该连接码仅允许满足特定条件的设备使用：")
                    append(label)
                    if (expected.isNotEmpty() || actual.isNotEmpty()) {
                        append("（期望 ").append(expected.ifEmpty { "任意" })
                        append("，实际 ").append(actual.ifEmpty { "未知" }).append("）")
                    }
                    append("，已拒绝。")
                    if (constraint != null && constraint in WEAK_CONSTRAINTS) {
                        append("名称/平台由设备自报，仅用于防误连。")
                    }
                }
                return text
            }
            if (!fallback.isBlank()) return fallback
            return known.label
        }
    }
}

/**
 * hello.ok / pair.result 中电脑下发的会话元数据（协议 §3.9）。
 *
 * Windows 端字段名为 `sessionInfo`；早期实现与设计稿示例曾写作 `session`，这里优先读取
 * `sessionInfo`，缺失时回退到 `session`，两者都没有则按旧电脑处理（权限全权）。
 */
data class SessionMeta(
    val perm: PermSet,
    val permRequested: PermSet,
    val grantId: String?,
    val codeId: String?,
    val expiresAt: Long?,
    val warnReason: String?,
    val warnMessage: String?,
    val hostCaps: Set<String>,
    /** 实际读取到的字段名：sessionInfo / session / none，仅用于日志与回归测试 */
    val source: String
) {
    val limited: Boolean get() = !perm.containsAll(Capabilities.IMPLEMENTED)
}

object SessionInfo {
    const val FIELD = "sessionInfo"
    const val LEGACY_FIELD = "session"

    fun parse(msg: JSONObject): SessionMeta {
        val modern = msg.optJSONObject(FIELD)
        val legacy = if (modern == null) msg.optJSONObject(LEGACY_FIELD) else null
        val obj = modern ?: legacy
        val source = when {
            modern != null -> FIELD
            legacy != null -> LEGACY_FIELD
            else -> "none"
        }
        val permArray = obj?.optJSONArray("perm")
        val perm = if (permArray == null) {
            Capabilities.IMPLEMENTED.toSet()
        } else {
            // §3.1：预留能力（clipboard/cli）即使被下发也永不生效
            Capabilities.effective(Capability.parse(permArray))
        }
        val requested = obj?.optJSONArray("permRequested")?.let { Capability.parse(it) } ?: perm
        val warn = msg.optJSONObject("warn") ?: obj?.optJSONObject("warn")
        val hostCaps = LinkedHashSet<String>()
        msg.optJSONArray("hostCaps")?.let { arr ->
            for (i in 0 until arr.length()) {
                arr.optString(i).takeIf { it.isNotEmpty() }?.let(hostCaps::add)
            }
        }
        return SessionMeta(
            perm = perm,
            permRequested = requested,
            grantId = obj?.optString("grantId")?.takeIf { it.isNotEmpty() },
            codeId = obj?.optString("codeId")?.takeIf { it.isNotEmpty() },
            expiresAt = obj?.opt("expiresAt").let { value ->
                when (value) {
                    is Number -> value.toLong()
                    is String -> value.toLongOrNull()
                    else -> null
                }
            },
            warnReason = warn?.optString("reason")?.takeIf { it.isNotEmpty() },
            warnMessage = warn?.optString("message")?.takeIf { it.isNotEmpty() },
            hostCaps = hostCaps,
            source = source
        )
    }
}

/**
 * 一次连接尝试的记录（协议 §3.7 的 Android 请求方视角）。
 * 不保存连接码本身，也不保存会话密钥；host 仅在本地保存，导出诊断时掩码。
 */
data class ConnectionAttempt(
    val auditId: String,
    val pcName: String?,
    val host: String?,
    val startedAt: Long,
    val finishedAt: Long?,
    /** success 或 PairFailReason.wire */
    val result: String,
    val failReason: String? = null,
    val connectMs: Long? = null,
    val perms: PermSet = emptySet(),
    val permRequested: PermSet = emptySet(),
    val limited: Boolean = false,
    val reconnect: Boolean = false
) {
    val state: CodeState get() = CodeState.ofAttempt(result, failReason)

    fun stateLabel(): String = when {
        result == RESULT_SUCCESS && limited -> "已使用（权限受限）"
        else -> state.label
    }

    fun reasonText(fallback: String = ""): String = when {
        result == RESULT_SUCCESS -> Capabilities.describe(perms)
        else -> PairFailReason.describe(failReason ?: result, null, fallback)
    }

    fun toJson(): JSONObject = JSONObject()
        .put("auditId", auditId)
        .put("pcName", pcName ?: "")
        .put("host", host ?: "")
        .put("startedAt", startedAt)
        .put("finishedAt", finishedAt ?: 0L)
        .put("result", result)
        .put("failReason", failReason ?: "")
        .put("connectMs", connectMs ?: -1L)
        .put("perm", Capabilities.toWire(perms))
        .put("permRequested", Capabilities.toWire(permRequested))
        .put("limited", limited)
        .put("reconnect", reconnect)

    companion object {
        fun fromJson(obj: JSONObject): ConnectionAttempt {
            val finished = obj.optLong("finishedAt", 0L)
            val connectMs = obj.optLong("connectMs", -1L)
            return ConnectionAttempt(
                auditId = obj.optString("auditId"),
                pcName = obj.optString("pcName").takeIf { it.isNotEmpty() },
                host = obj.optString("host").takeIf { it.isNotEmpty() },
                startedAt = obj.optLong("startedAt", 0L),
                finishedAt = finished.takeIf { it > 0 },
                result = obj.optString("result", RESULT_SUCCESS).ifEmpty { RESULT_SUCCESS },
                failReason = obj.optString("failReason").takeIf { it.isNotEmpty() },
                connectMs = connectMs.takeIf { it >= 0 },
                perms = Capability.parse(obj.optJSONArray("perm")),
                permRequested = Capability.parse(obj.optJSONArray("permRequested")),
                limited = obj.optBoolean("limited", false),
                reconnect = obj.optBoolean("reconnect", false)
            )
        }

        /** 导出版本：主机地址与设备名按 §6.3 脱敏 */
        fun redacted(attempt: ConnectionAttempt): JSONObject = attempt.toJson()
            .put("pcName", Redact.maskDeviceName(attempt.pcName ?: ""))
            .put("host", Redact.maskIp(attempt.host ?: ""))
    }
}
