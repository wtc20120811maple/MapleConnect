package tech.fengli.app

import android.content.Context
import android.util.Log
import tech.fengli.app.util.Redact
import java.io.File

/**
 * 投屏诊断日志（协议 §6.5 Android 部分）。
 *
 * - `cast-log.txt`：2 MB × 3（当前 + `.1` + `.2`），写入前先做字段级脱敏；
 * - `crash-summary.txt`：只记录时间/异常类型/线程，最多 5 条，不写堆栈（避免夹带用户路径）；
 * - `diag-export.log`：记录诊断包导出行为（不含内容）。
 *
 * 位置：`Android/data/tech.fengli.app/files/`（不可用时回落到应用私有 `filesDir`）。
 */
object Diag {
    private const val TAG = "FengliCast"
    private const val MAX_BYTES = 2L * 1024 * 1024
    private const val MAX_ROTATED = 2
    private const val MAX_CRASH_LINES = 5

    private val writeLock = Any()

    @Volatile
    private var dir: File? = null

    @Volatile
    private var file: File? = null

    fun init(context: Context) {
        try {
            val base = context.getExternalFilesDir(null) ?: context.filesDir
            dir = base
            file = File(base, "cast-log.txt")
        } catch (_: Throwable) {
        }
    }

    fun log(message: String) {
        Log.i(TAG, message)
        append(message)
    }

    /** 安全告警（如设备公钥不一致 / 疑似中间人攻击）：同时输出到 logcat WARN 与投屏诊断日志 */
    fun warn(message: String) {
        Log.w(TAG, message)
        append("[WARN] $message")
    }

    fun logFile(): File? = file

    fun logDir(): File? = dir

    fun logSizeBytes(): Long = file?.let { if (it.isFile) it.length() else 0L } ?: 0L

    fun clearLogs() {
        synchronized(writeLock) {
            val current = file ?: return
            rotateSafely(current)
            current.delete()
            for (i in 1..MAX_ROTATED) rotated(current, i).delete()
        }
    }

    /** 诊断包用：按时间顺序拼接当前与轮转日志，返回末尾 maxBytes 字节（对齐行边界） */
    fun tail(maxBytes: Long): String {
        val current = file ?: return ""
        val parts = ArrayList<String>()
        for (i in MAX_ROTATED downTo 1) {
            val f = rotated(current, i)
            if (f.isFile) parts.add(runCatching { f.readText() }.getOrDefault(""))
        }
        if (current.isFile) parts.add(runCatching { current.readText() }.getOrDefault(""))
        val all = parts.joinToString("")
        if (all.toByteArray(Charsets.UTF_8).size <= maxBytes) return all
        val from = (all.length - maxBytes.toInt()).coerceAtLeast(0)
        val cut = all.indexOf('\n', from).let { if (it >= 0) it + 1 else from }
        return all.substring(cut.coerceAtMost(all.length))
    }

    private fun append(message: String) {
        val target = file ?: return
        val line = "${System.currentTimeMillis()} ${Redact.scrubText(message)}\n"
        synchronized(writeLock) {
            try {
                target.parentFile?.mkdirs()
                val bytes = line.toByteArray(Charsets.UTF_8).size.toLong()
                if (target.length() + bytes > MAX_BYTES) rotateSafely(target)
                target.appendText(line)
            } catch (_: Throwable) {
            }
        }
    }

    private fun rotateSafely(current: File) {
        try {
            rotated(current, MAX_ROTATED).delete()
            for (i in MAX_ROTATED - 1 downTo 1) {
                val from = rotated(current, i)
                if (from.isFile) from.renameTo(rotated(current, i + 1))
            }
            if (current.isFile) current.renameTo(rotated(current, 1))
        } catch (_: Throwable) {
        }
    }

    private fun rotated(current: File, index: Int): File =
        File(current.parentFile, "${current.nameWithoutExtension}.$index.txt")

    /** 崩溃摘要：仅类型与线程名，最多 5 条 */
    fun recordCrash(threadName: String, type: String) {
        val base = dir ?: return
        try {
            base.mkdirs()
            val f = File(base, "crash-summary.txt")
            val lines = if (f.isFile) f.readLines().filter { it.isNotBlank() }.toMutableList() else mutableListOf()
            lines.add("${System.currentTimeMillis()} type=$type thread=${Redact.scrubText(threadName)}")
            val trimmed = lines.takeLast(MAX_CRASH_LINES)
            f.writeText(trimmed.joinToString("\n", postfix = "\n"))
        } catch (_: Throwable) {
        }
    }

    fun crashSummary(): List<String> {
        val base = dir ?: return emptyList()
        val f = File(base, "crash-summary.txt")
        if (!f.isFile) return emptyList()
        return runCatching { f.readLines().filter { it.isNotBlank() } }.getOrDefault(emptyList())
    }

    /** 记录导出行为（动作/结果/大小），不含包内容 */
    fun logExport(action: String, ok: Boolean, detail: String = "") {
        val base = dir ?: return
        try {
            base.mkdirs()
            val f = File(base, "diag-export.log")
            val safeDetail = Redact.scrubText(detail)
            f.appendText("${System.currentTimeMillis()} $action ok=$ok $safeDetail\n")
        } catch (_: Throwable) {
        }
    }

    fun exportLogTail(maxBytes: Long = 64 * 1024): String {
        val base = dir ?: return ""
        val f = File(base, "diag-export.log")
        if (!f.isFile) return ""
        val text = runCatching { f.readText() }.getOrDefault("")
        return if (text.length > maxBytes) text.takeLast(maxBytes.toInt()) else text
    }
}
