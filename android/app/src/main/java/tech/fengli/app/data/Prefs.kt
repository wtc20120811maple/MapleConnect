package tech.fengli.app.data

import android.content.Context
import android.os.Build
import org.json.JSONObject
import tech.fengli.app.net.Capabilities
import tech.fengli.app.net.Capability
import java.io.File

data class TrustedPc(
    val deviceId: String,
    val name: String,
    val publicKey: String,
    val lastHost: String,
    val lastPort: Int,
    val pairedAt: Long,
    val lastSeenAt: Long,
    /** 电脑授予本机的临时权限；旧记录缺失时按全权（legacy）处理 */
    val perm: Set<Capability> = Capabilities.IMPLEMENTED.toSet(),
    val permRequested: Set<Capability> = perm,
    val grantId: String? = null,
    val grantedAt: Long = 0L,
    val grantSource: String = TrustedJson.SOURCE_LEGACY
)

class Prefs(context: Context) {
    private val appContext = context.applicationContext
    private val sp = appContext.getSharedPreferences("fengli", Context.MODE_PRIVATE)

    init {
        migrateIfNeeded()
    }

    /**
     * 协议 §4.2：SharedPreferences 增加 `schemaVersion`。
     * 从 v0 升级时尽力把旧 XML 备份到 `filesDir/backup/fengli-prefs-v0.xml`，再写入版本号；
     * 迁移失败不阻塞启动（旧键仍可读）。
     */
    private fun migrateIfNeeded() {
        if (sp.getInt("schemaVersion", 0) >= SCHEMA_VERSION) return
        runCatching {
            val source = File(appContext.applicationInfo.dataDir, "shared_prefs/fengli.xml")
            if (source.isFile) {
                val dir = File(appContext.filesDir, "backup").apply { mkdirs() }
                source.copyTo(File(dir, "fengli-prefs-v0.xml"), overwrite = true)
            }
        }
        sp.edit().putInt("schemaVersion", SCHEMA_VERSION).apply()
    }

    /** 存储结构版本（诊断包会带出，便于定位迁移问题） */
    val schemaVersion: Int
        get() = sp.getInt("schemaVersion", 0)

    var deviceName: String
        get() = sp.getString("deviceName", null) ?: "我的${Build.MODEL ?: "手机"}"
        set(value) = sp.edit().putString("deviceName", value.take(40)).apply()

    var autoAcceptFiles: Boolean
        get() = sp.getBoolean("autoAcceptFiles", false)
        set(value) = sp.edit().putBoolean("autoAcceptFiles", value).apply()

    /** 最近一次已展示更新日志的版本；与当前版本不一致时，首次打开展示更新日志 */
    var lastSeenVersion: String
        get() = sp.getString("lastSeenVersion", "") ?: ""
        set(value) = sp.edit().putString("lastSeenVersion", value).apply()

    /** 自备 TURN 地址；与账号、凭证三项全空（默认）时不启用中继 */
    var turnUrl: String
        get() = sp.getString("turnUrl", "") ?: ""
        set(value) = sp.edit().putString("turnUrl", value.take(512)).apply()

    /** 自备 TURN 账号 */
    var turnUsername: String
        get() = sp.getString("turnUsername", "") ?: ""
        set(value) = sp.edit().putString("turnUsername", value.take(512)).apply()

    /** 自备 TURN 凭证（仅保存在应用私有存储，不写入日志） */
    var turnCredential: String
        get() = sp.getString("turnCredential", "") ?: ""
        set(value) = sp.edit().putString("turnCredential", value.take(512)).apply()

    /** 手机投屏发送帧率档位：30 / 45 / 60（默认 60） */
    var castFps: Int
        get() = sp.getInt("castFps", 60).let { if (it == 30 || it == 45 || it == 60) it else 60 }
        set(value) = sp.edit().putInt("castFps", if (value == 30 || value == 45 || value == 60) value else 60).apply()

    var castWidth: Int
        get() = sp.getInt("castWidth", 1920).let { if (it == 1920 || it == 2560) it else 1920 }
        set(value) = sp.edit().putInt("castWidth", if (value == 2560) 2560 else 1920).apply()

    var castCodec: String
        get() = sp.getString("castCodec", "h264").let { if (it == "h265") "h265" else "h264" }
        set(value) = sp.edit().putString("castCodec", if (value == "h265") "h265" else "h264").apply()

    var castBitrateMode: String
        get() = sp.getString("castBitrateMode", "auto").let { if (it == "manual") "manual" else "auto" }
        set(value) = sp.edit().putString("castBitrateMode", if (value == "manual") "manual" else "auto").apply()

    var castBitrateKbps: Int
        get() = sp.getInt("castBitrateKbps", 8000).coerceIn(1000, 14000)
        set(value) = sp.edit().putInt("castBitrateKbps", value.coerceIn(1000, 14000)).apply()

