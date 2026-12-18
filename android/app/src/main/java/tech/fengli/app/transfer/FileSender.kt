package tech.fengli.app.transfer

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.crypto.FengliCrypto
import tech.fengli.app.net.Proto
import tech.fengli.app.session.TransferDirection
import tech.fengli.app.session.TransferStatus
import tech.fengli.app.session.TransferUi
import java.io.BufferedOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class FileSender(
    private val context: Context,
    private val scope: CoroutineScope,
    private val localDeviceId: () -> String,
    private val sendControl: (JSONObject) -> Boolean,
    private val onUpdate: (TransferUi) -> Unit,
    private val onNotice: (String) -> Unit
) {
    private class OutFile(
        val idx: Int,
        val uri: Uri,
        val name: String,
        val size: Long,
        val mime: String?,
        val relPath: String
    )

    private class OutTask(
        val taskId: String,
        val host: String,
        val port: Int,
        val key: ByteArray,
        val files: List<OutFile>,
        val totalSize: Long,
        val title: String
    ) {
        @Volatile var canceled = false
        @Volatile var socket: Socket? = null
        @Volatile var acceptWaiter: CompletableDeferred<JSONObject>? = null
        @Volatile var verifiedWaiter: CompletableDeferred<JSONObject>? = null
        var transferred = 0L
        var lastBytes = 0L
        var lastAt = System.currentTimeMillis()
    }

    private val out = ConcurrentHashMap<String, OutTask>()

    fun sendFiles(host: String, port: Int, sessionKey: ByteArray, sessionId: String, uris: List<Uri>): String {
        val taskId = UUID.randomUUID().toString()
        scope.launch(Dispatchers.IO) {
            val files = resolveFiles(uris)
            if (files.isEmpty()) {
                onNotice("没有可发送的文件。")
                return@launch
            }
            val totalSize = files.sumOf { it.size }
            if (totalSize <= 0 && files.all { it.size == 0L }) {
                onNotice("文件内容为空。")
                return@launch
            }
            val key = FengliCrypto.deriveFileKey(sessionKey, sessionId, taskId)
            val title = if (files.size == 1) files.first().name else "${files.first().name} 等 ${files.size} 项"
            val task = OutTask(taskId, host, port, key, files, totalSize, title)
            out[taskId] = task
            runTask(task)
        }
        return taskId
    }

    private fun resolveFiles(uris: List<Uri>): List<OutFile> {
        val result = mutableListOf<OutFile>()
        for (uri in uris) {
            val meta = resolveMeta(uri)
            if (meta == null) {
                onNotice("无法读取文件信息：$uri")
                continue
            }
            if (meta.size > Proto.MAX_FILE_SIZE) {
                onNotice("文件「${meta.name}」超过 20 GB 上限，已跳过。")
                continue
            }
            result.add(
                OutFile(
                    idx = result.size,
                    uri = uri,
                    name = meta.name,
                    size = meta.size,
                    mime = meta.mime,
                    relPath = meta.name
                )
            )
        }
        return result
    }

    private class Meta(val name: String, val size: Long, val mime: String?)

    private fun resolveMeta(uri: Uri): Meta? {
        var name: String? = null
        var size = -1L
        try {
            context.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null
            )?.use { c ->
                if (c.moveToFirst()) {
                    name = c.getString(0)
                    if (!c.isNull(1)) size = c.getLong(1)
                }
            }
        } catch (_: Exception) {
        }
        if (size < 0) {
            try {
                context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                    if (afd.length >= 0) size = afd.length
                }
            } catch (_: Exception) {
            }
        }
        if (size < 0) return null
        val resolvedName = (name?.takeIf { it.isNotBlank() } ?: uri.lastPathSegment ?: "file").substringAfterLast('/')
        val mime = try {
            context.contentResolver.getType(uri)
        } catch (_: Exception) {
            null
        }
        return Meta(resolvedName, size, mime)
    }

    private suspend fun runTask(task: OutTask) {
        task.canceled = false
        task.transferred = 0
        task.lastBytes = 0
        task.lastAt = System.currentTimeMillis()
        onUpdate(ui(task, TransferStatus.WAITING, 0, 0))

        val accept = CompletableDeferred<JSONObject>()
        task.acceptWaiter = accept
        val offer = JSONObject()
            .put("t", "file.offer")
            .put("taskId", task.taskId)
            .put("totalSize", task.totalSize)
        val arr = JSONArray()
        task.files.forEach { f ->
            arr.put(
                JSONObject()
                    .put("idx", f.idx)
                    .put("name", f.name)
                    .put("size", f.size)
                    .put("mime", f.mime ?: "application/octet-stream")
                    .put("relPath", f.relPath)
            )
        }
        offer.put("files", arr)
        if (!sendControl(offer)) {
            fail(task, "电脑尚未连接，无法发送。")
            return
        }
        val acceptMsg = withTimeoutOrNull(60_000) { accept.await() }
        if (acceptMsg == null) {
            fail(task, "对方未响应接收请求。")
            return
        }
        if (!acceptMsg.optBoolean("ok")) {
            fail(task, acceptMsg.optString("message", "对方拒绝了接收。"))
            return
        }
        val skip = HashMap<Int, Set<Long>>()
        acceptMsg.optJSONArray("files")?.let { fArr ->
            for (i in 0 until fArr.length()) {
                val o = fArr.optJSONObject(i) ?: continue
                val idx = o.optInt("idx")
                val set = mutableSetOf<Long>()
                o.optJSONArray("chunks")?.let { cArr ->
                    for (j in 0 until cArr.length()) set.add(cArr.getLong(j))
                }
                skip[idx] = set
            }
        }
        onUpdate(ui(task, TransferStatus.ACTIVE, task.transferred, 0))
        var socket: Socket? = null
        try {
            socket = Socket()
            socket.connect(InetSocketAddress(task.host, task.port), 10_000)
            socket.soTimeout = 30_000
            task.socket = socket
            val output = BufferedOutputStream(socket.getOutputStream(), 256 * 1024)
            output.write(
                (JSONObject()
                    .put("t", "file.data")
                    .put("taskId", task.taskId)
                    .put("deviceId", localDeviceId())
                    .put("proto", 1)
                    .toString() + "\n").toByteArray(Charsets.UTF_8)
            )
            output.flush()
            val hashes = JSONArray()
            for (file in task.files) {
                if (task.canceled) throw IOException("已取消")
                val skipSet = skip[file.idx] ?: emptySet()
                val digest = MessageDigest.getInstance("SHA-256")
                val input = context.contentResolver.openInputStream(file.uri)
                    ?: throw IOException("无法读取「${file.name}」")
                input.use { stream ->
                    val buf = ByteArray(Proto.CHUNK)
                    var offset = 0L
                    while (offset < file.size) {
                        if (task.canceled) throw IOException("已取消")
                        val want = minOf(Proto.CHUNK.toLong(), file.size - offset).toInt()
                        var read = 0
                        while (read < want) {
                            val n = stream.read(buf, read, want - read)
                            if (n < 0) break
                            read += n
                        }
                        if (read <= 0) break
                        digest.update(buf, 0, read)
                        val chunkIdx = offset / Proto.CHUNK
                        if (!skipSet.contains(chunkIdx)) {
                            val plain = ByteArray(12 + read)
                            writeInt32(plain, 0, file.idx)
                            writeInt64(plain, 4, offset)
                            System.arraycopy(buf, 0, plain, 12, read)
                            output.write(FengliCrypto.sealFrame(task.key, plain))
                        }
                        offset += read
                        task.transferred += read
                        val now = System.currentTimeMillis()
                        if (now - task.lastAt >= 400) {
                            val speed = ((task.transferred - task.lastBytes) * 1000 / (now - task.lastAt).coerceAtLeast(1))
                            task.lastBytes = task.transferred
                            task.lastAt = now
                            onUpdate(ui(task, TransferStatus.ACTIVE, task.transferred, speed))
                        }
                    }
                }
                hashes.put(
                    JSONObject()
                        .put("idx", file.idx)
                        .put("sha256", digest.digest().joinToString("") { "%02x".format(it) })
                )
            }
            output.flush()
            try {
                socket.shutdownOutput()
            } catch (_: Exception) {
            }
            val verified = CompletableDeferred<JSONObject>()
            task.verifiedWaiter = verified
            if (!sendControl(JSONObject().put("t", "file.finish").put("taskId", task.taskId).put("shas", hashes))) {
                fail(task, "与电脑的连接已断开。")
                return
            }
            val verifiedMsg = withTimeoutOrNull(60_000) { verified.await() }
            if (verifiedMsg == null) {
                fail(task, "等待接收方校验超时。")
                return
            }
            if (verifiedMsg.optBoolean("ok")) {
                task.transferred = task.totalSize
                out.remove(task.taskId)
                onUpdate(ui(task, TransferStatus.DONE, task.totalSize, 0))
                onNotice("已发送 ${task.title}")
            } else {
                fail(task, verifiedMsg.optString("message", "校验失败，可点击重试续传。"))
            }
        } catch (e: Exception) {
            if (task.canceled) {
                out.remove(task.taskId)
                onUpdate(ui(task, TransferStatus.CANCELED, task.transferred, 0, "已取消"))
            } else {
                // 保留任务以便重试续传
                fail(task, e.message ?: "传输失败，可点击重试续传。")
            }
        } finally {
            task.socket = null
            try {
                socket?.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun ui(task: OutTask, status: TransferStatus, transferred: Long, speed: Long, message: String? = null) =
        TransferUi(
            taskId = task.taskId,
            direction = TransferDirection.OUT,
            title = task.title,
            fileCount = task.files.size,
            totalSize = task.totalSize,
            transferred = transferred,
            speed = speed,
            status = status,
            message = message
        )

    private fun fail(task: OutTask, message: String) {
        if (task.canceled) return
        onUpdate(ui(task, TransferStatus.FAILED, task.transferred, 0, message))
    }

    fun handleAccept(msg: JSONObject) {
        val taskId = msg.optString("taskId")
        val task = out[taskId] ?: return
        task.acceptWaiter?.let { if (!it.isCompleted) it.complete(msg) }
    }

    fun hasTask(taskId: String): Boolean = out.containsKey(taskId)

    fun handleVerified(msg: JSONObject) {
        val taskId = msg.optString("taskId")
        val task = out[taskId] ?: return
        task.verifiedWaiter?.let { if (!it.isCompleted) it.complete(msg) }
    }

    fun handleProgress(msg: JSONObject) {
        val taskId = msg.optString("taskId")
        val task = out[taskId] ?: return
        if (task.canceled) return
        val received = msg.optLong("received", 0)
        val speed = msg.optLong("speed", 0)
        onUpdate(ui(task, TransferStatus.ACTIVE, received, speed))
    }

    fun handleCancel(msg: JSONObject) {
        val taskId = msg.optString("taskId")
        val task = out[taskId] ?: return
        task.canceled = true
        try {
            task.socket?.close()
        } catch (_: Exception) {
        }
        task.acceptWaiter?.let {
            if (!it.isCompleted) it.complete(JSONObject().put("ok", false).put("message", "对方取消"))
        }
        out.remove(taskId)
        onUpdate(ui(task, TransferStatus.CANCELED, task.transferred, 0, msg.optString("reason", "对方取消")))
    }

    fun cancel(taskId: String) {
        val task = out.remove(taskId) ?: return
        task.canceled = true
        try {
            task.socket?.close()
        } catch (_: Exception) {
        }
        task.acceptWaiter?.let {
            if (!it.isCompleted) it.complete(JSONObject().put("ok", false).put("message", "已取消"))
        }
        sendControl(
            JSONObject().put("t", "file.cancel").put("taskId", taskId).put("reason", "对方取消发送")
        )
        onUpdate(ui(task, TransferStatus.CANCELED, task.transferred, 0, "已取消"))
    }

    fun retry(taskId: String) {
        val task = out[taskId] ?: return
        task.canceled = false
        scope.launch(Dispatchers.IO) {
            runTask(task)
        }
    }

    /** 连接断开：中止所有进行中的发送，保留任务以便重连后重试 */
    fun failAll(reason: String) {
        out.values.forEach { task ->
            task.acceptWaiter?.let {
                if (!it.isCompleted) it.complete(JSONObject().put("ok", false).put("message", reason))
            }
            task.verifiedWaiter?.let {
                if (!it.isCompleted) it.complete(JSONObject().put("ok", false).put("message", reason))
            }
            try {
                task.socket?.close()
            } catch (_: Exception) {
            }
            fail(task, reason)
        }
    }

    private fun writeInt32(buf: ByteArray, off: Int, value: Int) {
        buf[off] = ((value ushr 24) and 0xff).toByte()
        buf[off + 1] = ((value ushr 16) and 0xff).toByte()
        buf[off + 2] = ((value ushr 8) and 0xff).toByte()
        buf[off + 3] = (value and 0xff).toByte()
    }

    private fun writeInt64(buf: ByteArray, off: Int, value: Long) {
        for (i in 0 until 8) {
            buf[off + i] = ((value ushr (56 - 8 * i)) and 0xff).toByte()
        }
    }
}
