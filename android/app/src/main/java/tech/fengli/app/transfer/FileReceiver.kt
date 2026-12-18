package tech.fengli.app.transfer

import android.content.ContentValues
import android.content.Context
import android.os.Environment
import android.provider.MediaStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.crypto.FengliCrypto
import tech.fengli.app.net.Proto
import tech.fengli.app.session.OfferFile
import tech.fengli.app.session.TransferDirection
import tech.fengli.app.session.TransferStatus
import tech.fengli.app.session.TransferUi
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

class FileReceiver(
    private val context: Context,
    private val scope: CoroutineScope,
    private val onUpdate: (TransferUi) -> Unit,
    private val onNotice: (String) -> Unit
) {
    private class InFile(
        val meta: OfferFile,
        val part: File,
        val metaFile: File,
        val chunks: MutableSet<Long>,
        val size: Long
    ) {
        var raf: RandomAccessFile? = null
        var received: Long = 0
        var finalized: Boolean = false
    }

    private class InTask(
        val taskId: String,
        val deviceId: String,
        val deviceName: String,
        val title: String,
        val files: List<InFile>,
        val key: ByteArray,
        val totalSize: Long
    ) {
        @Volatile var socketDone = false
        @Volatile var canceled = false
        @Volatile var finishRequested = false
        var lastBytes = 0L
        var lastAt = System.currentTimeMillis()
        var lastPersist = 0L
        var socket: Socket? = null
    }

    private val tasks = ConcurrentHashMap<String, InTask>()
    private var server: ServerSocket? = null
    private var acceptThread: Thread? = null
    @Volatile private var running = false

    private val partDir = File(context.filesDir, "incoming").apply { mkdirs() }

    fun start() {
        if (running) return
        running = true
        acceptThread = Thread {
            try {
                val ss = ServerSocket(Proto.ANDROID_DATA_PORT)
                server = ss
                while (running) {
                    val socket = ss.accept()
                    Thread { handleSocket(socket) }.also { it.isDaemon = true; it.start() }
                }
            } catch (_: Exception) {
            }
        }.also { it.isDaemon = true; it.start() }
    }

    fun stop() {
        running = false
        try {
            server?.close()
        } catch (_: Exception) {
        }
        server = null
        acceptThread?.interrupt()
        acceptThread = null
        tasks.values.forEach { t ->
            t.files.forEach { f ->
                try {
                    f.raf?.close()
                } catch (_: Exception) {
                }
            }
            try {
                t.socket?.close()
            } catch (_: Exception) {
            }
        }
        tasks.clear()
    }

    private fun storageKey(deviceId: String, name: String, size: Long): String =
        FengliCrypto.sha256Hex("$deviceId|$name|$size".toByteArray()).take(24)

    private fun loadChunks(metaFile: File, totalChunks: Int): MutableSet<Long> {
        if (!metaFile.exists()) return mutableSetOf()
        return try {
            val obj = JSONObject(metaFile.readText())
            val arr = obj.optJSONArray("chunks") ?: return mutableSetOf()
            val set = mutableSetOf<Long>()
            for (i in 0 until arr.length()) {
                val c = arr.getLong(i)
                if (c in 0 until totalChunks) set.add(c)
            }
            set
        } catch (_: Exception) {
            mutableSetOf()
        }
    }

    private fun saveChunks(metaFile: File, chunks: Set<Long>) {
        try {
            val arr = JSONArray()
            chunks.sorted().forEach { arr.put(it) }
            metaFile.writeText(JSONObject().put("chunks", arr).toString())
        } catch (_: Exception) {
        }
    }

    /** 预接收：返回每个文件已有的分片，供 file.accept 使用 */
    fun prepare(
        taskId: String,
        deviceId: String,
        deviceName: String,
        files: List<OfferFile>,
        sessionKey: ByteArray,
        sessionId: String
    ): Map<Int, List<Long>> {
        val key = FengliCrypto.deriveFileKey(sessionKey, sessionId, taskId)
        val inFiles = files.map { meta ->
            val totalChunks = if (meta.size <= 0) 1 else ((meta.size + Proto.CHUNK - 1) / Proto.CHUNK).toInt()
            val sk = storageKey(deviceId, meta.name, meta.size)
            val part = File(partDir, "$sk.part")
            val metaFile = File(partDir, "$sk.json")
            if (!part.exists()) part.writeBytes(ByteArray(0))
            val chunks = loadChunks(metaFile, totalChunks)
            var received = 0L
            chunks.forEach { c ->
                received += if (c == (totalChunks - 1).toLong()) {
                    meta.size - c * Proto.CHUNK
                } else {
                    Proto.CHUNK.toLong()
                }
            }
            InFile(meta, part, metaFile, chunks, meta.size).also { it.received = received.coerceAtMost(meta.size) }
        }
        val title = if (files.size == 1) files.first().name else "${files.first().name} 等 ${files.size} 项"
        tasks[taskId] = InTask(
            taskId,
            deviceId,
            deviceName,
            title,
            inFiles,
            key,
            files.sumOf { it.size }
        )
        onUpdate(
            TransferUi(
                taskId = taskId,
                direction = TransferDirection.IN,
                title = title,
                fileCount = files.size,
                totalSize = files.sumOf { it.size },
                transferred = inFiles.sumOf { it.received },
                status = TransferStatus.ACTIVE
            )
        )
        return inFiles.associate { f -> f.meta.idx to f.chunks.sorted() }
    }

    fun acceptFrame(taskId: String, chunks: Map<Int, List<Long>>): JSONObject {
        val arr = JSONArray()
        chunks.forEach { (idx, list) ->
            val chunkArr = JSONArray()
            list.forEach { chunkArr.put(it) }
            arr.put(JSONObject().put("idx", idx).put("chunks", chunkArr))
        }
        return JSONObject().put("t", "file.accept").put("taskId", taskId).put("ok", true).put("files", arr)
    }

    private fun handleSocket(socket: Socket) {
        try {
            socket.soTimeout = 30_000
            val input = socket.getInputStream()
            val header = readHeaderLine(input) ?: return socket.close()
            val obj = try {
                JSONObject(header)
            } catch (_: Exception) {
                return socket.close()
            }
            if (obj.optString("t") != "file.data") return socket.close()
            val taskId = obj.optString("taskId")
            val task = tasks[taskId] ?: return socket.close()
            task.socket = socket
            socket.soTimeout = 0
            val rafs = HashMap<Int, RandomAccessFile>()
            try {
                while (true) {
                    val lenBuf = readFully(input, 4) ?: break
                    val len = ByteBuffer.wrap(lenBuf).order(ByteOrder.BIG_ENDIAN).int
                    if (len < 17 || len > 8 * 1024 * 1024) break
                    val nonce = readFully(input, 12) ?: break
                    val body = readFully(input, len) ?: break
                    val plain = FengliCrypto.openFrame(task.key, nonce, body)
                    if (plain.size < 12) continue
                    val idx = ByteBuffer.wrap(plain, 0, 4).order(ByteOrder.BIG_ENDIAN).int
                    val offset = ByteBuffer.wrap(plain, 4, 8).order(ByteOrder.BIG_ENDIAN).long
                    val dataLen = plain.size - 12
                    val file = task.files.firstOrNull { it.meta.idx == idx } ?: continue
                    if (offset < 0 || offset + dataLen > file.size) continue
                    var raf = rafs[idx]
                    if (raf == null) {
                        raf = RandomAccessFile(file.part, "rw")
                        rafs[idx] = raf
                        file.raf = raf
                    }
                    raf.seek(offset)
                    raf.write(plain, 12, dataLen)
                    val chunkIdx = offset / Proto.CHUNK
                    if (file.chunks.add(chunkIdx)) {
                        file.received += dataLen
                    }
                    progress(task)
                }
            } finally {
                rafs.values.forEach {
                    try {
                        it.close()
                    } catch (_: Exception) {
                    }
                }
                task.files.forEach { it.raf = null }
                task.socketDone = true
                if (!task.finishRequested && !task.canceled) {
                    // 发送端通常在半关闭后立即发 file.finish，稍等避免误报失败
                    val deadline = System.currentTimeMillis() + 4000
                    while (System.currentTimeMillis() < deadline &&
                        !task.finishRequested && !task.canceled
                    ) {
                        Thread.sleep(100)
                    }
                }
                try {
                    socket.close()
                } catch (_: Exception) {
                }
                if (!task.finishRequested && !task.canceled) {
                    fail(task, "网络中断，文件已保留，可重新发送续传。")
                }
            }
        } catch (_: Exception) {
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun progress(task: InTask) {
        val now = System.currentTimeMillis()
        val received = task.files.sumOf { it.received }
        if (now - task.lastPersist >= 2000) {
            task.lastPersist = now
            task.files.forEach { f -> saveChunks(f.metaFile, f.chunks) }
        }
        val current = tasks[task.taskId] ?: task
        onUpdate(
            TransferUi(
                taskId = task.taskId,
                direction = TransferDirection.IN,
                title = task.title,
                fileCount = task.files.size,
                totalSize = task.totalSize,
                transferred = received,
                speed = if (now - task.lastAt >= 500) {
                    val speed = ((received - task.lastBytes) * 1000 / (now - task.lastAt).coerceAtLeast(1))
                    task.lastBytes = received
                    task.lastAt = now
                    speed
                } else {
                    0
                },
                status = if (current.canceled) TransferStatus.CANCELED else TransferStatus.ACTIVE
            )
        )
    }

    private fun fail(task: InTask, message: String) {
        if (task.canceled) return
        task.files.forEach { f ->
            saveChunks(f.metaFile, f.chunks)
            try {
                f.raf?.close()
            } catch (_: Exception) {
            }
            f.raf = null
        }
        onUpdate(
            TransferUi(
                taskId = task.taskId,
                direction = TransferDirection.IN,
                title = task.title,
                fileCount = task.files.size,
                totalSize = task.totalSize,
                transferred = task.files.sumOf { it.received },
                status = TransferStatus.FAILED,
                message = message
            )
        )
    }

    /** 处理 file.finish：校验 SHA-256 后写入系统下载目录 */
    fun finish(taskId: String, shas: Map<Int, String>, respond: (JSONObject) -> Unit) {
        val task = tasks[taskId]
        if (task == null) {
            respond(JSONObject().put("t", "file.verified").put("taskId", taskId).put("ok", false).put("message", "任务不存在"))
            return
        }
        task.finishRequested = true
        scope.launch(Dispatchers.IO) {
            val deadline = System.currentTimeMillis() + 20_000
            while (System.currentTimeMillis() < deadline) {
                val complete = task.files.all { it.received >= it.size }
                if (complete) break
                Thread.sleep(120)
            }
            var ok = true
            var message = ""
            for (f in task.files) {
                val expected = shas[f.meta.idx]
                if (expected != null) {
                    val actual = try {
                        f.part.inputStream().use { FengliCrypto.sha256Hex(it) }
                    } catch (_: Exception) {
                        ok = false
                        message = "读取临时文件失败。"
                        break
                    }
                    if (!actual.equals(expected, ignoreCase = true)) {
                        ok = false
                        message = "文件「${f.meta.name}」校验失败，可重试续传。"
                        break
                    }
                }
                if (f.received < f.size) {
                    ok = false
                    message = "文件「${f.meta.name}」传输不完整。"
                    break
                }
            }
            if (ok) {
                for (f in task.files) {
                    try {
                        finalizeToDownloads(f)
                    } catch (e: Exception) {
                        ok = false
                        message = "保存到下载目录失败：${e.message}"
                        break
                    }
                }
            }
            if (ok) {
                task.files.forEach {
                    it.metaFile.delete()
                    it.part.delete()
                }
                tasks.remove(taskId)
                onUpdate(
                    TransferUi(
                        taskId = task.taskId,
                        direction = TransferDirection.IN,
                        title = task.title,
                        fileCount = task.files.size,
                        totalSize = task.totalSize,
                        transferred = task.totalSize,
                        status = TransferStatus.DONE
                    )
                )
                onNotice("已保存 ${task.title} 到下载/枫连接收")
                respond(JSONObject().put("t", "file.verified").put("taskId", taskId).put("ok", true))
            } else {
                fail(task, message)
                respond(
                    JSONObject().put("t", "file.verified").put("taskId", taskId).put("ok", false)
                        .put("message", message)
                )
            }
        }
    }

    private fun sanitizeName(raw: String): String {
        var name = raw.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().trim('.')
        if (name.isEmpty()) name = "file"
        if (name.length > 120) {
            val ext = name.substringAfterLast('.', "")
            val suffix = if (ext.isNotEmpty()) ".$ext" else ""
            name = name.take(120 - suffix.length) + suffix
        }
        return name
    }

    private fun finalizeToDownloads(f: InFile) {
        val rel = f.meta.relPath ?: f.meta.name
        val sub = rel.substringBeforeLast('/', "")
            .split('/')
            .filter { it.isNotBlank() && it != ".." }
            .take(8)
            .joinToString("/") { sanitizeName(it) }
        val relativePath = Environment.DIRECTORY_DOWNLOADS + "/枫连接收" +
            if (sub.isNotEmpty()) "/$sub" else ""
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, sanitizeName(f.meta.name))
            put(MediaStore.Downloads.MIME_TYPE, f.meta.mime ?: "application/octet-stream")
            put(MediaStore.Downloads.RELATIVE_PATH, relativePath)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IllegalStateException("无法创建下载条目")
        try {
            f.part.inputStream().use { input ->
                resolver.openOutputStream(uri)?.use { output ->
                    input.copyTo(output, 256 * 1024)
                } ?: throw IllegalStateException("无法写入下载条目")
            }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
        } catch (e: Exception) {
            try {
                resolver.delete(uri, null, null)
            } catch (_: Exception) {
            }
            throw e
        }
    }

    fun cancel(taskId: String) {
        val task = tasks.remove(taskId) ?: return
        task.canceled = true
        try {
            task.socket?.close()
        } catch (_: Exception) {
        }
        task.files.forEach {
            it.metaFile.delete()
            it.part.delete()
        }
        onUpdate(
            TransferUi(
                taskId = task.taskId,
                direction = TransferDirection.IN,
                title = task.title,
                fileCount = task.files.size,
                totalSize = task.totalSize,
                transferred = task.files.sumOf { it.received },
                status = TransferStatus.CANCELED,
                message = "已取消"
            )
        )
    }

    /** 连接断开：所有进行中的接收标记失败，临时分片保留以便续传 */
    fun failAll(message: String) {
        tasks.values.forEach { task ->
            try {
                task.socket?.close()
            } catch (_: Exception) {
            }
            fail(task, message)
        }
    }

    private fun readHeaderLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (sb.length < 4096) {
            val b = input.read()
            if (b < 0) return null
            if (b == '\n'.code) return sb.toString()
            sb.append(b.toChar())
        }
        return null
    }

    private fun readFully(input: InputStream, len: Int): ByteArray? {
        val buf = ByteArray(len)
        var off = 0
        while (off < len) {
            val n = input.read(buf, off, len - off)
            if (n < 0) return null
            off += n
        }
        return buf
    }
}
