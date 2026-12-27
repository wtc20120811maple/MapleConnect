package tech.fengli.app.net

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.Diag
import tech.fengli.app.crypto.FengliCrypto
import tech.fengli.app.crypto.IdentityStore
import tech.fengli.app.crypto.PeerTrustPolicy
import tech.fengli.app.crypto.TrustDecision
import tech.fengli.app.crypto.TrustFlow
import tech.fengli.app.crypto.TrustRejectReason
import tech.fengli.app.crypto.TrustedPeerStore
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class PcSession(
    val host: String,
    val port: Int,
    val deviceId: String,
    val name: String,
    val publicKey: String,
    val sessionId: String,
    val sessionKey: ByteArray,
    val dataPort: Int,
    val trusted: Boolean,
    /** 电脑声明的能力（caps 协商），旧电脑为空 */
    val hostCaps: Set<String> = emptySet(),
    /** 本次会话授予本机的权限；缺失 session.perm 的旧电脑按 IMPLEMENTED 全权 */
    val perm: Set<Capability> = Capabilities.IMPLEMENTED.toSet(),
    val permRequested: Set<Capability> = perm,
    val grantId: String? = null,
    val codeId: String? = null,
    /** 电脑下发的权限提示（session.warn.message） */
    val permWarn: String? = null,
    /** 连接耗时：connect() → session ready（毫秒） */
    val connectMs: Long = 0L
)

