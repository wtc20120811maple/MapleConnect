package tech.fengli.app.session

import org.json.JSONObject
import tech.fengli.app.net.Capabilities
import tech.fengli.app.net.Capability
import tech.fengli.app.net.PermSet

/**
 * Android 侧能力守卫（对应协议 §8 的 SessionGuard 能力维度）。
 *
 * 所有由电脑下发、且需要能力才能执行的指令（`screen.*` / `rtc.*` / `input.event` /
 * `annotate.*` / `file.*`）都必须先经过 [allows]；本机主动发起的投屏/文件/远控同样检查，
 * 避免 UI 与真实权限不一致时越权。
 *
 * 安全默认值（§3.9）：`session.perm` 缺失的旧电脑按 [Capabilities.IMPLEMENTED] 全权处理，
 * 不回退为全禁，保证旧版本行为不变；状态查看（status.view）始终放行心跳类消息。
 */
class PermGuard {

    @Volatile
    var granted: PermSet = Capabilities.IMPLEMENTED.toSet()
        private set

    @Volatile
    var requested: PermSet = granted
        private set

    @Volatile
    var grantId: String? = null
        private set

    @Volatile
    var codeId: String? = null
        private set

    /** 电脑下发的权限提示（如「本次连接仅允许投屏」） */
    @Volatile
    var warn: String? = null
        private set

    /** 是否低于完整权限（用于顶部横幅与状态 pill） */
    val limited: Boolean
        get() = !granted.containsAll(Capabilities.IMPLEMENTED)

    fun reset(
        granted: PermSet = Capabilities.IMPLEMENTED.toSet(),
        requested: PermSet = granted,
        grantId: String? = null,
        codeId: String? = null,
        warn: String? = null
    ) {
        this.granted = granted.toSet()
        this.requested = requested.toSet()
        this.grantId = grantId
        this.codeId = codeId
        this.warn = warn
    }

    fun resetToFull() = reset()

    fun allows(capability: Capability): Boolean =
        capability == Capability.STATUS_VIEW || granted.contains(capability)

    /** 本机安全开关关闭时用于双重校验（任一拒绝即拒绝） */
    fun allowsAll(capabilities: Collection<Capability>): Boolean =
        capabilities.all { allows(it) }

    /**
     * 处理 `perm.update`（§3.9）。
     * 电脑是唯一裁决者：这里只接受服务端下发的能力集合，不自行补权。
     * 返回权限是否发生变化。
     */
    fun applyUpdate(msg: JSONObject): Boolean {
        val arr = msg.optJSONArray("perm") ?: return false
        val next = Capabilities.effective(Capability.parse(arr))
        val newGrantId = msg.optString("grantId").takeIf { it.isNotEmpty() } ?: grantId
        val changed = next != granted || newGrantId != grantId
        granted = next
        grantId = newGrantId
        warn = when (msg.optString("reason")) {
            "revoked" -> "电脑已撤销授权"
            "operator_change" -> "电脑已调整本次连接的权限"
            else -> null
        }
        return changed
    }

    fun missing(): List<Capability> = Capabilities.missing(granted)

    fun describe(): String = Capabilities.describe(granted)
}
