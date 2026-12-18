package tech.fengli.app.net

/**
 * 自备 TURN 中继配置。
 *
 * 产品约束：
 * - 本项目不提供、也不部署任何官方 TURN 服务器；
 * - 只有用户自己完整填写了地址、账号、凭证才启用中继；
 * - 默认三项全空 = 不启用中继，只进行直连/打洞；
 * - 三项只填写一部分属于无效配置，连接前必须拒绝并提示。
 */
data class TurnConfig(
    val url: String,
    val username: String,
    val credential: String
)

sealed class TurnValidation {
    /** 三项全空：调用方必须跳过中继分支 */
    object Disabled : TurnValidation()

    /** 配置有效：只包含用户自备的 TURN */
    data class Enabled(val config: TurnConfig) : TurnValidation()

    /** 配置不完整或地址非法：连接前应拒绝并展示 message */
    data class Invalid(val message: String) : TurnValidation()
}

object TurnConfigValidator {
    /** 打洞失败时展示给用户的固定文案 */
    const val FALLBACK_HINT = "无内置官方中继，可选：异地组网 / 自建 TURN / IPv6 直连"

    const val INCOMPLETE_MESSAGE = "TURN 地址、账号、凭证需同时填写，或全部留空以禁用中继。"
    const val INVALID_URL_MESSAGE = "TURN 地址需以 turn: 或 turns: 开头，例如 turn:turn.example.com:3478。"
    const val INVALID_PORT_MESSAGE = "TURN 地址端口需在 1-65535 之间。"
    const val TOO_LONG_MESSAGE = "TURN 地址、账号或凭证过长。"

    private const val MAX_FIELD_LENGTH = 512
    private val TURN_URL_RE =
        Regex(
            "^turns?:(?:\\[[0-9A-Fa-f:]+\\]|[A-Za-z0-9.-]+)(?::(\\d+))?(?:\\?[A-Za-z0-9_=&%.-]+)?\$",
            RegexOption.IGNORE_CASE
        )

    fun validate(url: String, username: String, credential: String): TurnValidation {
        val u = url.trim()
        val n = username.trim()
        val c = credential.trim()

        if (u.isEmpty() && n.isEmpty() && c.isEmpty()) {
            // 默认空 = 不启用中继，跳过中继分支
            return TurnValidation.Disabled
        }
        if (u.isEmpty() || n.isEmpty() || c.isEmpty()) {
            return TurnValidation.Invalid(INCOMPLETE_MESSAGE)
        }
        if (u.length > MAX_FIELD_LENGTH || n.length > MAX_FIELD_LENGTH || c.length > MAX_FIELD_LENGTH) {
            return TurnValidation.Invalid(TOO_LONG_MESSAGE)
        }

        val match = TURN_URL_RE.matchEntire(u)
            ?: return TurnValidation.Invalid(INVALID_URL_MESSAGE)
        val portText = match.groupValues[1]
        if (portText.isNotEmpty()) {
            val port = portText.toIntOrNull()
            if (port == null || port !in 1..65535) {
                return TurnValidation.Invalid(INVALID_PORT_MESSAGE)
            }
        }

        // 归一化 scheme 为小写；其余部分保持用户输入
        val colon = u.indexOf(':')
        val normalizedUrl = u.substring(0, colon).lowercase() + u.substring(colon)
        return TurnValidation.Enabled(TurnConfig(normalizedUrl, n, c))
    }
}
