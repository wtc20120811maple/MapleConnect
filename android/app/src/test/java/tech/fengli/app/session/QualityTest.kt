package tech.fengli.app.session

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import tech.fengli.app.net.PairFailReason

class QualityTest {

    @Test
    fun unavailableIsNeverRenderedAsZero() {
        val missing = Metric.notMeasured()
        val zero = Metric.of(0, "report")
        assertNull(missing.valueOrNull)
        assertFalse(missing.isAvailable())
        assertNotNull(zero.valueOrNull)
        assertEquals(0.0, zero.valueOrNull!!, 0.0)
        assertTrue(zero.isAvailable())
    }

    @Test
    fun oldSampleBecomesStale() {
        val now = 10_000L
        val sample = Metric.of(42, "udp", at = 5_000L)
        val fresh = Metric.fresh(sample, now = 7_000L)
        assertTrue(fresh is Metric.Value)
        val stale = Metric.fresh(sample, now = 10_000L)
        assertTrue(stale is Metric.Unavailable)
        assertEquals(UnavailableReason.STALE, (stale as Metric.Unavailable).reason)
        // 不可用样本保持原样
        assertEquals(Metric.notSupported(), Metric.fresh(Metric.notSupported(), now))
    }

    private fun inputs(
        pairReason: String? = null,
        authFailed: Boolean = false,
        unreachable: Boolean = false,
        udpStalled: Boolean = false,
        media: Boolean = false,
        rtpWithoutKeyframe: Boolean = false,
        virtualNic: Boolean = false,
        loss: Int? = null,
        rtt: Int? = null,
        jitter: Int? = null,
        buffer: Int? = null,
        fps: Int? = null,
        targetFps: Int? = null,
        flowing: Boolean = false
    ) = NetDiagnosis.Inputs(
        nowMs = 0L,
        pairReason = pairReason,
        authFailed = authFailed,
        unreachable = unreachable,
        udpStalled = udpStalled,
        mediaNegotiationFailed = media,
        rtpWithoutKeyframe = rtpWithoutKeyframe,
        virtualNic = virtualNic,
        lossPermille = loss,
        rttMs = rtt,
        jitterMs = jitter,
        bufferMs = buffer,
        fps = fps,
        targetFps = targetFps,
        mediaFlowing = flowing
    )

    @Test
    fun classifyPairingAndAuth() {
        assertEquals(DiagCode.PAIRING_INVALID, NetDiagnosis.classify(inputs(pairReason = PairFailReason.EXPIRED.wire)))
        assertEquals(DiagCode.PAIRING_INVALID, NetDiagnosis.classify(inputs(pairReason = "binding_mismatch")))
        assertEquals(DiagCode.AUTH_FAILED, NetDiagnosis.classify(inputs(authFailed = true)))
    }

    @Test
    fun classifyNetworkAndPorts() {
        assertEquals(DiagCode.NETWORK_UNREACHABLE, NetDiagnosis.classify(inputs(unreachable = true)))
        assertEquals(DiagCode.PORT_BLOCKED, NetDiagnosis.classify(inputs(udpStalled = true)))
        assertEquals(
            DiagCode.VIRTUAL_NIC_ANOMALY,
            NetDiagnosis.classify(inputs(udpStalled = true, virtualNic = true))
        )
    }

    @Test
    fun classifyMediaAndDegraded() {
        assertEquals(DiagCode.MEDIA_NEGOTIATION_FAILED, NetDiagnosis.classify(inputs(media = true)))
        assertEquals(DiagCode.MEDIA_NEGOTIATION_FAILED, NetDiagnosis.classify(inputs(rtpWithoutKeyframe = true)))
        assertEquals(DiagCode.DEGRADED, NetDiagnosis.classify(inputs(loss = 50, flowing = true)))
        assertEquals(DiagCode.DEGRADED, NetDiagnosis.classify(inputs(rtt = 120, flowing = true)))
        assertEquals(DiagCode.DEGRADED, NetDiagnosis.classify(inputs(jitter = 45, flowing = true)))
        assertEquals(DiagCode.DEGRADED, NetDiagnosis.classify(inputs(buffer = 80, flowing = true)))
        assertEquals(DiagCode.DEGRADED, NetDiagnosis.classify(inputs(fps = 20, targetFps = 60, flowing = true)))
        assertEquals(DiagCode.HEALTHY, NetDiagnosis.classify(inputs(loss = 2, rtt = 30, jitter = 5, flowing = true)))
    }

    @Test
    fun classifyVirtualNicWithHeavyLoss() {
        assertEquals(
            DiagCode.VIRTUAL_NIC_ANOMALY,
            NetDiagnosis.classify(inputs(virtualNic = true, loss = 120, flowing = true))
        )
    }

    @Test
    fun aggregateHandlesEmptyAndValues() {
        val empty = NetDiagnosis.aggregate(emptyList())
        assertNull(empty.rttAvg)
        assertEquals(0, empty.samples)

        val samples = listOf(
            QualitySample(1L, 20.0, 0.0, 1000.0, 60.0),
            QualitySample(2L, 120.0, 60.0, 900.0, 30.0),
            QualitySample(3L, 40.0, 10.0, 950.0, 55.0)
        )
        val agg = NetDiagnosis.aggregate(samples)
        assertEquals(60.0, agg.rttAvg!!, 0.001)
        assertEquals(120.0, agg.rttPeak!!, 0.001)
        assertEquals(1, agg.degradedSamples)
        assertEquals(3, agg.samples)
    }

    @Test
    fun disconnectReasonMapping() {
        assertEquals(DisconnectReason.USER, DisconnectReason.fromMessage("已断开连接"))
        assertEquals(DisconnectReason.PERM_REVOKED, DisconnectReason.fromMessage("电脑已撤销授权"))
        assertEquals(DisconnectReason.TIMEOUT, DisconnectReason.fromMessage("连接超时，请检查网络"))
        assertEquals(DisconnectReason.SECURITY_VIOLATION, DisconnectReason.fromMessage("电脑身份校验失败"))
        assertEquals(DisconnectReason.NETWORK, DisconnectReason.fromMessage("网络中断"))
    }
}