    /** 使用模式："" 未选择（首次/退出 Class 后），"personal" 个人， "class" 集控 */
    var classMode: String
        get() = sp.getString("classMode", "").let {
            if (it == "personal" || it == "class") it else ""
        }
        set(value) = sp.edit().putString("classMode", value).apply()

    /** 集控身份（服务器下发，手机端不可切换） */
    var classUserJson: String
        get() = sp.getString("classUserJson", "") ?: ""
        set(value) = sp.edit().putString("classUserJson", value).apply()

    var lastHost: String?
        get() = sp.getString("lastHost", null)
        set(value) = sp.edit().putString("lastHost", value).apply()

    var lastPort: Int
        get() = sp.getInt("lastPort", 47651)
        set(value) = sp.edit().putInt("lastPort", value).apply()

    var lastDeviceId: String?
        get() = sp.getString("lastDeviceId", null)
        set(value) = sp.edit().putString("lastDeviceId", value).apply()

    fun listTrusted(): List<TrustedPc> = TrustedJson.parse(sp.getString("trusted", null))

    fun findTrusted(deviceId: String): TrustedPc? = listTrusted().firstOrNull { it.deviceId == deviceId }

    /**
     * 保存已配对电脑的 deviceId + 公钥绑定（M1）。该存储为应用私有 SharedPreferences，
     * 与 AndroidKeyStore 中的长期设备身份配套使用。
     *
     * 安全边界：仅允许在“新配对流程（6 位连接码 + 电脑确认）”中调用；
     * 普通重连流程只读校验，不得调用本方法自动覆盖信任。
     * 绑定写入必须同步落盘（commit），返回 false 时调用方应拒绝继续连接。
     */
    fun upsertTrusted(pc: TrustedPc): Boolean {
        val list = listTrusted().filter { it.deviceId != pc.deviceId } + pc
        return sp.edit().putString("trusted", TrustedJson.encode(list)).commit()
    }

    fun removeTrusted(deviceId: String) {
        val list = listTrusted().filter { it.deviceId != deviceId }
        sp.edit().putString("trusted", TrustedJson.encode(list)).apply()
    }

    /* --------------------------- 本机安全（被控端授权） --------------------------- */

    /** 允许电脑把画面投到本机（pc_to_phone），默认开启 */
    var localAllowScreenCast: Boolean
        get() = sp.getBoolean("localAllowScreenCast", true)
        set(value) {
            sp.edit().putBoolean("localAllowScreenCast", value).apply()
            clearPeerGrants()
        }

    /** 允许电脑远程操控本机（无障碍注入），默认开启 */
    var localAllowRemoteInput: Boolean
        get() = sp.getBoolean("localAllowRemoteInput", true)
        set(value) {
            sp.edit().putBoolean("localAllowRemoteInput", value).apply()
            clearPeerGrants()
        }

    /** 允许电脑向本机发送文件，默认开启 */
    var localAllowFileTransfer: Boolean
        get() = sp.getBoolean("localAllowFileTransfer", true)
        set(value) {
            sp.edit().putBoolean("localAllowFileTransfer", value).apply()
            clearPeerGrants()
        }

    /** 本机安全开关展开后的默认授予集合；remote.input 依赖 screen.cast */
    fun localDefaultGrants(): Set<Capability> {
        val set = LinkedHashSet<Capability>()
        set.add(Capability.STATUS_VIEW)
        if (localAllowScreenCast) set.add(Capability.SCREEN_CAST)
        if (localAllowFileTransfer) set.add(Capability.FILE_TRANSFER)
        if (localAllowRemoteInput && localAllowScreenCast) set.add(Capability.REMOTE_INPUT)
        return set
    }

    /**
     * 本机授予某台电脑的能力（§3.8 peerGrants[deviceId]）。
     * 没有单独记录时回落到本机安全开关的默认集合。
     */
    fun peerGrants(deviceId: String): Set<Capability> {
        val raw = sp.getString("peerGrants", null)
        if (!raw.isNullOrBlank()) {
            runCatching {
                val obj = JSONObject(raw)
                if (obj.has(deviceId)) {
                    return Capability.parse(obj.optJSONArray(deviceId))
                }
            }
        }
        return localDefaultGrants()
    }

    fun setPeerGrants(deviceId: String, perms: Set<Capability>) {
        val obj = runCatching {
            JSONObject(sp.getString("peerGrants", null) ?: "{}")
        }.getOrElse { JSONObject() }
        obj.put(deviceId, Capabilities.toWire(perms))
        sp.edit().putString("peerGrants", obj.toString()).apply()
    }

    fun clearPeerGrants() {
        sp.edit().remove("peerGrants").apply()
    }

    companion object {
        const val SCHEMA_VERSION = 1
    }
}
