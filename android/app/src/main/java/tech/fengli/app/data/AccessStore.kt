package tech.fengli.app.data

import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.net.ConnectionAttempt
import java.io.File

/**
 * 连接记录存储（协议 §4.2 Android 方案）。
 *
 * - 文件：`filesDir/access-records.json`，结构 `{schemaVersion, attempts[]}`；
 * - 不引入 Room/SQLite；写入使用「临时文件 + rename」的原子替换；
 * - 读取失败（损坏 JSON）时把原文件重命名为 `access-records.corrupt-<ts>.json` 后以空记录继续，
 *   绝不阻塞配对流程；
 * - 清理：90 天 / 1000 条 / 200 KB 三者任一触发；
 * - 本类不写入任何连接码、密钥或 token。
 */
class AccessStore(private val file: File) {

    data class LoadResult(val attempts: List<ConnectionAttempt>, val recovered: Boolean)

    fun exists(): Boolean = file.isFile

    fun sizeBytes(): Long = try {
        if (file.isFile) file.length() else 0L
    } catch (_: Throwable) {
        0L
    }

    fun read(now: Long = System.currentTimeMillis()): LoadResult {
        if (!file.isFile) return LoadResult(emptyList(), false)
        val raw = try {
            file.readText()
        } catch (_: Throwable) {
            return LoadResult(emptyList(), false)
        }
        if (raw.isBlank()) return LoadResult(emptyList(), false)
        return try {
            val obj = JSONObject(raw)
            val schema = if (obj.has("schemaVersion")) obj.optInt("schemaVersion", 0) else 0
            if (schema < SCHEMA_VERSION) backup(raw)
            val parsed = parseAttempts(obj.optJSONArray("attempts"))
            LoadResult(prune(parsed, now), false)
        } catch (_: Throwable) {
            quarantine()
            LoadResult(emptyList(), true)
        }
    }

    fun load(now: Long = System.currentTimeMillis()): List<ConnectionAttempt> = read(now).attempts

    /** 追加一条记录（同 auditId 覆盖），返回最新的列表 */
    fun add(attempt: ConnectionAttempt, now: Long = System.currentTimeMillis()): List<ConnectionAttempt> {
        val current = read(now).attempts.filterNot { it.auditId == attempt.auditId }
        val next = prune(listOf(attempt) + current, now)
        write(next)
        return next
    }

    fun clear() {
        try {
            if (file.isFile && !file.delete()) {
                file.writeText(EXPORT_EMPTY)
            }
        } catch (_: Throwable) {
        }
    }

    fun removeByAudit(auditId: String) {
        val now = System.currentTimeMillis()
        write(read(now).attempts.filterNot { it.auditId == auditId })
    }

    private fun write(attempts: List<ConnectionAttempt>) {
        try {
            val parent = file.parentFile
            parent?.mkdirs()
            val payload = encode(attempts)
            val tmp = File(parent, file.name + ".tmp")
            tmp.writeText(payload)
            if (!tmp.renameTo(file)) {
                file.writeText(payload)
                tmp.delete()
            }
        } catch (_: Throwable) {
            // 记录失败不影响配对与投屏
        }
    }

    private fun backup(raw: String) {
        try {
            val dir = File(file.parentFile, "backup")
            dir.mkdirs()
            File(dir, "access-records.v1.bak").writeText(raw)
        } catch (_: Throwable) {
        }
    }

    private fun quarantine() {
        try {
            val target = File(file.parentFile, "access-records.corrupt-${System.currentTimeMillis()}.json")
            file.renameTo(target)
        } catch (_: Throwable) {
        }
    }

    companion object {
        const val SCHEMA_VERSION = 1
        const val MAX_RECORDS = 1000
        const val MAX_AGE_MS = 90L * 24 * 60 * 60 * 1000
        const val MAX_BYTES = 200L * 1024
        private const val EXPORT_EMPTY = "{\"schemaVersion\":1,\"attempts\":[]}"

        fun parseAttempts(array: JSONArray?): List<ConnectionAttempt> {
            if (array == null) return emptyList()
            val result = ArrayList<ConnectionAttempt>(array.length())
            for (i in 0 until array.length()) {
                val obj = array.optJSONObject(i) ?: continue
                result.add(ConnectionAttempt.fromJson(obj))
            }
            return result
        }

        /** 新到旧排序、90 天 / 1000 条上限裁剪（不触碰其他文件） */
        fun prune(
            attempts: List<ConnectionAttempt>,
            now: Long,
            maxRecords: Int = MAX_RECORDS,
            maxAgeMs: Long = MAX_AGE_MS
        ): List<ConnectionAttempt> {
            val cutoff = now - maxAgeMs
            return attempts
                .filter { it.startedAt <= 0L || it.startedAt >= cutoff }
                .sortedByDescending { it.startedAt }
                .take(maxRecords)
        }

        fun encode(attempts: List<ConnectionAttempt>): String {
            var list = attempts
            while (list.size > 1 && JSONObject().put("schemaVersion", SCHEMA_VERSION)
                    .put("attempts", toArray(list)).toString().toByteArray().size > MAX_BYTES
            ) {
                list = list.dropLast(1)
            }
            return JSONObject()
                .put("schemaVersion", SCHEMA_VERSION)
                .put("attempts", toArray(list))
                .toString()
        }

        private fun toArray(attempts: List<ConnectionAttempt>): JSONArray {
            val arr = JSONArray()
            attempts.forEach { arr.put(it.toJson()) }
            return arr
        }
    }
}
