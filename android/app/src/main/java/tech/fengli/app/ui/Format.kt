package tech.fengli.app.ui

import java.util.Locale

fun formatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
    return String.format(Locale.US, "%.2f GB", mb / 1024.0)
}

fun formatSpeed(bytesPerSecond: Long): String =
    if (bytesPerSecond <= 0) "" else formatBytes(bytesPerSecond) + "/s"

fun formatMbps(kbps: Int): String =
    String.format(Locale.US, "%.1f Mbps", kbps / 1000.0)

/** 质量指标统一渲染：不可用时显示「不可用」，绝不回退成 0（协议 §5.2） */
fun metricText(metric: tech.fengli.app.session.Metric, unit: String = "", digits: Int = 0): String =
    when (metric) {
        is tech.fengli.app.session.Metric.Value -> {
            val number = if (digits <= 0) {
                metric.v.toInt().toString()
            } else {
                String.format(Locale.US, "%.${digits}f", metric.v)
            }
            if (unit.isEmpty()) number else "$number$unit"
        }
        is tech.fengli.app.session.Metric.Unavailable -> "不可用"
    }

fun metricTooltip(metric: tech.fengli.app.session.Metric): String =
    when (metric) {
        is tech.fengli.app.session.Metric.Value -> metric.src
        is tech.fengli.app.session.Metric.Unavailable -> metric.reason.tooltip
    }
