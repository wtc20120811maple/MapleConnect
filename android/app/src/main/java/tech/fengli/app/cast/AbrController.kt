package tech.fengli.app.cast

/**
 * 手机端 ABR：
 *  - 坏网络（丢包 >4%、RTT >90ms、抖动 >40ms，或 NACK 比例偏高）连续两次报告：
 *      允许重建采集会话时先逐级降低编码分辨率，分辨率到底再降低码率；最低降到峰值的 30%。
 *      不允许重建采集会话时（Android 14+ 一个 MediaProjection 只能创建一次 VirtualDisplay），
 *      只动态降低码率，避免因重建 VirtualDisplay 触发 SecurityException 而中断投屏。
 *  - 网络恢复（丢包 <1.5%、RTT <60ms、抖动 <20ms 且 NACK 比例低）连续约 2 秒：
 *      优先把码率加回峰值；码率恢复后再逐级恢复分辨率。
 *  - 手动模式完全固定，不做任何调整。
 * 本类只做决策，不直接操作 MediaCodec；由 CastSender 在控制线程执行。
 */
class AbrController(
    val peakKbps: Int,
    private val manual: Boolean,
    initialScaleIndex: Int = 0,
    private val allowResolutionChanges: Boolean = true
) {
    data class Action(
        val scaleIndex: Int,
        val resolutionScale: Double,
        val targetKbps: Int,
        val resolutionChanged: Boolean,
        val bitrateChanged: Boolean,
        val message: String
    )

    var scaleIndex: Int = if (allowResolutionChanges) {
        initialScaleIndex.coerceIn(0, RESOLUTION_LADDER.lastIndex)
    } else {
        0
    }
        private set
    var targetKbps: Int = peakKbps.coerceAtLeast(MIN_BITRATE_KBPS)
        private set
    private val floorKbps: Int = maxOf(MIN_BITRATE_KBPS, (peakKbps * 0.30).toInt())
    private var badStreak = 0
    private var goodStreak = 0
    private var lastActionAtMs = 0L
    /** 手动恢复后的静默截止时间：3s 内屏蔽 ABR 新动作，避免「恢复→立即再次降档」抖动 */
    private var restoreHoldUntilMs = 0L

    val resolutionScale: Double get() = RESOLUTION_LADDER[scaleIndex]
    val scalePercent: Int get() = (resolutionScale * 100).toInt()

    /** 运行时码率下发失败时回滚决策值，避免统计/界面显示未生效的目标码率。 */
    fun revertBitrate(previousKbps: Int) {
        targetKbps = previousKbps.coerceIn(floorKbps, peakKbps)
    }

    /**
     * 手动恢复画质（协议 §5.4）。
     *
     * - 允许改分辨率（Android 13 及以下）：`scaleIndex=0` 且 `targetKbps=peakKbps`，
     *   由 CastSender 按既有流程重建会话；
     * - 不允许改分辨率（Android 14+）：**只把码率提到峰值**，`scaleIndex` 保持 0，
     *   绝不触发 VirtualDisplay 重建；
     * - 手动模式不动作；调用后 3s 内屏蔽 ABR 新动作。
     *
     * @return 实际发生的变化；无变化时返回 null。
     */
    fun restoreToPeak(nowMs: Long): Action? {
        if (manual) return null
        val restoreScale = allowResolutionChanges && scaleIndex > 0
        val restoreBitrate = targetKbps < peakKbps
        if (!restoreScale && !restoreBitrate) {
            restoreHoldUntilMs = nowMs + RESTORE_HOLD_MS
            lastActionAtMs = nowMs
            return null
        }
        if (allowResolutionChanges) scaleIndex = 0
        targetKbps = peakKbps
        lastActionAtMs = nowMs
        restoreHoldUntilMs = nowMs + RESTORE_HOLD_MS
        badStreak = 0
        goodStreak = 0
        val message = when {
            restoreScale && restoreBitrate -> "已恢复画质：分辨率 100%、码率 ${peakKbps}kbps"
            restoreScale -> "已恢复分辨率到 100%"
            else -> "已恢复码率到 ${peakKbps}kbps"
        }
        return Action(
            scaleIndex = scaleIndex,
            resolutionScale = resolutionScale,
            targetKbps = targetKbps,
            resolutionChanged = restoreScale,
            bitrateChanged = restoreBitrate,
            message = message
        )
    }

    fun onReport(
        nowMs: Long,
        lossPermille: Int,
        rttMs: Int,
        jitterUs: Int,
        nackSent: Int,
        packetsReceived: Int
    ): Action? {
        if (manual) return null
        // 手动恢复后的静默窗口内不产生新动作
        if (nowMs < restoreHoldUntilMs) return null
        val loss = lossPermille / 1000.0
        val jitterMs = jitterUs / 1000.0
        val nackRate = if (packetsReceived > 0) nackSent.toDouble() / packetsReceived.toDouble() else 0.0
        val bad = loss > 0.04 || rttMs > 90 || jitterMs > 40.0 || (nackSent >= 4 && nackRate > 0.03)
        val good = loss < 0.015 && rttMs in 1..60 && jitterMs < 20.0 && nackRate < 0.01
        if (bad) {
            badStreak += 1
            goodStreak = 0
        } else if (good) {
            goodStreak += 1
            badStreak = 0
        } else {
            badStreak = 0
            goodStreak = 0
        }

        if (bad && badStreak >= 2 && nowMs - lastActionAtMs >= 800) {
            return stepDown(nowMs)
        }
        if (good && goodStreak >= 6 && nowMs - lastActionAtMs >= 1000) {
            return stepUp(nowMs)
        }
        return null
    }

    private fun stepDown(nowMs: Long): Action? {
        badStreak = 0
        goodStreak = 0
        if (allowResolutionChanges && scaleIndex < RESOLUTION_LADDER.lastIndex) {
            scaleIndex += 1
            lastActionAtMs = nowMs
            return Action(
                scaleIndex = scaleIndex,
                resolutionScale = resolutionScale,
                targetKbps = targetKbps,
                resolutionChanged = true,
                bitrateChanged = false,
                message = "网络波动，已优先降低分辨率到 " + scalePercent + "% 以保证流畅"
            )
        }
        if (targetKbps > floorKbps) {
            targetKbps = maxOf(floorKbps, (targetKbps * 0.8).toInt())
            lastActionAtMs = nowMs
            return Action(
                scaleIndex = scaleIndex,
                resolutionScale = resolutionScale,
                targetKbps = targetKbps,
                resolutionChanged = false,
                bitrateChanged = true,
                message = "分辨率已到底，继续降低码率到 " + targetKbps + "kbps"
            )
        }
        return null
    }

    private fun stepUp(nowMs: Long): Action? {
        goodStreak = 0
        badStreak = 0
        if (targetKbps < peakKbps) {
            targetKbps = minOf(peakKbps, targetKbps + maxOf(600, ((peakKbps - targetKbps) * 0.30).toInt()))
            lastActionAtMs = nowMs
            return Action(
                scaleIndex = scaleIndex,
                resolutionScale = resolutionScale,
                targetKbps = targetKbps,
                resolutionChanged = false,
                bitrateChanged = true,
                message = "网络恢复，码率优先回升到 " + targetKbps + "kbps"
            )
        }
        if (allowResolutionChanges && scaleIndex > 0) {
            scaleIndex -= 1
            lastActionAtMs = nowMs
            return Action(
                scaleIndex = scaleIndex,
                resolutionScale = resolutionScale,
                targetKbps = targetKbps,
                resolutionChanged = true,
                bitrateChanged = false,
                message = "网络恢复，分辨率回升到 " + scalePercent + "%"
            )
        }
        lastActionAtMs = nowMs
        return null
    }

    companion object {
        const val MIN_BITRATE_KBPS = 600
        /** 手动恢复后屏蔽 ABR 动作的时长 */
        const val RESTORE_HOLD_MS = 3000L
        /** 100% / 75% / 56.25% / 42.2% / 31.6%，按最长边等比缩放 */
        val RESOLUTION_LADDER = doubleArrayOf(1.0, 0.75, 0.5625, 0.421875, 0.31640625)
    }
}
