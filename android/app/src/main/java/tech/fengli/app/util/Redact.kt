package tech.fengli.app.util

/**
 * 诊断包与日志的字段级脱敏（协议 §6.3）。
 *
 * 原则：只做字符串/结构化值的掩码，不访问身份、密钥或用户文件；
 * 本对象不依赖 Android 运行时，可在 JVM 单元测试中直接断言。
 */
object Redact {
    private val PAIR_URL_CODE = Regex("(?i)(fengli://pair\\?[^\\s]*?[?&]c=)(\\d{6})")
    private val SECRET_KEY_VALUE = Regex(
        "(?i)(\\b(?:token|secret|password|passwd|credential|nonce|code|sessionKey|turnCredential)\\b" +
            "\\s*[=:]\\s*)(\"[^\"]*\"|'[^']*'|[^\\s,;\"']+)"
    )
    private val BEARER = Regex("(?i)(Bearer\\s+)[A-Za-z0-9._~+/=-]+")
    private val PRIVATE_KEY = Regex(
        "-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----"
    )
    private val SPKI_PREFIX = Regex("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD[A-Za-z0-9+/=]*")
    private val LONG_HEX = Regex("(?<![0-9a-fA-F])[0-9a-fA-F]{32,}(?![0-9a-fA-F])")

    /** IPv4 → a.b.*.*；IPv6 → 前 48 位 + ::/48；无法识别时原样返回（调用方不应传入密钥） */
    fun maskIp(value: String): String {
        if (value.isBlank()) return ""
        val host = value.substringBefore('%').trim()
        val v4 = host.split('.')
        if (v4.size == 4 && v4.all { it.toIntOrNull()?.let { n -> n in 0..255 } == true }) {
            return "${v4[0]}.${v4[1]}.*.*"
        }
        if (host.contains(':')) {
            val groups = host.split(':').filter { it.isNotEmpty() }
            if (groups.size >= 3) {
                return groups.take(3).joinToString(":") + "::/48"
            }
            return "IPv6::/48"
        }
        return value
    }

    /** IPv4 网段 → a.b.0.0/16；IPv6 网段保留 /48 */
    fun maskCidr(cidr: String): String {
        if (cidr.isBlank()) return ""
        val address = cidr.substringBefore('/').trim()
        val prefix = cidr.substringAfter('/', "").toIntOrNull()
        val v4 = address.split('.')
        if (v4.size == 4 && v4.all { it.toIntOrNull()?.let { n -> n in 0..255 } == true }) {
            return "${v4[0]}.${v4[1]}.0.0/16"
        }
        if (address.contains(':')) {
            val groups = address.split(':').filter { it.isNotEmpty() }
            val kept = if (groups.size >= 3) groups.take(3).joinToString(":") else "IPv6"
            return "$kept::/48"
        }
        return if (prefix != null) "$address/$prefix" else address
    }

    /** 设备名：保留首字 + *（如「小*的手机」） */
    fun maskDeviceName(name: String): String {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return ""
        val first = trimmed.take(1)
        return "$first*"
    }

    /** 文件路径：只保留 <dir>/<file>.<ext>，去掉用户名与中间目录 */
    fun maskPath(path: String): String {
        if (path.isBlank()) return ""
        val normalized = path.replace('\\', '/').trimEnd('/')
        val name = normalized.substringAfterLast('/')
        if (name.isBlank()) return "<redacted:path>"
        return "<dir>/$name"
    }

    /** 日志正则兜底：连接码、token/密钥类键值、Bearer、私钥、SPKI、长十六进制串 */
    fun scrubText(text: String): String {
        if (text.isEmpty()) return text
        var out = text
        out = PRIVATE_KEY.replace(out, "<redacted:private-key>")
        out = SPKI_PREFIX.replace(out, "<redacted:spki>")
        out = PAIR_URL_CODE.replace(out) { m -> m.groupValues[1] + "******" }
        out = BEARER.replace(out) { m -> m.groupValues[1] + "<redacted>" }
        out = SECRET_KEY_VALUE.replace(out) { m -> m.groupValues[1] + "<redacted>" }
        out = LONG_HEX.replace(out, "<redacted:hex>")
        return out
    }

    fun tokenPlaceholder(bytes: Int): String = "<redacted:${bytes}B>"
}
