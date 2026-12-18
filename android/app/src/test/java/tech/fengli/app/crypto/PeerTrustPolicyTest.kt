package tech.fengli.app.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * M1 修复的信任判定回归测试（纯 JVM，无需 Android 运行时）。
 * 这些用例覆盖：重连必须匹配本地公钥绑定、新配对才允许写入绑定、未请求的 pair.result 被拒绝。
 */
class PeerTrustPolicyTest {
    // 公钥内容仅用于字符串比较测试；真实握手由 ControlClient 校验 ECDSA 签名。
    private val trustedPcKey = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtrustedPcKeyExample"
    private val attackerPcKey = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEattackerPcKeyExample"
    private val anotherPcKey = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEanotherPcKeyExample"

    @Test
    fun reconnect_withMatchingPinnedKey_isAccepted() {
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.RECONNECT,
            presentedPublicKey = trustedPcKey,
            pinnedPublicKey = trustedPcKey,
            pairRequestSent = false
        )
        assertSame(TrustDecision.AcceptReconnect, decision)
    }

    @Test
    fun reconnect_withDifferentPublicKey_isRejected_evenIfSignatureIsValid() {
        // 攻击者用自己的密钥签名并返回 hello.ok（签名本身可以通过校验），
        // 但公钥与本地绑定不一致，必须判定为中间人/设备身份变更并拒绝。
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.RECONNECT,
            presentedPublicKey = attackerPcKey,
            pinnedPublicKey = trustedPcKey,
            pairRequestSent = false
        )
        assertTrue(decision is TrustDecision.Reject)
        decision as TrustDecision.Reject
        assertEquals(TrustRejectReason.PUBLIC_KEY_MISMATCH, decision.reason)
        assertEquals(trustedPcKey, decision.pinnedPublicKey)
    }

    @Test
    fun reconnect_withoutLocalBinding_isRejected_evenIfKeyIsSyntacticallyValid() {
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.RECONNECT,
            presentedPublicKey = attackerPcKey,
            pinnedPublicKey = null,
            pairRequestSent = false
        )
        assertTrue(decision is TrustDecision.Reject)
        assertEquals(TrustRejectReason.NO_PINNED_RECORD, (decision as TrustDecision.Reject).reason)
    }

    @Test
    fun reconnect_doesNotMatchByDeviceNameOrOtherRecord() {
        // 模拟“同名电脑”：攻击者公钥不同于用户已信任的那台电脑。
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.RECONNECT,
            presentedPublicKey = anotherPcKey,
            pinnedPublicKey = trustedPcKey,
            pairRequestSent = false
        )
        assertTrue(decision is TrustDecision.Reject)
        assertEquals(TrustRejectReason.PUBLIC_KEY_MISMATCH, (decision as TrustDecision.Reject).reason)
    }

    @Test
    fun newPairing_afterCodeRequest_isAllowed_andMayAddBinding() {
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.NEW_PAIRING,
            presentedPublicKey = attackerPcKey,
            pinnedPublicKey = null,
            pairRequestSent = true
        )
        assertSame(TrustDecision.AcceptNewPairing, decision)
    }

    @Test
    fun newPairing_afterCodeRequest_mayUpdateExistingBinding() {
        // 协议要求：新配对（6 位验证码 + 电脑确认）允许新增/更新信任记录。
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.NEW_PAIRING,
            presentedPublicKey = attackerPcKey,
            pinnedPublicKey = trustedPcKey,
            pairRequestSent = true
        )
        assertSame(TrustDecision.AcceptNewPairing, decision)
    }

    @Test
    fun pairResult_withoutSendingPairRequest_isRejected() {
        // 即使对方文档上返回了 ok，只要本机没有发出 pair.request，就不能当作新配对写入信任。
        val decision = PeerTrustPolicy.evaluate(
            flow = TrustFlow.NEW_PAIRING,
            presentedPublicKey = attackerPcKey,
            pinnedPublicKey = null,
            pairRequestSent = false
        )
        assertTrue(decision is TrustDecision.Reject)
        assertEquals(
            TrustRejectReason.UNSOLICITED_PAIR_RESULT,
            (decision as TrustDecision.Reject).reason
        )
    }

    @Test
    fun publicKeyComparison_isStrictAndNullSafe() {
        assertTrue(PeerTrustPolicy.publicKeysEqual(trustedPcKey, trustedPcKey))
        assertFalse(PeerTrustPolicy.publicKeysEqual(trustedPcKey, attackerPcKey))
        assertFalse(PeerTrustPolicy.publicKeysEqual(trustedPcKey, trustedPcKey + " "))
        assertFalse(PeerTrustPolicy.publicKeysEqual(null, trustedPcKey))
        assertFalse(PeerTrustPolicy.publicKeysEqual(trustedPcKey, null))
    }
}
