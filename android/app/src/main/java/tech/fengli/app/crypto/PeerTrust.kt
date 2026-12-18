package tech.fengli.app.crypto

import java.nio.charset.StandardCharsets
import java.security.MessageDigest

/**
 * 握手流程分类（M1 修复）。
 *
 * - RECONNECT：电脑端已认识本机，直接返回 hello.ok。这不是“重新配对”，
 *   不允许新增或覆盖信任记录；必须命中本地已绑定的公钥并与之严格一致。
 * - NEW_PAIRING：手机提交 6 位连接码、电脑端确认后返回 pair.result.ok。
 *   只有该流程允许新增/更新 deviceId + 公钥绑定。
 */
enum class TrustFlow {
    RECONNECT,
    NEW_PAIRING
}

enum class TrustRejectReason {
    /** 重连时本地没有该 deviceId 的绑定记录，不能凭“签名合法”直接信任 */
    NO_PINNED_RECORD,
    /** 重连时对端公钥与本地绑定记录不一致 */
    PUBLIC_KEY_MISMATCH,
    /** 没有发出 pair.request 却收到 pair.result.ok（不属于验证码配对流程） */
    UNSOLICITED_PAIR_RESULT
}

sealed class TrustDecision {
    object AcceptReconnect : TrustDecision()
    object AcceptNewPairing : TrustDecision()
    data class Reject(
        val reason: TrustRejectReason,
        val pinnedPublicKey: String? = null
    ) : TrustDecision()
}

/**
 * 纯逻辑的信任判定。签名校验通过只证明对端持有对应私钥，
 * 并不等于该对端就是用户之前配对的电脑；重连还必须比对本地公钥绑定。
 */
object PeerTrustPolicy {
    fun evaluate(
        flow: TrustFlow,
        presentedPublicKey: String,
        pinnedPublicKey: String?,
        pairRequestSent: Boolean
    ): TrustDecision = when (flow) {
        TrustFlow.NEW_PAIRING ->
            if (pairRequestSent) TrustDecision.AcceptNewPairing
            else TrustDecision.Reject(TrustRejectReason.UNSOLICITED_PAIR_RESULT)

        TrustFlow.RECONNECT -> when {
            pinnedPublicKey.isNullOrEmpty() ->
                TrustDecision.Reject(TrustRejectReason.NO_PINNED_RECORD)
            !publicKeysEqual(pinnedPublicKey, presentedPublicKey) ->
                TrustDecision.Reject(TrustRejectReason.PUBLIC_KEY_MISMATCH, pinnedPublicKey)
            else -> TrustDecision.AcceptReconnect
        }
    }

    /**
     * 公钥绑定严格比较：只接受完全相同的 Base64 文本（常量时间比较），
     * 不做“设备名相同”“设备 ID 前缀相同”之类的宽松匹配。
     */
    fun publicKeysEqual(a: String?, b: String?): Boolean {
        if (a == null || b == null) return false
        return MessageDigest.isEqual(
            a.toByteArray(StandardCharsets.UTF_8),
            b.toByteArray(StandardCharsets.UTF_8)
        )
    }
}

/**
 * 已配对电脑的持久绑定存储。实现必须把 deviceId + 公钥写入应用私有、
 * 与 Android Keystore 设备身份配套的存储（本项目的实现为 [tech.fengli.app.data.Prefs]）。
 *
 * 重连流程只能调用 [pinnedPublicKey]（只读）；只有新配对流程才允许调用
 * [savePairedPeer] 新增或更新绑定。实现必须同步落盘，失败返回 false。
 */
interface TrustedPeerStore {
    /** 只读取已经绑定的公钥，不得在这里创建或更新记录 */
    fun pinnedPublicKey(deviceId: String): String?

    /** 新配对（6 位连接码 + 电脑确认）成功后保存绑定；返回是否持久化成功 */
    fun savePairedPeer(
        deviceId: String,
        name: String,
        publicKey: String,
        host: String,
        port: Int
    ): Boolean
}
