package tech.fengli.app.diag

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

/**
 * 诊断包 ZIP 的组装与回读校验（协议 §6.1）。
 *
 * 结构（三端一致）：
 * ```
 * fengli-diag-<platform>-<yyyyMMdd-HHmmss>.zip
 * └─ fengli-diag/
 *    ├─ manifest.json / README.txt / summary.txt / system.json / network.json
 *    ├─ pairing.json / sessions.json / quality.json / config.json
 *    ├─ logs/… / crash/crash-index.json
 *    └─ checksums.sha256
 * ```
 * 约束：单包 ≤ 20 MB；生成后立刻回读校验（大小 + sha256），失败删除临时文件，**不产出半成品**。
 * 本对象不依赖 Android 运行时，便于 JVM 单元测试覆盖。
 */
object DiagPackage {
    const val SCHEMA_VERSION = 1
    const val ROOT = "fengli-diag"
    const val MAX_PACKAGE_BYTES = 20L * 1024 * 1024
    const val MAX_LOG_TAIL_BYTES = 4L * 1024 * 1024
    const val MAX_CONTENT_BYTES = 4L * 1024 * 1024

    data class Entry(val path: String, val bytes: ByteArray)

    fun sha256(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun zipPath(relative: String): String = "$ROOT/${relative.trimStart('/')}"

    /**
     * 生成诊断包。`entries` 为相对路径（如 `system.json`、`logs/cast-log.txt`）。
     * `manifest` 由调用方填充平台/版本/脱敏档位，本方法补充 schemaVersion/fileCount/files。
     */
    fun build(target: File, entries: List<Entry>, manifest: JSONObject): File {
        require(entries.isNotEmpty()) { "诊断包内容为空" }
        val seen = HashSet<String>()
        entries.forEach {
            require(it.path.isNotBlank()) { "诊断包路径为空" }
            require(!it.path.startsWith("/") && !it.path.contains("..")) { "非法诊断包路径：${it.path}" }
            require(seen.add(it.path)) { "重复的诊断包文件：${it.path}" }
            require(it.bytes.size <= MAX_CONTENT_BYTES) { "单个文件超过 4 MB：${it.path}" }
        }
        val total = entries.sumOf { it.bytes.size.toLong() }
        require(total <= MAX_PACKAGE_BYTES) { "诊断包超过 20 MB 上限" }

        val filesArray = JSONArray()
        val checksums = StringBuilder()
        entries.sortedBy { it.path }.forEach { entry ->
            val digest = sha256(entry.bytes)
            filesArray.put(
                JSONObject()
                    .put("path", zipPath(entry.path))
                    .put("size", entry.bytes.size)
                    .put("sha256", digest)
            )
            checksums.append(digest).append("  ").append(zipPath(entry.path)).append('\n')
        }
        val fullManifest = JSONObject(manifest.toString())
            .put("schemaVersion", SCHEMA_VERSION)
            .put("fileCount", entries.size)
            .put("files", filesArray)
            .put("limits", JSONObject().put("maxBytes", MAX_PACKAGE_BYTES).put("logTail", MAX_LOG_TAIL_BYTES))

        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, target.name + ".tmp")
        try {
            ZipOutputStream(tmp.outputStream().buffered()).use { zip ->
                fun put(path: String, bytes: ByteArray) {
                    zip.putNextEntry(ZipEntry(path))
                    zip.write(bytes)
                    zip.closeEntry()
                }
                entries.sortedBy { it.path }.forEach { put(zipPath(it.path), it.bytes) }
                put("$ROOT/manifest.json", fullManifest.toString().toByteArray(Charsets.UTF_8))
                put("$ROOT/checksums.sha256", checksums.toString().toByteArray(Charsets.UTF_8))
            }
            if (tmp.length() > MAX_PACKAGE_BYTES) throw IllegalStateException("诊断包超过 20 MB 上限")
            val errors = verify(tmp)
            if (errors.isNotEmpty()) throw IllegalStateException("诊断包回读校验失败：" + errors.joinToString("；"))
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            return target
        } catch (e: Throwable) {
            tmp.delete()
            target.delete()
            throw e
        }
    }

    fun verify(zip: File): List<String> {
        val errors = ArrayList<String>()
        if (!zip.isFile || zip.length() == 0L) return listOf("诊断包不存在或为空")
        if (zip.length() > MAX_PACKAGE_BYTES) errors.add("诊断包超过 20 MB 上限")
        try {
            ZipFile(zip).use { zf ->
                val manifestEntry = zf.getEntry("$ROOT/manifest.json")
                    ?: return listOf("缺少 manifest.json")
                val manifest = JSONObject(zf.getInputStream(manifestEntry).readBytes().toString(Charsets.UTF_8))
                val files = manifest.optJSONArray("files") ?: return listOf("manifest 缺少 files 清单")
                val listed = HashSet<String>()
                for (i in 0 until files.length()) {
                    val item = files.optJSONObject(i) ?: continue
                    val path = item.optString("path")
                    listed.add(path)
                    val entry = zf.getEntry(path)
                    if (entry == null) {
                        errors.add("缺少文件 $path")
                        continue
                    }
                    val bytes = zf.getInputStream(entry).readBytes()
                    if (bytes.size.toLong() != item.optLong("size", -1)) {
                        errors.add("大小不一致 $path")
                    }
                    if (sha256(bytes) != item.optString("sha256")) {
                        errors.add("sha256 不一致 $path")
                    }
                }
                val checksumEntry = zf.getEntry("$ROOT/checksums.sha256")
                    ?: return errors + "缺少 checksums.sha256"
                val lines = zf.getInputStream(checksumEntry).readBytes()
                    .toString(Charsets.UTF_8).lines().filter { it.isNotBlank() }
                val checksumPaths = HashSet<String>()
                lines.forEach { line ->
                    val parts = line.trim().split(Regex("\\s+"), limit = 2)
                    if (parts.size == 2) {
                        checksumPaths.add(parts[1])
                        val entry = zf.getEntry(parts[1])
                        if (entry == null) {
                            errors.add("checksums 引用了不存在的文件 ${parts[1]}")
                        } else {
                            val bytes = zf.getInputStream(entry).readBytes()
                            if (sha256(bytes) != parts[0]) errors.add("checksums 不匹配 ${parts[1]}")
                        }
                    } else {
                        errors.add("checksums 行格式错误：$line")
                    }
                }
                val missingInChecksums = listed - checksumPaths
                if (missingInChecksums.isNotEmpty()) {
                    errors.add("checksums 未覆盖：" + missingInChecksums.joinToString(","))
                }
            }
        } catch (e: Throwable) {
            errors.add("ZIP 解析失败：${e.javaClass.simpleName}")
        }
        return errors
    }

    fun readEntry(zip: File, path: String): ByteArray? = try {
        ZipFile(zip).use { zf ->
            val entry = zf.getEntry(zipPath(path)) ?: zf.getEntry(path)
            entry?.let { zf.getInputStream(it).readBytes() }
        }
    } catch (_: Throwable) {
        null
    }

    fun readManifest(zip: File): JSONObject? {
        val bytes = readEntry(zip, "manifest.json") ?: return null
        return runCatching { JSONObject(bytes.toString(Charsets.UTF_8)) }.getOrNull()
    }
}
