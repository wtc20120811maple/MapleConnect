package tech.fengli.app.data

import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.net.Capabilities
import tech.fengli.app.net.Capability

/**
 * 已配对电脑记录的 JSON 兼容层（协议 §4.2）。
 *
 * 旧版本的 `trusted` 数组只有 deviceId/name/publicKey/host/port/时间字段；
 * 读取时缺失 `perm` / `grantId` / `grantedAt` 的一律按「legacy 全权」处理（§3.9、§4.1 第 4 条），
 * 避免升级后旧用户被莫名降权；新版本写回时带上全部字段，旧版本 `optString` 忽略未知键，可回滚。
 */
object TrustedJson {
    const val SOURCE_LEGACY = "legacy"
    const val SOURCE_CODE = "code"
    const val SOURCE_OPERATOR = "operator"

    fun parse(raw: String?): List<TrustedPc> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let(::parseOne)
            }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    fun parseOne(obj: JSONObject): TrustedPc {
        val permArr = obj.optJSONArray("perm")
        val perm = if (permArr == null) {
            Capabilities.IMPLEMENTED.toSet()
        } else {
            Capability.parse(permArr)
        }
        val requestedArr = obj.optJSONArray("permRequested")
        val requested = if (requestedArr == null) perm else Capability.parse(requestedArr)
        return TrustedPc(
            deviceId = obj.optString("deviceId"),
            name = obj.optString("name"),
            publicKey = obj.optString("publicKey"),
            lastHost = obj.optString("lastHost"),
            lastPort = obj.optInt("lastPort", 47651),
            pairedAt = obj.optLong("pairedAt"),
            lastSeenAt = obj.optLong("lastSeenAt"),
            perm = perm,
            permRequested = requested,
            grantId = obj.optString("grantId").takeIf { it.isNotEmpty() },
            grantedAt = obj.optLong("grantedAt", 0L),
            grantSource = obj.optString("grantSource").takeIf { it.isNotEmpty() } ?: SOURCE_LEGACY
        )
    }

    fun encode(list: List<TrustedPc>): String {
        val arr = JSONArray()
        list.forEach { arr.put(encodeOne(it)) }
        return arr.toString()
    }

    fun encodeOne(pc: TrustedPc): JSONObject = JSONObject()
        .put("deviceId", pc.deviceId)
        .put("name", pc.name)
        .put("publicKey", pc.publicKey)
        .put("lastHost", pc.lastHost)
        .put("lastPort", pc.lastPort)
        .put("pairedAt", pc.pairedAt)
        .put("lastSeenAt", pc.lastSeenAt)
        .put("perm", Capabilities.toWire(pc.perm))
        .put("permRequested", Capabilities.toWire(pc.permRequested))
        .put("grantId", pc.grantId ?: "")
        .put("grantedAt", pc.grantedAt)
        .put("grantSource", pc.grantSource)
}