class ControlClient(
    private val identity: IdentityStore,
    private val deviceName: () -> String,
    private val version: String,
    /** 已配对电脑的公钥绑定存储：重连只读，新配对才允许写入 */
    private val trustStore: TrustedPeerStore,
    /** hello 自报网络信息（协议 §3.9）；失败返回 null */
    private val selfNet: () -> org.json.JSONObject? = { null },
    private val listener: Listener
) {
    interface Listener {
        fun onConnecting(host: String)
        fun onReady(pc: PcSession)
        fun onNeedCode(challenge: String)
        fun onPairError(message: String, reason: String? = null, detail: org.json.JSONObject? = null)
        /** 握手公钥信任校验失败（无绑定记录、公钥不一致或非请求配对），已断开连接 */
        fun onTrustRejected(message: String, expectedPublicKey: String?, actualPublicKey: String)
        fun onConnectFailed(message: String)
        fun onDisconnected(reason: String)
        fun onRtt(rttMs: Int)
        fun onMessage(msg: JSONObject)
        /** 电脑通过 perm.update 调整了本次会话权限（协议 §3.9） */
        fun onPermUpdate(msg: JSONObject) {}
    }

    private val http = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile private var ws: WebSocket? = null
    @Volatile private var eph: FengliCrypto.Ephemeral? = null
    @Volatile private var challenge: String? = null
    @Volatile private var pendingHost: String = ""
    @Volatile private var pendingPort: Int = Proto.CONTROL_PORT
    @Volatile private var sessionKey: ByteArray? = null
    @Volatile private var sessionId: String? = null
    @Volatile private var outSeq = 0
    @Volatile private var inSeq = -1
    @Volatile private var lastInbound = 0L
    @Volatile private var ready = false
    @Volatile private var closed = false
    @Volatile private var generation = 0
    /** 是否已真正发出 pair.request。只有发出后收到的 pair.result 才属于新配对流程 */
    @Volatile private var pairRequestSent = false
    /** 连接耗时打点（协议 §5.1「连接耗时」） */
    @Volatile private var connectStartedAt = 0L
    private val finished = AtomicBoolean(false)
    @Volatile private var suppressFailure = false
    private var pingThread: Thread? = null

    @Volatile
    var pc: PcSession? = null
        private set

    val isReady: Boolean get() = ready

    fun connect(host: String, port: Int) {
        closeQuietly()
        val myGen = ++generation
        closed = false
        finished.set(false)
        suppressFailure = false
        ready = false
        inSeq = -1
        outSeq = 0
        sessionKey = null
        sessionId = null
        pc = null
        challenge = null
        pairRequestSent = false
        pendingHost = host
        pendingPort = port
        connectStartedAt = System.currentTimeMillis()
        lastInbound = System.currentTimeMillis()
        listener.onConnecting(host)
        eph = FengliCrypto.generateEphemeral()
        val request = Request.Builder().url("ws://$host:$port").build()
        ws = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (myGen != generation) return
                sendHello(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (myGen != generation) return
                lastInbound = System.currentTimeMillis()
                handleText(webSocket, text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (myGen != generation) return
                finish(if (reason.isBlank()) "连接已断开" else reason)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (myGen != generation) return
                finish("连接失败：${t.message ?: "网络不可达，请检查双方是否在同一局域网"}")
            }
        })
        // 握手超时保护：连上但迟迟没有会话结果时给出可操作提示
        Thread {
            try {
                Thread.sleep(12_000)
            } catch (_: InterruptedException) {
                return@Thread
            }
            if (myGen == generation && !ready) {
                closeInternal("连接超时：请确认电脑端「枫连」已启动、双方在同一局域网，且 Windows 防火墙已允许枫连访问专用网络。")
            }
        }.also { it.isDaemon = true; it.start() }
    }

    private fun sendHello(socket: WebSocket) {
        val ephLocal = eph ?: return
        val ts = System.currentTimeMillis()
        val sig = identity.sign("fengli-hello|${identity.deviceId}|${ephLocal.publicB64}|$ts")
        // 协议 §3.9：新增可选字段 caps / client / net，旧电脑只取白名单字段，忽略未知字段
        val caps = JSONArray()
            .put("code-meta-v1")
            .put("perm-v1")
            .put("quality-v1")
            .put("diag-v1")
        val client = JSONObject()
            .put("os", "Android ${Build.VERSION.RELEASE}")
            .put("model", Build.MODEL ?: "Android")
            .put("appVersion", version)
        val hello = JSONObject()
            .put("t", "hello")
            .put("proto", 1)
            .put("deviceId", identity.deviceId)
            .put("name", deviceName())
            .put("platform", "android")
            .put("pub", identity.publicKeyB64)
            .put("eph", ephLocal.publicB64)
            .put("dataPort", Proto.ANDROID_DATA_PORT)
            .put("ts", ts)
            .put("sig", sig)
            .put("caps", caps)
            .put("client", client)
        // net 为自报字段，仅用于电脑端 UI 提示；失败时不发
        runCatching { selfNet() }.getOrNull()?.let { hello.put("net", it) }
        socket.send(hello.toString())
    }

    fun submitCode(code: String) {
        val socket = ws ?: return
        val ephLocal = eph ?: return
        val ch = challenge ?: return
        // [M1] 没有服务端挑战时不允许发起配对，避免本地无条件信任
        if (ch.isEmpty()) return
        val sig = identity.sign("fengli-pair|$ch|${ephLocal.publicB64}")
        val obj = JSONObject()
            .put("t", "pair.request")
            .put("code", code.trim())
            .put("sig", sig)
            .put("eph", ephLocal.publicB64)
        // [M1] 仅当 pair.request 真正发出后，后续 pair.result.ok 才可按新配对流程处理。
        // 先置位再发送，避免回包先于赋值到达的竞态；发送失败立即复位。
        pairRequestSent = true
        if (!socket.send(obj.toString())) pairRequestSent = false
    }

    private fun handleText(socket: WebSocket, text: String) {
        if (!ready) {
            val msg = try {
                JSONObject(text)
            } catch (_: Exception) {
                return
            }
            when (msg.optString("t")) {
                "need_code" -> {
                    challenge = msg.optString("challenge")
                    // 新的挑战意味着之前的 pair.request 失效，之后必须重新提交验证码
                    pairRequestSent = false
                    listener.onNeedCode(challenge ?: "")
                }
                // [M1] hello.ok = 普通重连：只允许校验本地绑定，不允许新增/覆盖信任
                "hello.ok" -> completeSession(socket, msg, flow = TrustFlow.RECONNECT)
                "pair.result" -> {
                    // [M1] pair.result.ok = 新配对流程：仅接受确实发出过 pair.request 的结果
                    if (msg.optBoolean("ok")) completeSession(socket, msg, flow = TrustFlow.NEW_PAIRING)
                    else {
                        val reason = msg.optString("reason").takeIf { it.isNotEmpty() }
                        val detail = msg.optJSONObject("detail")
                        val message = PairFailReason.describe(
                            reason,
                            detail,
                            msg.optString("message", "配对失败，请重试。")
                        )
                        Diag.log("配对失败 reason=${reason ?: "n/a"}")
                        listener.onPairError(message, reason, detail)
                        suppressFailure = true
                        closeInternal("配对失败")
                    }
                }
                "reject", "error" -> {
                    val reason = msg.optString("reason").takeIf { it.isNotEmpty() }
                    val detail = msg.optJSONObject("detail")
                    val message = PairFailReason.describe(
                        reason,
                        detail,
                        msg.optString("message", "连接被拒绝。")
                    )
                    listener.onPairError(message, reason, detail)
                    suppressFailure = true
                    closeInternal("连接被拒绝")
                }
            }
            return
        }
        val key = sessionKey ?: return
        val msg = FengliCrypto.openEnvelope(key, text) ?: run {
            closeInternal("消息解密失败")
            return
        }
        val seq = msg.optInt("seq", -1)
        if (seq <= inSeq) return
        inSeq = seq
        when (msg.optString("t")) {
            "ping" -> {
                val pong = JSONObject()
                    .put("t", "pong")
                    .put("to", seq)
                    .put("now", msg.optLong("now"))
                send(pong)
            }
            "pong" -> {
                val sentAt = msg.optLong("now", 0)
                if (sentAt > 0) listener.onRtt((System.currentTimeMillis() - sentAt).toInt().coerceAtLeast(0))
            }
            "perm.update" -> {
                // 电脑是权限唯一裁决者：只接受它下发的能力集合
                listener.onPermUpdate(msg)
            }
            else -> listener.onMessage(msg)
        }
    }

    private fun completeSession(socket: WebSocket, msg: JSONObject, flow: TrustFlow) {
        val ephLocal = eph ?: return
        val sid = msg.optString("session")
        val pcPub = msg.optString("pub")
        val pcEph = msg.optString("eph")
        val deviceId = msg.optString("deviceId")
        val sig = msg.optString("sig")
        if (sid.isEmpty() || pcPub.isEmpty() || pcEph.isEmpty()) {
            listener.onPairError("电脑返回的会话信息不完整。")
            suppressFailure = true
            closeInternal("会话信息不完整")
            return
        }
        // deviceId 仍由对端公钥推导（保持原协议逻辑）；公钥畸形时安全拒绝而不是抛异常
        val pcPubBytes = try {
            FengliCrypto.unb64(pcPub)
        } catch (_: Exception) {
            null
        }
        if (pcPubBytes == null || FengliCrypto.sha256Hex(pcPubBytes).take(16) != deviceId) {
            listener.onPairError("电脑身份标识校验失败。")
            suppressFailure = true
            closeInternal("身份校验失败")
            return
        }
        val signed = "fengli-ok|$sid|$pcEph|${ephLocal.publicB64}"
        if (!verifyEcdsa(pcPub, signed, sig)) {
            listener.onPairError("电脑身份签名校验失败。")
            suppressFailure = true
            closeInternal("签名校验失败")
            return
        }

        // [M1] 关键修复：签名合法只证明对方持有对应私钥，不能替代公钥绑定校验。
        // 重连（hello.ok）必须命中本地已保存的 deviceId + 公钥并严格一致；
        // 新配对（pair.result.ok）仅在确实发出过 pair.request 后才允许新增/更新绑定。
        val pinnedPublicKey = trustStore.pinnedPublicKey(deviceId)
        val decision = PeerTrustPolicy.evaluate(
            flow = flow,
            presentedPublicKey = pcPub,
            pinnedPublicKey = pinnedPublicKey,
            pairRequestSent = pairRequestSent
        )
        val pcName = msg.optString("name", "电脑")
        val isReconnect = when (decision) {
            is TrustDecision.Reject -> {
                rejectUntrusted(
                    flow = flow,
                    reason = decision.reason,
                    deviceId = deviceId,
                    pcName = pcName,
                    pcPub = pcPub,
                    pinnedPublicKey = decision.pinnedPublicKey
                )
                return
            }
            is TrustDecision.AcceptReconnect -> {
                // [M1] 公钥匹配成功：只做只读校验，本流程不写任何信任记录
                Diag.log(
                    "安全: 重连公钥匹配成功 deviceId=$deviceId name=$pcName " +
                        "pcKeyFingerprint=${publicKeyFingerprint(pcPub)}"
                )
                true
            }
            is TrustDecision.AcceptNewPairing -> {
                // [M1] 新配对流程（6 位连接码 + 电脑确认）允许新增/更新绑定
                if (!pinnedPublicKey.isNullOrEmpty() &&
                    !PeerTrustPolicy.publicKeysEqual(pinnedPublicKey, pcPub)
                ) {
                    Diag.warn(
                        "安全: 新配对将更新已有绑定公钥 deviceId=$deviceId name=$pcName " +
                            "oldFingerprint=${publicKeyFingerprint(pinnedPublicKey)} " +
                            "newFingerprint=${publicKeyFingerprint(pcPub)}"
                    )
                }
                false
            }
        }

        // 原有 ECDH → HKDF 流程保持不变
        val shared = FengliCrypto.ecdh(ephLocal.privateKey, pcEph)
        val key = FengliCrypto.deriveControlKey(shared, sid)

        // 仅新配对流程才写入绑定；重连流程绝不新增/更新信任。同步落盘失败则拒绝连接
        if (!isReconnect) {
            val saved = trustStore.savePairedPeer(
                deviceId = deviceId,
                name = pcName,
                publicKey = pcPub,
                host = pendingHost,
                port = pendingPort
            )
            if (!saved) {
                Diag.warn("安全: 新配对信任绑定写入失败，拒绝连接 deviceId=$deviceId name=$pcName")
                listener.onPairError("无法保存配对信息，请检查存储空间后重试。")
                suppressFailure = true
                closeInternal("保存配对信息失败")
                return
            }
            Diag.log(
                "安全: 新配对公钥绑定已保存 deviceId=$deviceId name=$pcName " +
                    "pcKeyFingerprint=${publicKeyFingerprint(pcPub)}"
            )
        }

        sessionKey = key
        sessionId = sid
        inSeq = -1
        outSeq = 0
        ready = true

        // 协议 §3.9：hostCaps / session.perm / session.warn 全部为可选字段。
        // 缺失 session.perm（旧电脑）时按 IMPLEMENTED 全权处理，不回退为全禁。
        val hostCaps = HashSet<String>()
        msg.optJSONArray("hostCaps")?.let { arr ->
            for (i in 0 until arr.length()) {
                val cap = arr.optString(i)
                if (cap.isNotEmpty()) hostCaps.add(cap)
            }
        }
        val sessionObj = msg.optJSONObject("session")
        val permArray = sessionObj?.optJSONArray("perm")
        val perm = if (permArray == null) Capabilities.IMPLEMENTED.toSet() else Capability.parse(permArray)
        val requestedArray = sessionObj?.optJSONArray("permRequested")
        val requested = if (requestedArray == null) perm else Capability.parse(requestedArray)
        val grantId = sessionObj?.optString("grantId")?.takeIf { it.isNotEmpty() }
        val codeId = sessionObj?.optString("codeId")?.takeIf { it.isNotEmpty() }
        val warn = msg.optJSONObject("warn")?.optString("message")?.takeIf { it.isNotEmpty() }
        val connectMs = if (connectStartedAt > 0) {
            (System.currentTimeMillis() - connectStartedAt).coerceAtLeast(0)
        } else {
            0L
        }

        val sess = PcSession(
            host = pendingHost,
            port = pendingPort,
            deviceId = deviceId,
            name = pcName,
            publicKey = pcPub,
            sessionId = sid,
            sessionKey = key,
            dataPort = msg.optInt("dataPort", 47653),
            // true = 命中已有绑定并重连；false = 本次通过 6 位连接码新配对
            trusted = flow == TrustFlow.RECONNECT,
            hostCaps = hostCaps,
            perm = perm,
            permRequested = requested,
            grantId = grantId,
            codeId = codeId,
            permWarn = warn,
            connectMs = connectMs
        )
        pc = sess
        listener.onReady(sess)
        send(
            JSONObject()
                .put("t", "session.ready")
                .put("name", deviceName())
                .put("platform", "android")
                .put("version", version)
        )
        startPingLoop()
    }

    /** [M1] 公钥绑定校验失败：记录告警、通知界面并直接断开，不派生会话密钥、不进入 ready */
    private fun rejectUntrusted(
        flow: TrustFlow,
        reason: TrustRejectReason,
        deviceId: String,
        pcName: String,
        pcPub: String,
        pinnedPublicKey: String?
    ) {
        val message: String
        when (reason) {
            TrustRejectReason.PUBLIC_KEY_MISMATCH -> {
                message = "电脑身份已变更：公钥与本地配对记录不一致，已断开连接。" +
                    "疑似中间人攻击，请确认是否本人更换或重装了电脑；如非本人操作，请勿重新配对。"
                Diag.warn(
                    "安全告警: 重连公钥不匹配，疑似中间人攻击，已拒绝连接 " +
                        "deviceId=$deviceId name=$pcName " +
                        "pinnedFingerprint=${pinnedPublicKey?.let { publicKeyFingerprint(it) } ?: "invalid"} " +
                        "presentedFingerprint=${publicKeyFingerprint(pcPub)}"
                )
            }
            TrustRejectReason.NO_PINNED_RECORD -> {
                message = "该电脑没有本地配对记录，已拒绝自动重连。请使用 6 位连接码重新配对。"
                Diag.warn(
                    "安全告警: 重连未找到已绑定公钥，已拒绝连接 " +
                        "deviceId=$deviceId name=$pcName " +
                        "presentedFingerprint=${publicKeyFingerprint(pcPub)}"
                )
            }
            TrustRejectReason.UNSOLICITED_PAIR_RESULT -> {
                message = "收到未请求的配对结果，已拒绝连接。"
                Diag.warn(
                    "安全告警: 未发出 pair.request 却收到 pair.result.ok，已拒绝连接 " +
                        "deviceId=$deviceId name=$pcName " +
                        "presentedFingerprint=${publicKeyFingerprint(pcPub)}"
                )
            }
        }
        listener.onTrustRejected(message, pinnedPublicKey, pcPub)
        suppressFailure = true
        closeInternal(if (flow == TrustFlow.RECONNECT) "电脑身份校验失败" else "配对校验失败")
    }

    private fun publicKeyFingerprint(publicKeyB64: String): String = try {
        FengliCrypto.sha256Hex(FengliCrypto.unb64(publicKeyB64)).take(16)
    } catch (_: Exception) {
        "invalid"
    }

    private fun verifyEcdsa(publicKeyB64: String, data: String, signatureB64: String): Boolean {
        return try {
            val pub = KeyFactory.getInstance("EC")
                .generatePublic(X509EncodedKeySpec(FengliCrypto.unb64(publicKeyB64)))
            val verifier = Signature.getInstance("SHA256withECDSA")
            verifier.initVerify(pub)
            verifier.update(data.toByteArray(Charsets.UTF_8))
            verifier.verify(FengliCrypto.unb64(signatureB64))
        } catch (_: Exception) {
            false
        }
    }

    fun send(msg: JSONObject): Boolean {
        val socket = ws ?: return false
        val key = sessionKey ?: return false
        if (!ready) return false
        val payload: String
        synchronized(this) {
            outSeq += 1
            msg.put("seq", outSeq)
            payload = FengliCrypto.sealEnvelope(key, msg.toString())
        }
        return socket.send(payload)
    }

    /**
     * 主动断开。默认通知监听者（onDisconnected），AppSession 才能把界面从已连接恢复到空闲；
     * 连接过程中的“取消”传 notifyListener=false，由调用方自行更新界面且不产生错误提示。
     */
    fun disconnect(reason: String = "已断开连接", notifyListener: Boolean = true) {
        suppressFailure = !notifyListener
        closeInternal(reason)
    }

    private fun closeInternal(reason: String) {
        ready = false
        closed = true
        sessionKey = null
        try {
            ws?.close(1000, reason.take(80))
        } catch (_: Exception) {
        }
        ws = null
        pingThread?.interrupt()
        pingThread = null
        finish(reason)
    }

    fun closeQuietly() {
        closed = true
        ready = false
        sessionKey = null
        try {
            ws?.close(1000, "reconnect")
        } catch (_: Exception) {
        }
        ws = null
        pingThread?.interrupt()
        pingThread = null
        finish("quiet")
    }

    private fun finish(reason: String) {
        if (!finished.compareAndSet(false, true)) return
        val wasReady = pc != null
        pc = null
        ready = false
        pingThread?.interrupt()
        pingThread = null
        if (reason == "quiet" || suppressFailure) return
        if (wasReady) listener.onDisconnected(reason) else listener.onConnectFailed(reason)
    }

    private fun startPingLoop() {
        pingThread?.interrupt()
        pingThread = Thread {
            try {
                while (!Thread.currentThread().isInterrupted && !closed) {
                    Thread.sleep(5000)
                    if (!ready) break
                    if (System.currentTimeMillis() - lastInbound > 15000) {
                        closeInternal("连接超时，请检查网络")
                        break
                    }
                    send(JSONObject().put("t", "ping").put("now", System.currentTimeMillis()))
                }
            } catch (_: InterruptedException) {
            }
        }.also { it.isDaemon = true; it.start() }
    }
}
