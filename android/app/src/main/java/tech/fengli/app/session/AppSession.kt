package tech.fengli.app.session

import android.app.Application
import android.content.Intent
import android.net.Uri
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.classmode.ClassApi
import tech.fengli.app.classmode.ClassUser
import org.webrtc.EglBase
import org.webrtc.SurfaceViewRenderer
import tech.fengli.app.Diag
import tech.fengli.app.cast.CastSender
import tech.fengli.app.cast.RtpProtocol
import tech.fengli.app.cast.ScreenCastService
import tech.fengli.app.cast.WebRtcEngine
import tech.fengli.app.crypto.IdentityStore
import tech.fengli.app.crypto.PeerTrustPolicy
import tech.fengli.app.crypto.TrustedPeerStore
import tech.fengli.app.data.Prefs
import tech.fengli.app.data.TrustedPc
import tech.fengli.app.input.FengliAccessibilityService
import tech.fengli.app.net.ControlClient
import tech.fengli.app.net.DiscoveryService
import tech.fengli.app.net.PcSession
import tech.fengli.app.net.Proto
import tech.fengli.app.net.QrPair
import tech.fengli.app.net.TurnConfig
import tech.fengli.app.net.TurnConfigValidator
import tech.fengli.app.net.TurnValidation
import tech.fengli.app.transfer.FileReceiver
import tech.fengli.app.transfer.FileSafety
import tech.fengli.app.transfer.FileSender
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

data class AnnotStroke(
    val points: List<Pair<Float, Float>>,
    val color: String,
    val width: Float,
    val erase: Boolean
)

