package tech.fengli.app.cast

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AbrControllerTest {
    private fun bad(abr: AbrController, now: Long) = abr.onReport(
        nowMs = now,
        lossPermille = 100,
        rttMs = 140,
        jitterUs = 60_000,
        nackSent = 10,
        packetsReceived = 100
    )

    private fun good(abr: AbrController, now: Long) = abr.onReport(
        nowMs = now,
        lossPermille = 2,
        rttMs = 25,
        jitterUs = 5_000,
        nackSent = 0,
        packetsReceived = 100
    )

    @Test
    fun degradesResolutionFirst_thenBitrate_thenRecoversBitrateFirst() {
        val abr = AbrController(peakKbps = 8000, manual = false)
        var now = 0L
        // 连续坏报告：每次动作至少间隔 800ms
        val actions = ArrayList<AbrController.Action>()
        repeat(20) {
            now += 500
            bad(abr, now)?.let { actions.add(it) }
        }
        assertTrue("应先发生分辨率下调", actions.first().resolutionChanged)
        assertEquals(8000, actions.first().targetKbps)
        // 分辨率到达阶梯底部后才开始降码率
        val firstBitrate = actions.firstOrNull { it.bitrateChanged }
        assertNotNull("分辨率到底后应降低码率", firstBitrate)
        assertEquals(AbrController.RESOLUTION_LADDER.lastIndex, actions[actions.indexOfFirst { it.bitrateChanged } - 1].scaleIndex)
        assertTrue(abr.targetKbps < 8000)
        assertTrue(abr.targetKbps >= maxOf(AbrController.MIN_BITRATE_KBPS, (8000 * 0.30).toInt()))

        // 网络恢复：首先恢复码率，码率回到峰值后才恢复分辨率
        now += 2000
        val goodActions = ArrayList<AbrController.Action>()
        repeat(160) {
            now += 250
            good(abr, now)?.let { goodActions.add(it) }
        }
        val firstGood = goodActions.first()
        assertTrue("恢复时应先恢复码率", firstGood.bitrateChanged)
        assertFalse(firstGood.resolutionChanged)
        val firstResolutionRecovery = goodActions.firstOrNull { it.resolutionChanged }
        assertNotNull("码率恢复后应恢复分辨率", firstResolutionRecovery)
        assertTrue(firstResolutionRecovery!!.targetKbps == 8000)
        assertTrue(abr.targetKbps == 8000)
        assertEquals(0, abr.scaleIndex)
    }

    @Test
    fun manualModeNeverChanges() {
        val abr = AbrController(peakKbps = 6000, manual = true)
        var now = 0L
        var changes = 0
        repeat(30) {
            now += 500
            if (bad(abr, now) != null) changes++
        }
        repeat(30) {
            now += 500
            if (good(abr, now) != null) changes++
        }
        assertEquals(0, changes)
        assertEquals(6000, abr.targetKbps)
        assertEquals(0, abr.scaleIndex)
    }

    @Test
    fun withoutResolutionChanges_degradesAndRecoversBitrateOnly() {
        // Android 14+ 不能重建 VirtualDisplay：ABR 只能通过 setParameters 调整码率，不能改变分辨率
        val abr = AbrController(peakKbps = 8000, manual = false, allowResolutionChanges = false)
        var now = 0L
        val downActions = ArrayList<AbrController.Action>()
        repeat(20) {
            now += 500
            bad(abr, now)?.let { downActions.add(it) }
        }
        assertTrue("应降码率", downActions.isNotEmpty())
        assertTrue("不能触发分辨率切换", downActions.none { it.resolutionChanged })
        assertTrue("降码率动作应标记 bitrateChanged", downActions.all { it.bitrateChanged })
        assertEquals(0, abr.scaleIndex)
        assertEquals(1.0, abr.resolutionScale, 0.0)
        assertTrue(abr.targetKbps < 8000)
        assertTrue(abr.targetKbps >= maxOf(AbrController.MIN_BITRATE_KBPS, (8000 * 0.30).toInt()))

        now += 2000
        val upActions = ArrayList<AbrController.Action>()
        repeat(160) {
            now += 250
            good(abr, now)?.let { upActions.add(it) }
        }
        assertTrue("网络恢复后应回升码率", upActions.isNotEmpty())
        assertTrue("不能触发分辨率恢复", upActions.none { it.resolutionChanged })
        assertTrue("码率应回到峰值", upActions.last().targetKbps == 8000)
        assertEquals(8000, abr.targetKbps)
        assertEquals(0, abr.scaleIndex)
    }

    @Test
    fun singleBadReportDoesNotInstantDegrade() {
        val abr = AbrController(peakKbps = 8000, manual = false)
        assertNull(bad(abr, 500))
        assertEquals(0, abr.scaleIndex)
        assertEquals(8000, abr.targetKbps)
    }

    @Test
    fun restoreToPeakOnAndroid14OnlyRaisesBitrate() {
        // 协议 §5.4 / T-Q05：不允许重建 VirtualDisplay 时，只升码率，scaleIndex 保持 0
        val abr = AbrController(peakKbps = 8000, manual = false, allowResolutionChanges = false)
        var now = 0L
        repeat(20) {
            now += 500
            bad(abr, now)
        }
        assertTrue(abr.targetKbps < 8000)

        val action = abr.restoreToPeak(now + 1000)
        assertNotNull("应产生恢复动作", action)
        assertTrue("必须恢复码率", action!!.bitrateChanged)
        assertFalse("不得切换分辨率", action.resolutionChanged)
        assertEquals(0, action.scaleIndex)
        assertEquals(8000, abr.targetKbps)
        assertEquals(0, abr.scaleIndex)
        assertEquals(1.0, abr.resolutionScale, 0.0)
    }

    @Test
    fun restoreToPeakOnLegacyRestoresResolutionToo() {
        // T-Q06：允许重建会话时，分辨率与码率都回到峰值
        val abr = AbrController(peakKbps = 8000, manual = false, allowResolutionChanges = true)
        var now = 0L
        repeat(20) {
            now += 500
            bad(abr, now)
        }
        assertTrue(abr.scaleIndex > 0)

        val action = abr.restoreToPeak(now + 1000)
        assertNotNull(action)
        assertTrue(action!!.resolutionChanged)
        assertEquals(0, action.scaleIndex)
        assertEquals(8000, abr.targetKbps)
        assertEquals(0, abr.scaleIndex)
    }

    @Test
    fun restoreToPeakSilencesAbrForThreeSeconds() {
        val abr = AbrController(peakKbps = 8000, manual = false, allowResolutionChanges = false)
        var now = 0L
        repeat(20) {
            now += 500
            bad(abr, now)
        }
        abr.restoreToPeak(now + 1000)
        val targetAfterRestore = abr.targetKbps
        // 静默窗口内即使连续坏报告也不降档
        assertNull(bad(abr, now + 1500))
        assertNull(bad(abr, now + 2000))
        assertEquals(targetAfterRestore, abr.targetKbps)
        // 3s 之后允许再次降档（连续两份坏报告才会动作）
        assertNull(bad(abr, now + 5000))
        assertNotNull(bad(abr, now + 5500))
        assertTrue(abr.targetKbps < targetAfterRestore)
    }

    @Test
    fun manualModeRestoreDoesNothing() {
        val abr = AbrController(peakKbps = 6000, manual = true)
        assertNull(abr.restoreToPeak(1000))
        assertEquals(6000, abr.targetKbps)
        assertEquals(0, abr.scaleIndex)
    }

    @Test
    fun restoreAtPeakReturnsNull() {
        val abr = AbrController(peakKbps = 8000, manual = false)
        assertNull(abr.restoreToPeak(1000))
        assertEquals(8000, abr.targetKbps)
    }
}