class AppSession(private val app: Application) {
    companion object {
        const val VERSION = "0.2.1"
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val identity = IdentityStore()
    val prefs = Prefs(app)

    /**
     * [M1] 已配对电脑的持久绑定（deviceId + 公钥），存入与 Android Keystore 设备身份配套的
     * 应用私有存储。重连流程只读；仅新配对流程（6 位连接码 + 电脑确认）允许写入/更新。
     */
    private val peerTrustStore = object : TrustedPeerStore {
        override fun pinnedPublicKey(deviceId: String): String? =
            prefs.findTrusted(deviceId)?.publicKey

        override fun savePairedPeer(
            deviceId: String,
            name: String,
            publicKey: String,
            host: String,
            port: Int
        ): Boolean {
            val existing = prefs.findTrusted(deviceId)
            val now = System.currentTimeMillis()
            val pairedAt = if (existing != null &&
                PeerTrustPolicy.publicKeysEqual(existing.publicKey, publicKey)
            ) existing.pairedAt else now
            return prefs.upsertTrusted(
                TrustedPc(
                    deviceId = deviceId,
                    name = name,
                    publicKey = publicKey,
                    lastHost = host,
                    lastPort = port,
                    pairedAt = pairedAt,
                    lastSeenAt = now
                )
            )
        }
    }

    private val _connection = MutableStateFlow(
        ConnectionUi(
            lastHost = prefs.lastHost,
            lastPcName = prefs.lastDeviceId?.let { prefs.findTrusted(it)?.name }
        )
    )
    val connection: StateFlow<ConnectionUi> = _connection.asStateFlow()

    private val _cast = MutableStateFlow(CastUi())
    val castUi: StateFlow<CastUi> = _cast.asStateFlow()

    private val _transfers = MutableStateFlow<List<TransferUi>>(emptyList())
    val transfers: StateFlow<List<TransferUi>> = _transfers.asStateFlow()
    private val transferLock = Any()

    private val _incoming = MutableStateFlow<IncomingOfferUi?>(null)
    val incomingOffer: StateFlow<IncomingOfferUi?> = _incoming.asStateFlow()

    private val _trusted = MutableStateFlow<List<TrustedPc>>(emptyList())
    val trustedPcs: StateFlow<List<TrustedPc>> = _trusted.asStateFlow()

    private val _deviceName = MutableStateFlow(prefs.deviceName)
    val deviceName: StateFlow<String> = _deviceName.asStateFlow()

    private val _autoAccept = MutableStateFlow(prefs.autoAcceptFiles)
    val autoAcceptFiles: StateFlow<Boolean> = _autoAccept.asStateFlow()

    private val _castFps = MutableStateFlow(prefs.castFps)
    val castFps: StateFlow<Int> = _castFps.asStateFlow()

    private val _castWidth = MutableStateFlow(prefs.castWidth)
    val castWidth: StateFlow<Int> = _castWidth.asStateFlow()

    private val _castCodec = MutableStateFlow(prefs.castCodec)
    val castCodec: StateFlow<String> = _castCodec.asStateFlow()

    private val _castBitrateMode = MutableStateFlow(prefs.castBitrateMode)
    val castBitrateMode: StateFlow<String> = _castBitrateMode.asStateFlow()

    private val _castBitrateKbps = MutableStateFlow(prefs.castBitrateKbps)
    val castBitrateKbps: StateFlow<Int> = _castBitrateKbps.asStateFlow()

    /** [TURN] 用户自备 TURN 中继配置；默认三项为空，表示不启用中继 */
    private val _turnConfig = MutableStateFlow(
        TurnConfig(prefs.turnUrl, prefs.turnUsername, prefs.turnCredential)
    )
    val turnConfig: StateFlow<TurnConfig> = _turnConfig.asStateFlow()

    /** 当前版本第一次打开时展示更新日志，展示并关闭后记录版本，后续不再显示 */
    private val _showChangelog = MutableStateFlow(prefs.lastSeenVersion != VERSION)
    val showChangelog: StateFlow<Boolean> = _showChangelog.asStateFlow()

    fun dismissChangelog() {
        prefs.lastSeenVersion = VERSION
        _showChangelog.value = false
    }

    /* ------------------------------ 集控（Class） ------------------------------ */

    private val _classMode = MutableStateFlow(prefs.classMode)
    val classMode: StateFlow<String> = _classMode.asStateFlow()

    private val _classUser = MutableStateFlow(loadClassUser())
    val classUser: StateFlow<ClassUser?> = _classUser.asStateFlow()

    private fun loadClassUser(): ClassUser? {
        val raw = prefs.classUserJson
        if (raw.isBlank()) return null
        return try {
            val o = JSONObject(raw)
            ClassUser(
                role = o.optString("role"),
                name = o.optString("name"),
                classId = o.optString("classId"),
                className = o.optString("className"),
                server = o.optString("server"),
                expiresAt = o.optLong("expiresAt", 0L)
            )
        } catch (_: Exception) {
            null
        }
    }

    /** 个人模式：不需要登录，保留全部点对点能力 */
    fun choosePersonal() {
        prefs.classMode = "personal"
        prefs.classUserJson = ""
        _classUser.value = null
        _classMode.value = "personal"
        emitNotice("已进入「枫连个人」：自由投屏与文件传输，无集控权限")
    }

    /** 进入 Class 模式：必须先扫码登录（身份由服务器下发） */
    fun enterClassMode() {
        prefs.classMode = "class"
        prefs.classUserJson = ""
        _classUser.value = null
        _classMode.value = "class"
        emitNotice("已选择「枫连 Class」：请扫描集控服务器提供的登录二维码")
    }

    /** 退出 Class 身份，回到模式选择页；个人投屏配置保留 */
    fun logoutClass() {
        prefs.classMode = ""
        prefs.classUserJson = ""
        _classUser.value = null
        _classMode.value = ""
        emitNotice("已退出 Class 身份，本地个人配置保留")
    }

    fun loginClass(server: String, token: String) {
        scope.launch {
            emitNotice("正在通过集控服务器校验身份…")
            val user = withContext(Dispatchers.IO) {
                ClassApi.login(server, token, prefs.deviceName)
            }
            if (user == null) {
                emitNotice("集控服务器不可达或登录码无效；未部署服务器时请切换回个人模式")
                return@launch
            }
            prefs.classMode = "class"
            prefs.classUserJson = JSONObject()
                .put("role", user.role)
                .put("name", user.name)
                .put("classId", user.classId)
                .put("className", user.className)
                .put("server", user.server)
                .put("expiresAt", user.expiresAt)
                .toString()
            _classUser.value = user
            _classMode.value = "class"
            emitNotice("已登录集控：${user.className.ifBlank { user.classId }} · ${user.roleLabel}")
        }
    }

    fun setCastFps(value: Int) {
        prefs.castFps = value
        _castFps.value = prefs.castFps
    }

    fun setCastWidth(value: Int) {
        prefs.castWidth = value
        _castWidth.value = prefs.castWidth
    }

    fun setCastCodec(value: String) {
        prefs.castCodec = value
        _castCodec.value = prefs.castCodec
    }

    fun setCastBitrateMode(value: String) {
        prefs.castBitrateMode = value
        _castBitrateMode.value = prefs.castBitrateMode
    }

    fun setCastBitrateKbps(value: Int) {
        prefs.castBitrateKbps = value
        _castBitrateKbps.value = prefs.castBitrateKbps
    }

    fun isRemoteControlAvailable(): Boolean = FengliAccessibilityService.instance != null

    private val _notices = MutableSharedFlow<String>(
        extraBufferCapacity = 8,
        onBufferOverflow = BufferOverflow.DROP_OLDEST
    )
    val notices: SharedFlow<String> = _notices.asSharedFlow()

    private val _annotations = MutableStateFlow<List<AnnotStroke>>(emptyList())
    val annotations: StateFlow<List<AnnotStroke>> = _annotations.asStateFlow()

    fun addLocalStroke(stroke: AnnotStroke) {
        _annotations.value = _annotations.value + stroke
        // 批注指令必须携带当前会话 castId：电脑端分发中间层（SessionGuard）按 castId ↔ 发起方
        // deviceId 强绑定校验，缺失 castId 会被判为 missing_task_id 直接丢弃
        val cast = _cast.value
        val castId = cast.castId ?: return
        if (!cast.active) return
        try {
            val pts = JSONArray()
            stroke.points.forEach { (x, y) ->
                pts.put(JSONArray().put(x.toDouble()).put(y.toDouble()))
            }
            control.send(
                JSONObject().put("t", "annotate.stroke")
                    .put("castId", castId)
                    .put("points", pts)
                    .put("color", stroke.color)
                    .put("width", stroke.width.toDouble())
                    .put("erase", stroke.erase)
            )
        } catch (_: Exception) {
        }
    }

    fun clearLocalAnnotations() {
        _annotations.value = emptyList()
        // 同 addLocalStroke：必须携带当前会话 castId，否则电脑端中间层按 missing_task_id 丢弃
        val cast = _cast.value
        val castId = cast.castId ?: return
        if (!cast.active) return
        control.send(JSONObject().put("t", "annotate.clear").put("castId", castId))
    }

    private fun handleAnnotation(msg: JSONObject) {
        when (msg.optString("t")) {
            "annotate.clear" -> _annotations.value = emptyList()
            "annotate.stroke" -> {
                val arr = msg.optJSONArray("points") ?: return
                val points = ArrayList<Pair<Float, Float>>()
                for (i in 0 until arr.length()) {
                    val p = arr.optJSONArray(i) ?: continue
                    points.add(p.optDouble(0).toFloat() to p.optDouble(1).toFloat())
                }
                if (points.isNotEmpty()) {
                    _annotations.value = _annotations.value + AnnotStroke(
                        points,
                        msg.optString("color", "#FF5252"),
                        msg.optDouble("width", 0.006).toFloat(),
                        msg.optBoolean("erase", false)
                    )
                }
            }
        }
    }

    private val qrAutoCode = AtomicReference<String?>(null)

    private val receiver = FileReceiver(
        app,
        scope,
        onUpdate = { upsertTransfer(it) },
        onNotice = { emitNotice(it) }
    )
    private val sender = FileSender(
        app,
        scope,
        { identity.deviceId },
        sendControl = { msg -> control.send(msg) },
        onUpdate = { upsertTransfer(it) },
        onNotice = { emitNotice(it) }
    )

    private val discovery = DiscoveryService(app)

    private val control: ControlClient = ControlClient(
        identity,
        { prefs.deviceName },
        VERSION,
        peerTrustStore,
        object : ControlClient.Listener {
            override fun onConnecting(host: String) {
                _connection.value = _connection.value.copy(
                    phase = ConnPhase.CONNECTING,
                    pcName = null,
                    pcIp = host,
                    error = null,
                    rttMs = null
                )
            }

            override fun onReady(pc: PcSession) {
                // [M1] 二次校验：始终使用持久绑定，绝不因握手消息自动新增/覆盖信任。
                // ControlClient 已按流程校验；这里再兜底，任何路径都不能跳过公钥绑定检查。
                val bound = prefs.findTrusted(pc.deviceId)
                if (bound == null || !PeerTrustPolicy.publicKeysEqual(bound.publicKey, pc.publicKey)) {
                    val message = if (bound == null) {
                        "该电脑没有本地配对记录，已拒绝连接。请使用 6 位连接码重新配对。"
                    } else {
                        "电脑身份已变更：公钥与本地配对记录不一致，已断开连接。" +
                            "疑似中间人攻击，请确认是否本人更换或重装了电脑；如非本人操作，请勿重新配对。"
                    }
                    Diag.warn(
                        "安全告警: AppSession 二次公钥校验失败，已断开连接 " +
                            "deviceId=${pc.deviceId} name=${pc.name} hasBinding=${bound != null}"
                    )
                    // 不触发 onDisconnected/onConnectFailed，避免覆盖本次明确的安全告警
                    control.disconnect("电脑身份校验失败，已断开连接", notifyListener = false)
                    _connection.value = _connection.value.copy(
                        phase = ConnPhase.IDLE,
                        pcName = null,
                        error = message
                    )
                    emitNotice(message)
                    return
                }

                // 重连流程：只更新最近连接地址等非信任元数据，绝不写回信任记录。
                // 新配对流程：ControlClient 已在调用 onReady 前通过 peerTrustStore 完成同步落盘。
                prefs.lastHost = pc.host
                prefs.lastPort = pc.port
                prefs.lastDeviceId = pc.deviceId
                _trusted.value = prefs.listTrusted()
                qrAutoCode.set(null)
                _connection.value = ConnectionUi(
                    phase = ConnPhase.CONNECTED,
                    pcName = pc.name,
                    pcIp = pc.host,
                    trusted = true,
                    discovered = _connection.value.discovered,
                    lastHost = pc.host,
                    lastPcName = pc.name
                )
                control.send(JSONObject().put("t", "device.update").put("name", prefs.deviceName))
            }

            override fun onNeedCode(challenge: String) {
                _connection.value = _connection.value.copy(phase = ConnPhase.NEED_CODE, error = null)
                val auto = qrAutoCode.get()
                if (auto != null) {
                    qrAutoCode.set(null)
                    control.submitCode(auto)
                    _connection.value = _connection.value.copy(phase = ConnPhase.CONNECTING)
                }
            }

            override fun onPairError(message: String) {
                qrAutoCode.set(null)
                _connection.value = _connection.value.copy(
                    phase = ConnPhase.IDLE,
                    pcName = null,
                    error = message
                )
                emitNotice(message)
            }

            override fun onTrustRejected(message: String, expectedPublicKey: String?, actualPublicKey: String) {
                // ControlClient 已在握手阶段断开并记录告警；此处更新界面并提示用户
                qrAutoCode.set(null)
                Diag.warn("安全告警: 设备身份校验失败，连接已拒绝：$message")
                _connection.value = _connection.value.copy(
                    phase = ConnPhase.IDLE,
                    pcName = null,
                    error = message
                )
                emitNotice(message)
            }

            override fun onConnectFailed(message: String) {
                _connection.value = _connection.value.copy(
                    phase = ConnPhase.IDLE,
                    pcName = null,
                    error = message
                )
                emitNotice(message)
            }

            override fun onDisconnected(reason: String) {
                handleDisconnected(reason)
            }

            override fun onRtt(rttMs: Int) {
                _connection.value = _connection.value.copy(rttMs = rttMs)
            }

            override fun onMessage(msg: JSONObject) {
                routeControl(msg)
            }
        }
    )

    /** 旧版 WebRTC 接收端（仅电脑→手机实验性功能使用） */
    private var engine: WebRtcEngine? = null
    /** 手机→电脑：自研 RTP/UDP 发送端 */
    private var castSender: CastSender? = null
    /** screen.start_result 中电脑端下发的 UDP 传输信息 */
    private var pendingTransport: JSONObject? = null
    private var softEncoderNotified = false
    private var pendingOffer: String? = null
    private val pendingIce = mutableListOf<JSONObject>()

    init {
        _trusted.value = prefs.listTrusted()
        discovery.onResults = { list ->
            _connection.value = _connection.value.copy(discovered = list)
        }
        discovery.start()
        receiver.start()
    }

    /* ------------------------------ 连接 ------------------------------ */

    fun connect(host: String, port: Int = Proto.CONTROL_PORT) {
        if (host.isBlank()) return
        qrAutoCode.set(null)
        control.connect(host, port)
    }

    fun connectAddress(text: String, code: String? = null) {
        val cleaned = text.trim()
            .removePrefix("ws://")
            .removePrefix("http://")
            .trimEnd('/')
        if (cleaned.isEmpty()) return
        val host = cleaned.substringBefore(':').trim()
        val port = cleaned.substringAfter(':', Proto.CONTROL_PORT.toString()).toIntOrNull()
            ?: Proto.CONTROL_PORT
        qrAutoCode.set(code?.trim()?.takeIf { it.length == Proto.CODE_LENGTH })
        control.connect(host, port)
    }

    fun connectQr(pair: QrPair) {
        qrAutoCode.set(pair.code.ifBlank { null })
        control.connect(pair.host, pair.port)
    }

    fun connectLast() {
        val host = prefs.lastHost ?: return
        connect(host, prefs.lastPort)
    }

    fun submitCode(code: String) {
        if (code.trim().isEmpty()) return
        control.submitCode(code)
    }

    fun disconnect() {
        control.disconnect("已断开连接")
    }

    /** 用户在配对/连接过程中主动取消，回到未连接状态 */
    fun cancelConnect() {
        // 连接中取消不产生错误提示；主动断开连接则走正常 onDisconnected 回调
        control.disconnect("已取消连接", notifyListener = false)
        _connection.value = _connection.value.copy(phase = ConnPhase.IDLE, pcName = null, error = null)
    }

    fun renameDevice(name: String) {
        val trimmed = name.trim().take(40)
        if (trimmed.isEmpty()) return
        prefs.deviceName = trimmed
        _deviceName.value = prefs.deviceName
        if (control.isReady) {
            control.send(JSONObject().put("t", "device.update").put("name", prefs.deviceName))
        }
    }

    fun setAutoAcceptFiles(value: Boolean) {
        prefs.autoAcceptFiles = value
        _autoAccept.value = value
    }

    /**
     * [TURN] 保存用户自备的 TURN 配置。
     * 三项全空 = 禁用中继；部分填写或地址非法时返回错误文案且不落盘。
     * 成功返回 null。
     */
    fun saveTurnConfig(url: String, username: String, credential: String): String? {
        return when (val result = TurnConfigValidator.validate(url, username, credential)) {
            is TurnValidation.Invalid -> result.message
            is TurnValidation.Disabled -> {
                prefs.turnUrl = ""
                prefs.turnUsername = ""
                prefs.turnCredential = ""
                _turnConfig.value = TurnConfig("", "", "")
                Diag.log("TURN 中继已禁用（三项留空）")
                null
            }
            is TurnValidation.Enabled -> {
                prefs.turnUrl = result.config.url
                prefs.turnUsername = result.config.username
                prefs.turnCredential = result.config.credential
                _turnConfig.value = result.config
                // 不记录凭证，只记录地址
                Diag.log("TURN 中继配置已保存：${result.config.url}")
                null
            }
        }
    }

    fun forgetPc(deviceId: String) {
        prefs.removeTrusted(deviceId)
        _trusted.value = prefs.listTrusted()
        if (control.pc?.deviceId == deviceId) {
            control.disconnect("已解除配对")
        }
    }

    fun restartDiscovery() {
        discovery.start()
        discovery.probe()
    }

    fun probePc() {
        discovery.probe()
    }

    private fun handleDisconnected(reason: String) {
        qrAutoCode.set(null)
        sender.failAll("连接已断开，可重连后重试。")
        receiver.failAll("连接已断开，可重连后续传。")
        _incoming.value = null
        if (_cast.value.active) {
            stopCastInternal("连接已断开，投屏结束。", notifyPeer = false)
        }
        val normal = reason == "已断开连接"
        _connection.value = ConnectionUi(
            phase = ConnPhase.IDLE,
            discovered = _connection.value.discovered,
            error = if (normal) null else reason,
            lastHost = prefs.lastHost,
            lastPcName = prefs.lastDeviceId?.let { prefs.findTrusted(it)?.name }
        )
        if (!normal) emitNotice(reason)
    }

    /* ------------------------------ 文件传输 ------------------------------ */

    private fun upsertTransfer(ui: TransferUi) {
        synchronized(transferLock) {
            val list = _transfers.value.toMutableList()
            val idx = list.indexOfFirst { it.taskId == ui.taskId }
            if (idx >= 0) {
                list[idx] = ui.copy(createdAt = list[idx].createdAt)
            } else {
                list.add(0, ui)
            }
            _transfers.value = list.take(30)
        }
    }

    fun sendFiles(uris: List<Uri>) {
        val pc = control.pc
        if (pc == null || !control.isReady) {
            emitNotice("请先连接电脑。")
            return
        }
        if (uris.isEmpty()) return
        sender.sendFiles(pc.host, pc.dataPort, pc.sessionKey, pc.sessionId, uris)
    }

    fun cancelTransfer(taskId: String) {
        val task = _transfers.value.firstOrNull { it.taskId == taskId } ?: return
        if (task.direction == TransferDirection.OUT) {
            sender.cancel(taskId)
        } else {
            receiver.cancel(taskId)
            control.send(
                JSONObject().put("t", "file.cancel").put("taskId", taskId).put("reason", "手机取消接收")
            )
        }
    }

    fun retryTransfer(taskId: String) {
        sender.retry(taskId)
    }

    fun acceptIncoming() {
        val offer = _incoming.value ?: return
        val pc = control.pc ?: run {
            _incoming.value = null
            return
        }
        _incoming.value = null
        val chunks = receiver.prepare(
            offer.taskId,
            pc.deviceId,
            pc.name,
            offer.files,
            pc.sessionKey,
            pc.sessionId
        )
        control.send(receiver.acceptFrame(offer.taskId, chunks))
    }

    fun declineIncoming() {
        val offer = _incoming.value ?: return
        _incoming.value = null
        denyOffer(offer.taskId, "denied", "手机拒绝了本次文件接收。")
    }

    private fun denyOffer(taskId: String, reason: String, message: String) {
        control.send(
            JSONObject()
                .put("t", "file.accept")
                .put("taskId", taskId)
                .put("ok", false)
                .put("reason", reason)
                .put("message", message)
        )
    }

    private fun handleFileOffer(msg: JSONObject) {
        val pc = control.pc ?: return
        val taskId = msg.optString("taskId")
        if (taskId.isEmpty()) return
        val filesArr = msg.optJSONArray("files") ?: return
        val files = mutableListOf<OfferFile>()
        for (i in 0 until filesArr.length()) {
            val o = filesArr.optJSONObject(i) ?: continue
            files.add(
                OfferFile(
                    idx = o.optInt("idx", i),
                    name = o.optString("name", "file"),
                    size = o.optLong("size", 0),
                    mime = o.optString("mime").takeIf { it.isNotEmpty() },
                    relPath = o.optString("relPath").takeIf { it.isNotEmpty() }
                )
            )
        }
        if (files.isEmpty()) {
            denyOffer(taskId, "empty", "没有可接收的文件。")
            return
        }
        val tooLarge = files.firstOrNull { it.size > Proto.MAX_FILE_SIZE }
        if (tooLarge != null) {
            denyOffer(taskId, "too_large", "文件「${tooLarge.name}」超过 20 GB 上限。")
            return
        }
        val totalSize = files.sumOf { it.size }
        val usable = app.filesDir.getUsableSpace()
        if (usable in 1 until totalSize + 64L * 1024 * 1024) {
            denyOffer(
                taskId,
                "no_space",
                "手机剩余空间不足，需要约 ${totalSize / (1024 * 1024)} MB。"
            )
            return
        }
        val dangerous = files.filter { FileSafety.isDangerous(it.name) }.map { it.name }
        // [M1] 自动接收只对“已绑定且公钥仍严格一致”的可信电脑生效
        val bound = prefs.findTrusted(pc.deviceId)
        val trusted = bound != null && PeerTrustPolicy.publicKeysEqual(bound.publicKey, pc.publicKey)
        if (prefs.autoAcceptFiles && trusted && dangerous.isEmpty()) {
            val chunks = receiver.prepare(
                taskId,
                pc.deviceId,
                pc.name,
                files,
                pc.sessionKey,
                pc.sessionId
            )
            control.send(receiver.acceptFrame(taskId, chunks))
            return
        }
        _incoming.value = IncomingOfferUi(
            taskId = taskId,
            deviceName = pc.name,
            files = files,
            totalSize = totalSize,
            dangerous = dangerous
        )
    }

    private fun handleFileFinish(msg: JSONObject) {
        val taskId = msg.optString("taskId")
        val shas = HashMap<Int, String>()
        msg.optJSONArray("shas")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                shas[o.optInt("idx")] = o.optString("sha256")
            }
        }
        receiver.finish(taskId, shas) { response -> control.send(response) }
    }

    /* ------------------------------ 投屏 ------------------------------ */

    fun startPhoneToPcCast() {
        if (control.pc == null || !control.isReady) {
            emitNotice("请先连接电脑。")
            return
        }
        if (_cast.value.active) {
            emitNotice("已有投屏会话进行中。")
            return
        }
        val castId = UUID.randomUUID().toString()
        Diag.log("发起手机投电脑 cast=$castId")
        _annotations.value = emptyList()
        _cast.value = CastUi(
            active = true,
            dir = CastDirection.PHONE_TO_PC,
            castId = castId,
            phase = "等待电脑确认…"
        )
        if (!control.send(
                JSONObject().put("t", "screen.start").put("castId", castId)
                    .put("dir", CastDirection.PHONE_TO_PC.wire)
            )
        ) {
            _cast.value = CastUi()
            emitNotice("电脑尚未连接。")
        }
    }

    fun startPcToPhoneCast() {
        if (control.pc == null || !control.isReady) {
            emitNotice("请先连接电脑。")
            return
        }
        if (_cast.value.active) {
            emitNotice("已有投屏会话进行中。")
            return
        }
        // [TURN] 连接前参数校验：三项全空跳过中继；部分填写或地址非法则拒绝发起
        when (val turn = TurnConfigValidator.validate(
            prefs.turnUrl, prefs.turnUsername, prefs.turnCredential
        )) {
            is TurnValidation.Invalid -> {
                emitNotice(turn.message)
                return
            }
            is TurnValidation.Enabled -> Diag.log("电脑投手机将使用自备 TURN 中继")
            is TurnValidation.Disabled -> Diag.log("电脑投手机未配置 TURN：仅直连/打洞")
        }
        emitNotice("电脑投屏到手机为实验性功能，不稳定性巨大，不建议现阶段投入生产环境")
        val castId = UUID.randomUUID().toString()
        Diag.log("发起电脑投手机 cast=$castId")
        _annotations.value = emptyList()
        _cast.value = CastUi(
            active = true,
            dir = CastDirection.PC_TO_PHONE,
            castId = castId,
            phase = "等待电脑确认…"
        )
        if (!control.send(
                JSONObject().put("t", "screen.start").put("castId", castId)
                    .put("dir", CastDirection.PC_TO_PHONE.wire)
            )
        ) {
            _cast.value = CastUi()
            emitNotice("电脑尚未连接。")
        }
    }

    fun stopCast() {
        stopCastInternal("已停止投屏。", notifyPeer = true)
    }

    fun provideProjection(resultCode: Int, data: Intent) {
        val cast = _cast.value
        if (!cast.active || cast.dir != CastDirection.PHONE_TO_PC) return
        _cast.value = cast.copy(needProjection = false, phase = "正在建立视频连接…")
        ScreenCastService.start(app, resultCode, data, cast.castId ?: "")
    }

    fun onProjectionDenied() {
        val cast = _cast.value
        if (cast.active && cast.dir == CastDirection.PHONE_TO_PC && cast.needProjection) {
            stopCastInternal("未授予屏幕录制权限，已停止投屏。", notifyPeer = true)
        }
    }

    fun onProjectionReady(resultCode: Int, permissionData: Intent, castId: String) {
        val cast = _cast.value
        Diag.log("录屏授权就绪 cast=$castId active=${cast.active}")
        if (!cast.active || cast.castId != castId || cast.dir != CastDirection.PHONE_TO_PC) return
        if (castSender != null) return
        val host = control.pc?.host
        val transport = pendingTransport
        if (host.isNullOrBlank() || transport == null) {
            stopCastInternal("未收到电脑端投屏传输信息，请重试。", notifyPeer = true)
            return
        }
        val proto = transport.optString("proto")
        val version = transport.optInt("version", 0)
        val port = transport.optInt("port", RtpProtocol.UDP_PORT)
        val tokenHex = transport.optString("token")
        if (proto != RtpProtocol.PROTOCOL_NAME || version != RtpProtocol.PROTOCOL_VERSION ||
            port !in 1..65535 || !Regex("[0-9a-fA-F]{16}").matches(tokenHex)
        ) {
            Diag.log("transport 校验失败 proto=${proto} version=${version} port=${port} tokenLen=${tokenHex.length}")
            stopCastInternal("电脑端投屏内核不兼容，请更新 Windows 端后重试。", notifyPeer = true)
            return
        }
        val token = try {
            java.lang.Long.parseUnsignedLong(tokenHex, 16)
        } catch (_: Throwable) {
            stopCastInternal("电脑端下发的投屏令牌无效。", notifyPeer = true)
            return
        }
        pendingTransport = null
        val sender = CastSender(
            context = app,
            castId = castId,
            host = host,
            port = port,
            token = token,
            targetFps = _castFps.value,
            maxWidth = _castWidth.value,
            bitrateMode = _castBitrateMode.value,
            requestedBitrateKbps = _castBitrateKbps.value,
            resultCode = resultCode,
            projectionData = permissionData,
            listener = object : CastSender.Listener {
                override fun onStarted(encoderName: String, hardware: Boolean, width: Int, height: Int, fps: Int) {
                    val current = _cast.value
                    if (!current.active || current.castId != castId) return
                    if (!hardware && !softEncoderNotified) {
                        softEncoderNotified = true
                        emitNotice("当前使用软件编码，帧率/码率会受设备性能限制")
                    }
                    Diag.log("视频已连通 cast=$castId 编码器=$encoderName 硬编=$hardware ${width}x${height}@${fps}fps")
                    _cast.value = current.copy(
                        phase = "",
                        width = width,
                        height = height,
                        fps = fps,
                        encoderName = encoderName,
                        hardwareEncoder = hardware
                    )
                    control.send(
                        JSONObject().put("t", "screen.state").put("castId", castId)
                            .put("state", "streaming")
                    )
                }

                override fun onEncoderChanged(encoderName: String, hardware: Boolean) {
                    val current = _cast.value
                    if (!current.active || current.castId != castId) return
                    if (!hardware && !softEncoderNotified) {
                        softEncoderNotified = true
                        emitNotice("当前使用软件编码，帧率/码率会受设备性能限制")
                    }
                    Diag.log("投屏编码器变更: $encoderName 硬编=$hardware")
                    _cast.value = current.copy(encoderName = encoderName, hardwareEncoder = hardware)
                }

                override fun onFailed(message: String) {
                    Diag.log("castSender 失败: $message")
                    val current = _cast.value
                    if (current.active && current.castId == castId) {
                        stopCastInternal(message, notifyPeer = true)
                    }
                }

                override fun onStats(stats: CastSender.SenderStats) {
                    val current = _cast.value
                    if (!current.active || current.castId != castId) return
                    _cast.value = current.copy(
                        width = stats.width,
                        height = stats.height,
                        fps = stats.fps,
                        kbps = stats.kbps,
                        rttMs = stats.rttMs,
                        encoderName = stats.encoderName,
                        hardwareEncoder = stats.hardware,
                        targetKbps = stats.targetKbps,
                        scalePercent = stats.scalePercent,
                        lossPermille = stats.lossPermille,
                        jitterMs = stats.jitterMs,
                        bufferDelayMs = stats.bufferDelayMs
                    )
                }

                override fun onQuality(message: String) {
                    emitNotice(message)
                }
            }
        )
        castSender = sender
        sender.start()
        _cast.value = _cast.value.copy(phase = "正在启动 H.264 编码器…")
    }

    fun onProjectionFailed(message: String) {
        val cast = _cast.value
        if (cast.active && cast.dir == CastDirection.PHONE_TO_PC) {
            stopCastInternal(message, notifyPeer = true)
        } else {
            emitNotice(message)
        }
    }

    private fun createEngine(sender: Boolean, castId: String): WebRtcEngine? =
        try {
            WebRtcEngine.initialize(app)
            if (WebRtcEngine.hardwareEncoderAvailable == false && !softEncoderNotified) {
                softEncoderNotified = true
                emitNotice("当前使用软件编码，帧率/码率会受设备性能限制")
            }
            // [TURN] 三项全空 = 传入 null，引擎跳过中继分支；只有用户自备且校验通过才启用
            val turn = when (val validation = TurnConfigValidator.validate(
                prefs.turnUrl, prefs.turnUsername, prefs.turnCredential
            )) {
                is TurnValidation.Enabled -> validation.config
                is TurnValidation.Invalid -> {
                    Diag.warn("TURN 配置无效，本次不启用中继：${validation.message}")
                    null
                }
                is TurnValidation.Disabled -> null
            }
            WebRtcEngine(
            app,
            castId,
            sender,
            if (sender) _castFps.value else 60,
            _castWidth.value,
            _castCodec.value,
            _castBitrateMode.value,
            _castBitrateKbps.value,
            turn,
            { msg -> control.send(msg) },
            object : WebRtcEngine.Listener {
                override fun onConnected() {
                    val cast = _cast.value
                    if (!cast.active || cast.castId != castId) return
                    Diag.log("视频已连通 cast=$castId")
                    _cast.value = cast.copy(phase = "")
                    control.send(
                        JSONObject().put("t", "screen.state").put("castId", castId)
                            .put("state", "streaming")
                    )
                }

                override fun onFailed(message: String) {
                    Diag.log("engine 失败: $message")
                    val cast = _cast.value
                    if (cast.active && cast.castId == castId) {
                        stopCastInternal(message, notifyPeer = true)
                    }
                }

                override fun onStats(width: Int, height: Int, fps: Int, kbps: Int, rttMs: Int) {
                    val cast = _cast.value
                    if (!cast.active || cast.castId != castId) return
                    _cast.value = cast.copy(
                        width = if (width > 0) width else cast.width,
                        height = if (height > 0) height else cast.height,
                        fps = fps,
                        kbps = kbps,
                        rttMs = if (rttMs > 0) rttMs else cast.rttMs
                    )
                }

                override fun onQuality(message: String) {
                    emitNotice(message)
                }
            }
            )
        } catch (e: Throwable) {
            Diag.log("创建引擎异常: ${e.javaClass.simpleName}: ${e.message}")
            emitNotice("投屏组件初始化失败：${e.message ?: "当前设备不受支持"}")
            null
        }

    private fun handleStartResult(msg: JSONObject) {
        val cast = _cast.value
        val castId = msg.optString("castId")
        Diag.log("收到 screen.start_result ok=${msg.optBoolean("ok")} dir=${cast.dir?.wire} reason=${msg.optString("reason")}")
        if (!cast.active || cast.castId != castId) return
        if (!msg.optBoolean("ok")) {
            val message = msg.optString("message", "电脑拒绝了本次投屏。")
            cleanupEngine()
            _cast.value = CastUi()
            emitNotice(message)
            return
        }
        val blackout = msg.optString("blackout").takeIf { it == "active" }
        when (cast.dir) {
            CastDirection.PHONE_TO_PC -> {
                val transport = msg.optJSONObject("transport")
                if (transport == null ||
                    transport.optString("proto") != RtpProtocol.PROTOCOL_NAME ||
                    transport.optInt("version", 0) != RtpProtocol.PROTOCOL_VERSION
                ) {
                    stopCastInternal("电脑端投屏组件版本不兼容，请更新 Windows 端后重试。", notifyPeer = true)
                    return
                }
                pendingTransport = transport
                _cast.value = cast.copy(phase = "等待屏幕录制授权…", needProjection = true)
            }
            CastDirection.PC_TO_PHONE -> {
                val error = ensureReceiverEngine(castId)
                if (error != null) {
                    stopCastInternal(error, notifyPeer = true)
                    return
                }
                _cast.value = cast.copy(phase = "等待电脑开始推流…", blackout = blackout)
            }
            null -> {}
        }
    }

    private fun ensureReceiverEngine(castId: String): String? {
        cleanupEngine()
        val eng = createEngine(sender = false, castId = castId) ?: return "投屏组件初始化失败。"
        engine = eng
        val error = eng.start(null)
        if (error != null) {
            cleanupEngine()
            return error
        }
        pendingOffer?.let {
            pendingOffer = null
            eng.setRemoteOffer(it)
        }
        synchronized(pendingIce) {
            pendingIce.forEach { c -> eng.addRemoteCandidate(c) }
            pendingIce.clear()
        }
        return null
    }

    private fun handleScreenStop(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        val reason = msg.optString("reason", "对方已停止投屏。")
        stopCastInternal(reason, notifyPeer = false)
    }

    private fun handleBlackout(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        _cast.value = cast.copy(blackout = msg.optString("state").takeIf { it.isNotEmpty() })
    }

    private fun handleScreenStats(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        // 手机→电脑：发送端本地统计（CastSender.onStats）更及时且包含 RTT/丢包/抖动，
        // 接收端 screen.stats 仅写入 Windows 日志，不再回写手机 UI，避免两个数据源互相覆盖。
        if (cast.dir == CastDirection.PHONE_TO_PC) return
        _cast.value = cast.copy(
            width = msg.optInt("width", cast.width),
            height = msg.optInt("height", cast.height),
            fps = msg.optInt("fps", cast.fps),
            kbps = msg.optInt("kbps", cast.kbps),
            rttMs = msg.optInt("rttMs", cast.rttMs)
        )
    }

    private fun handleRtcOffer(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        val sdp = msg.optString("sdp")
        if (sdp.isEmpty()) return
        val eng = engine
        if (eng == null) pendingOffer = sdp else eng.setRemoteOffer(sdp)
    }

    private fun handleRtcAnswer(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        val sdp = msg.optString("sdp")
        if (sdp.isNotEmpty()) engine?.setRemoteAnswer(sdp)
    }

    private fun handleRtcIce(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        val candidate = msg.optJSONObject("candidate") ?: return
        val eng = engine
        if (eng == null) {
            synchronized(pendingIce) { pendingIce.add(candidate) }
        } else {
            eng.addRemoteCandidate(candidate)
        }
    }

    private fun cleanupEngine() {
        castSender?.stop()
        castSender = null
        pendingTransport = null
        engine?.dispose()
        engine = null
        pendingOffer = null
        synchronized(pendingIce) { pendingIce.clear() }
    }

    private fun stopCastInternal(message: String?, notifyPeer: Boolean) {
        val cast = _cast.value
        if (!cast.active) return
        Diag.log("停止投屏: ${message ?: "无"} notify=$notifyPeer")
        if (notifyPeer && cast.castId != null) {
            control.send(
                JSONObject().put("t", "screen.stop").put("castId", cast.castId)
                    .put("reason", message ?: "手机已停止投屏。")
            )
        }
        cleanupEngine()
        if (cast.dir == CastDirection.PHONE_TO_PC) {
            ScreenCastService.stop(app)
        }
        _cast.value = CastUi()
        if (message != null) emitNotice(message)
    }

    fun castEglContext(): EglBase.Context? = engine?.eglContext

    fun bindCastRenderer(renderer: SurfaceViewRenderer) {
        engine?.bindRenderer(renderer)
    }

    fun unbindCastRenderer() {
        engine?.unbindRenderer()
    }

    /* ------------------------------ 控制消息路由 ------------------------------ */

    private fun routeControl(msg: JSONObject) {
        when (msg.optString("t")) {
            "file.offer" -> handleFileOffer(msg)
            "file.accept" -> sender.handleAccept(msg)
            "file.verified" -> sender.handleVerified(msg)
            "file.progress" -> sender.handleProgress(msg)
            "file.finish" -> handleFileFinish(msg)
            "file.cancel" -> {
                val taskId = msg.optString("taskId")
                if (sender.hasTask(taskId)) sender.handleCancel(msg) else receiver.cancel(taskId)
            }
            "screen.start_result" -> handleStartResult(msg)
            "screen.stop" -> handleScreenStop(msg)
            "screen.blackout" -> handleBlackout(msg)
            "screen.stats" -> handleScreenStats(msg)
            "rtc.offer" -> handleRtcOffer(msg)
            "rtc.answer" -> handleRtcAnswer(msg)
            "rtc.ice" -> handleRtcIce(msg)
            "input.event" -> handleInputEvent(msg)
            "annotate.stroke", "annotate.clear" -> handleAnnotation(msg)
            "session.kick" -> control.disconnect(msg.optString("reason", "电脑已断开连接"))
            else -> {}
        }
    }

    /** 电脑端操控手机：注入点击/滑动/系统键（需无障碍服务） */
    private fun handleInputEvent(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || cast.dir != CastDirection.PHONE_TO_PC) return
        val svc = FengliAccessibilityService.instance
        if (svc == null) {
            emitNotice("电脑正在尝试操控手机，请在系统设置中开启「枫连」无障碍服务。")
            return
        }
        when (msg.optString("kind")) {
            "tap" -> svc.tap(
                msg.optDouble("x", 0.5).toFloat(),
                msg.optDouble("y", 0.5).toFloat()
            )
            "swipe" -> svc.swipe(
                msg.optDouble("x1", 0.5).toFloat(),
                msg.optDouble("y1", 0.5).toFloat(),
                msg.optDouble("x2", 0.5).toFloat(),
                msg.optDouble("y2", 0.5).toFloat(),
                msg.optLong("duration", 240)
            )
            "scroll" -> {
                val x = msg.optDouble("x", 0.5).toFloat()
                val y = msg.optDouble("y", 0.5).toFloat()
                val dy = msg.optDouble("dy", 0.0).toFloat()
                svc.swipe(x, y, x, (y - dy).coerceIn(0f, 1f), 220)
            }
            "key" -> svc.key(msg.optString("action"))
        }
    }

    /** 手机操控电脑：发送指针事件（归一化坐标） */
    fun sendRemoteTap(nx: Float, ny: Float) {
        val cast = _cast.value
        if (!cast.active || cast.dir != CastDirection.PC_TO_PHONE) return
        // 输入注入属强绑定指令，必须携带当前会话 castId，否则电脑端中间层按 missing_task_id 丢弃
        val castId = cast.castId ?: return
        control.send(
            JSONObject().put("t", "input.event").put("castId", castId).put("kind", "tap")
                .put("x", nx.toDouble()).put("y", ny.toDouble())
        )
    }

    fun sendRemoteSwipe(nx1: Float, ny1: Float, nx2: Float, ny2: Float, durationMs: Long) {
        val cast = _cast.value
        if (!cast.active || cast.dir != CastDirection.PC_TO_PHONE) return
        val castId = cast.castId ?: return
        control.send(
            JSONObject().put("t", "input.event").put("castId", castId).put("kind", "swipe")
                .put("x1", nx1.toDouble()).put("y1", ny1.toDouble())
                .put("x2", nx2.toDouble()).put("y2", ny2.toDouble())
                .put("duration", durationMs)
        )
    }

    fun sendRemoteScroll(nx: Float, ny: Float, dy: Float) {
        val cast = _cast.value
        if (!cast.active || cast.dir != CastDirection.PC_TO_PHONE) return
        val castId = cast.castId ?: return
        control.send(
            JSONObject().put("t", "input.event").put("castId", castId).put("kind", "scroll")
                .put("x", nx.toDouble()).put("y", ny.toDouble()).put("dy", dy.toDouble())
        )
    }

    private fun emitNotice(text: String) {
        if (text.isBlank()) return
        if (!_notices.tryEmit(text)) {
            scope.launch { _notices.emit(text) }
        }
    }

    fun showNotice(text: String) {
        emitNotice(text)
    }
}
