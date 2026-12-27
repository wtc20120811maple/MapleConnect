package tech.fengli.app.session

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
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
import tech.fengli.app.data.AccessStore
import tech.fengli.app.data.Prefs
import tech.fengli.app.data.TrustedJson
import tech.fengli.app.data.TrustedPc
import tech.fengli.app.diag.DiagnosticsExporter
import tech.fengli.app.input.FengliAccessibilityService
import tech.fengli.app.net.Capabilities
import tech.fengli.app.net.Capability
import tech.fengli.app.net.ConnectionAttempt
import tech.fengli.app.net.ControlClient
import tech.fengli.app.net.DiscoveryService
import tech.fengli.app.net.NetInfo
import tech.fengli.app.net.PairFailReason
import tech.fengli.app.net.PcSession
import tech.fengli.app.net.Proto
import tech.fengli.app.net.QrPair
import tech.fengli.app.net.RESULT_SUCCESS
import tech.fengli.app.net.TurnConfig
import tech.fengli.app.net.TurnConfigValidator
import tech.fengli.app.net.TurnValidation
import tech.fengli.app.transfer.FileReceiver
import tech.fengli.app.transfer.FileSafety
import tech.fengli.app.transfer.FileSender
import java.io.File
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
        const val VERSION = "0.3.0"
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val identity = IdentityStore()
    val prefs = Prefs(app)

    /* --------------------------- 连接码安全 / 质量 / 诊断 --------------------------- */

    /** 连接记录（协议 §4.2）：损坏不影响配对；写入为原子替换 */
    private val accessStore = AccessStore(File(app.filesDir, "access-records.json"))

    /** Android 侧能力守卫：所有需要能力的入站/出站指令都先经过它 */
    private val permGuard = PermGuard()

    private val diagnostics by lazy { DiagnosticsExporter(app, this) }

    private val reconnectCounts = HashMap<String, Int>()

    @Volatile
    private var lastPairReason: String? = null

    @Volatile
    private var attemptStartedAt = 0L

    private var lastSenderStatsAt = 0L

    private val _lastQuality = MutableStateFlow<QualityUi?>(null)
    val lastQuality: StateFlow<QualityUi?> = _lastQuality.asStateFlow()

    private val _attempts = MutableStateFlow(
        runCatching { accessStore.load() }.getOrDefault(emptyList())
    )
    val attempts: StateFlow<List<ConnectionAttempt>> = _attempts.asStateFlow()

    private val _permissions = MutableStateFlow<Set<Capability>>(Capabilities.IMPLEMENTED.toSet())
    val permissions: StateFlow<Set<Capability>> = _permissions.asStateFlow()

    private val _permLimited = MutableStateFlow(false)
    val permLimited: StateFlow<Boolean> = _permLimited.asStateFlow()

    private val _localAllowScreenCast = MutableStateFlow(prefs.localAllowScreenCast)
    val localAllowScreenCast: StateFlow<Boolean> = _localAllowScreenCast.asStateFlow()
    private val _localAllowRemoteInput = MutableStateFlow(prefs.localAllowRemoteInput)
    val localAllowRemoteInput: StateFlow<Boolean> = _localAllowRemoteInput.asStateFlow()
    private val _localAllowFileTransfer = MutableStateFlow(prefs.localAllowFileTransfer)
    val localAllowFileTransfer: StateFlow<Boolean> = _localAllowFileTransfer.asStateFlow()

    private val _logSizeBytes = MutableStateFlow(Diag.logSizeBytes())
    val logSizeBytes: StateFlow<Long> = _logSizeBytes.asStateFlow()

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
        // 批注属于 remote.input 能力（协议 §8.1），受限会话不下发指令
        if (!allowedBySession(Capability.REMOTE_INPUT)) return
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
        if (!allowedBySession(Capability.REMOTE_INPUT)) return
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
        { NetInfo.helloNet(app) },
        object : ControlClient.Listener {
            override fun onConnecting(host: String) {
                attemptStartedAt = System.currentTimeMillis()
                _connection.value = _connection.value.copy(
                    phase = ConnPhase.CONNECTING,
                    pcName = null,
                    pcIp = host,
                    error = null,
                    rttMs = null,
                    permissions = emptySet(),
                    permLimited = false,
                    permWarn = null,
                    connectMs = null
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

                // 电脑授予本机的权限（缺失 session.perm 的旧电脑 = 全权）；重连时以服务端最新下发为准
                permGuard.reset(
                    granted = pc.perm,
                    requested = pc.permRequested,
                    grantId = pc.grantId,
                    codeId = pc.codeId,
                    warn = pc.permWarn
                )
                _permissions.value = permGuard.granted
                _permLimited.value = permGuard.limited
                persistGrant(pc)

                val reconnects = synchronized(reconnectCounts) {
                    if (pc.trusted) {
                        val next = (reconnectCounts[pc.deviceId] ?: 0) + 1
                        reconnectCounts[pc.deviceId] = next
                        next
                    } else {
                        reconnectCounts[pc.deviceId] = 0
                        0
                    }
                }
                lastPairReason = null
                recordAttempt(
                    ConnectionAttempt(
                        auditId = UUID.randomUUID().toString().replace("-", ""),
                        pcName = pc.name,
                        host = pc.host,
                        startedAt = System.currentTimeMillis(),
                        finishedAt = System.currentTimeMillis(),
                        result = RESULT_SUCCESS,
                        connectMs = pc.connectMs,
                        perms = pc.perm,
                        permRequested = pc.permRequested,
                        limited = permGuard.limited,
                        reconnect = pc.trusted
                    )
                )
                val net = NetInfo.snapshot(app)
                _cast.value = CastUi(
                    quality = QualityUi(
                        controlRttMs = Metric.notMeasured(),
                        connectMs = if (pc.connectMs > 0) Metric.of(pc.connectMs, "connect") else Metric.notMeasured(),
                        reconnects = Metric.of(reconnects, "session"),
                        phoneNetType = net.type
                    )
                )
                if (permGuard.limited) {
                    emitNotice("本次连接权限受限：${Capabilities.describe(permGuard.granted)}")
                }
                _trusted.value = prefs.listTrusted()
                qrAutoCode.set(null)
                _connection.value = ConnectionUi(
                    phase = ConnPhase.CONNECTED,
                    pcName = pc.name,
                    pcIp = pc.host,
                    trusted = true,
                    discovered = _connection.value.discovered,
                    lastHost = pc.host,
                    lastPcName = pc.name,
                    permissions = pc.perm,
                    permLimited = permGuard.limited,
                    permWarn = pc.permWarn,
                    connectMs = pc.connectMs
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

            override fun onPairError(message: String, reason: String?, detail: JSONObject?) {
                qrAutoCode.set(null)
                lastPairReason = reason ?: PairFailReason.UNKNOWN.wire
                recordFailure(
                    result = reason ?: PairFailReason.UNKNOWN.wire,
                    failReason = reason,
                    message = message
                )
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
                lastPairReason = PairFailReason.IDENTITY.wire
                recordFailure(PairFailReason.IDENTITY.wire, "trust_pinning", message)
                _connection.value = _connection.value.copy(
                    phase = ConnPhase.IDLE,
                    pcName = null,
                    error = message
                )
                emitNotice(message)
            }

            override fun onConnectFailed(message: String) {
                recordFailure(PairFailReason.NETWORK.wire, "connect", message)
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

            override fun onPermUpdate(msg: JSONObject) {
                val changed = permGuard.applyUpdate(msg)
                _permissions.value = permGuard.granted
                _permLimited.value = permGuard.limited
                _connection.value = _connection.value.copy(
                    permissions = permGuard.granted,
                    permLimited = permGuard.limited,
                    permWarn = permGuard.warn
                )
                if (changed) {
                    Diag.log("权限已更新：${Capabilities.describe(permGuard.granted)}")
                    emitNotice(
                        permGuard.warn ?: "本次连接权限已更新：${Capabilities.describe(permGuard.granted)}"
                    )
                    // 投屏能力被收回后立即结束本机投屏，避免继续使用已撤销的授权
                    if (_cast.value.active && !permGuard.allows(Capability.SCREEN_CAST)) {
                        stopCastInternal("投屏权限已被电脑撤销，投屏结束。", notifyPeer = true)
                    }
                }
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

    /* ---------------------- 连接记录 / 权限 / 本机安全 ---------------------- */

    private fun persistGrant(pc: PcSession) {
        val existing = prefs.findTrusted(pc.deviceId) ?: return
        val updated = existing.copy(
            name = pc.name,
            perm = pc.perm,
            permRequested = pc.permRequested,
            grantId = pc.grantId ?: existing.grantId,
            grantedAt = if (pc.grantId != null && pc.grantId != existing.grantId) {
                System.currentTimeMillis()
            } else {
                existing.grantedAt
            },
            grantSource = if (pc.trusted) existing.grantSource else TrustedJson.SOURCE_CODE
        )
        if (updated != existing) prefs.upsertTrusted(updated)
    }

    private fun recordAttempt(attempt: ConnectionAttempt) {
        runCatching {
            _attempts.value = accessStore.add(attempt)
        }
    }

    private fun recordFailure(result: String, failReason: String?, message: String) {
        val now = System.currentTimeMillis()
        val started = if (attemptStartedAt > 0) attemptStartedAt else now
        recordAttempt(
            ConnectionAttempt(
                auditId = UUID.randomUUID().toString().replace("-", ""),
                pcName = _connection.value.pcName ?: _connection.value.lastPcName,
                host = _connection.value.pcIp ?: _connection.value.lastHost,
                startedAt = started,
                finishedAt = now,
                result = result,
                failReason = failReason,
                connectMs = (now - started).coerceAtLeast(0),
                limited = false,
                reconnect = false
            )
        )
        attemptStartedAt = 0L
        Diag.log("连接记录: result=$result detail=${failReason ?: ""} ${message.take(40)}")
    }

    fun reconnectCount(): Int {
        val deviceId = control.pc?.deviceId ?: prefs.lastDeviceId ?: return 0
        return synchronized(reconnectCounts) { reconnectCounts[deviceId] ?: 0 }
    }

    fun permGrantId(): String? = permGuard.grantId

    fun permCodeId(): String? = permGuard.codeId

    fun qualitySnapshot(): QualityUi =
        if (_cast.value.active) _cast.value.quality else (_lastQuality.value ?: _cast.value.quality)

    fun lastFailReason(): String? = lastPairReason

    /** 本机安全开关：允许电脑把画面投到本机 */
    fun setLocalAllowScreenCast(value: Boolean) {
        prefs.localAllowScreenCast = value
        _localAllowScreenCast.value = prefs.localAllowScreenCast
    }

    /** 本机安全开关：允许电脑远程操控本机（无障碍注入） */
    fun setLocalAllowRemoteInput(value: Boolean) {
        prefs.localAllowRemoteInput = value
        _localAllowRemoteInput.value = prefs.localAllowRemoteInput
    }

    /** 本机安全开关：允许电脑向本机发送文件 */
    fun setLocalAllowFileTransfer(value: Boolean) {
        prefs.localAllowFileTransfer = value
        _localAllowFileTransfer.value = prefs.localAllowFileTransfer
    }

    fun peerGrant(deviceId: String): Set<Capability> = prefs.peerGrants(deviceId)

    /** 能力双重校验：电脑授予本机（session.perm）且本机安全策略允许 */
    private fun allowedBySession(capability: Capability): Boolean = permGuard.allows(capability)

    private fun allowedLocally(deviceId: String?, capability: Capability): Boolean {
        if (deviceId == null) return false
        return prefs.peerGrants(deviceId).contains(capability)
    }

    private fun handleDisconnected(reason: String) {
        qrAutoCode.set(null)
        val qualityBefore = _cast.value.quality
        sender.failAll("连接已断开，可重连后重试。")
        receiver.failAll("连接已断开，可重连后续传。")
        _incoming.value = null
        if (_cast.value.active) {
            stopCastInternal("连接已断开，投屏结束。", notifyPeer = false)
        }
        val disconnect = DisconnectReason.fromMessage(reason)
        _lastQuality.value = qualityBefore.copy(
            disconnectReason = disconnect.label,
            health = "unknown"
        )
        // 会话结束：能力集合复位，下一次连接由 onReady 重新装载
        permGuard.resetToFull()
        _permissions.value = emptySet()
        _permLimited.value = false
        val normal = reason == "已断开连接"
        _connection.value = ConnectionUi(
            phase = ConnPhase.IDLE,
            discovered = _connection.value.discovered,
            error = if (normal) null else reason,
            lastHost = prefs.lastHost,
            lastPcName = prefs.lastDeviceId?.let { prefs.findTrusted(it)?.name }
        )
        if (!normal) emitNotice(reason)
        Diag.log("会话断开原因=${disconnect.wire}(${disconnect.label})")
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
        if (!allowedBySession(Capability.FILE_TRANSFER)) {
            emitNotice("本次连接未授予文件传输权限，请在电脑端调整授权后重连。")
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
        // 被控端二次校验（§3.8）：本机必须授予该电脑 file.transfer，缺失即拒绝
        if (!allowedLocally(pc.deviceId, Capability.FILE_TRANSFER)) {
            Diag.warn("安全: 文件接收被本机权限策略拒绝 deviceId=${pc.deviceId} task=$taskId")
            denyOffer(taskId, "perm_denied", "本机未授予文件接收权限。")
            return
        }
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
        if (!allowedBySession(Capability.SCREEN_CAST)) {
            emitNotice("本次连接未授予投屏权限，请在电脑端调整授权后重连。")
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
        val pc = control.pc
        if (pc == null || !control.isReady) {
            emitNotice("请先连接电脑。")
            return
        }
        if (!allowedBySession(Capability.SCREEN_CAST)) {
            emitNotice("本次连接未授予投屏权限，请在电脑端调整授权后重连。")
            return
        }
        // 被控端二次校验：本机安全开关必须允许电脑投屏到本机
        if (!allowedLocally(pc.deviceId, Capability.SCREEN_CAST)) {
            emitNotice("本机已关闭「允许电脑投屏到本机」，请在「我的 → 本机安全」中开启。")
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
                    val now = System.currentTimeMillis()
                    val quality = current.quality
                    val rtt = if (stats.rttMs > 0) Metric.of(stats.rttMs, "udp") else Metric.notMeasured()
                    val loss = Metric.of(stats.lossPermille, "report", now)
                    val jitter = Metric.of(stats.jitterMs, "report", now)
                    val sent = Metric.of(stats.kbps, "udp", now)
                    val fps = if (stats.fps >= 0) Metric.of(stats.fps, "encoder", now) else Metric.notMeasured()
                    val encode = if (stats.encodeMs >= 0) Metric.of(stats.encodeMs, "encoder", now) else Metric.notMeasured()
                    val diag = NetDiagnosis.classify(
                        NetDiagnosis.Inputs(
                            nowMs = now,
                            lossPermille = stats.lossPermille,
                            rttMs = stats.rttMs,
                            jitterMs = stats.jitterMs,
                            bufferMs = stats.bufferDelayMs,
                            fps = stats.fps,
                            targetFps = _castFps.value,
                            virtualNic = quality.phoneNetType == "vpn",
                            mediaFlowing = stats.fps > 0 || stats.kbps > 0
                        )
                    )
                    val health = when {
                        diag == DiagCode.HEALTHY && stats.fps <= 0 -> "unknown"
                        diag == DiagCode.HEALTHY -> "good"
                        diag == DiagCode.DEGRADED -> "degraded"
                        else -> "bad"
                    }
                    val sample = QualitySample(
                        t = now,
                        rttMs = rtt.valueOrNull,
                        lossPermille = loss.valueOrNull,
                        kbps = sent.valueOrNull,
                        fps = fps.valueOrNull
                    )
                    val history = (quality.history + sample).takeLast(QualityUi.MAX_HISTORY)
                    _cast.value = current.copy(
                        width = stats.width,
                        height = stats.height,
                        fps = stats.fps,
                        kbps = stats.kbps,
                        rttMs = stats.rttMs,
                        encoderName = stats.encoderName,
                        hardwareEncoder = stats.hardware,
                        targetKbps = stats.targetKbps,
                        peakKbps = stats.peakKbps,
                        scalePercent = stats.scalePercent,
                        lossPermille = stats.lossPermille,
                        jitterMs = stats.jitterMs,
                        bufferDelayMs = stats.bufferDelayMs,
                        quality = quality.copy(
                            mediaRttMs = rtt,
                            jitterMs = jitter,
                            lossPermille = loss,
                            sentKbps = sent,
                            targetKbps = Metric.of(stats.targetKbps, "abr", now),
                            encodedFps = fps,
                            encodeMs = encode,
                            nacks = Metric.of(stats.nacksReceived, "udp", now),
                            resends = Metric.of(stats.resends, "udp", now),
                            fragSent = if (stats.fragSent >= 0) Metric.of(stats.fragSent, "udp", now) else Metric.notMeasured(),
                            resolution = if (stats.width > 0) "${stats.width}×${stats.height}" else quality.resolution,
                            history = history,
                            health = health,
                            diagCode = diag.wire,
                            diagAdvice = diag.advice
                        )
                    )
                    maybeSendSenderStats(castId, stats, now)
                }

                override fun onAbrRestoreResult(changed: Boolean, message: String) {
                    if (!changed) return
                    Diag.log("手动恢复画质: $message")
                    emitNotice(message)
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

    /** 协议 §3.9：`sender.stats` 每 2s 上报一次发送端指标，电脑端只用于日志/质量面板 */
    private fun maybeSendSenderStats(
        castId: String,
        stats: CastSender.SenderStats,
        now: Long
    ) {
        if (now - lastSenderStatsAt < 2000L) return
        if (!allowedBySession(Capability.SCREEN_CAST)) return
        lastSenderStatsAt = now
        control.send(CastSender.statsMessage(castId, stats))
    }

    /**
     * 手动恢复画质（协议 §5.4）：分辨率回到 100%（若系统允许）、码率回到峰值。
     * Android 14+ 由 [CastSender] 保证只调码率、不重建 VirtualDisplay。
     */
    fun restoreQuality() {
        val sender = castSender
        if (sender == null) {
            emitNotice("当前没有进行中的投屏。")
            return
        }
        if (!allowedBySession(Capability.SCREEN_CAST)) {
            emitNotice("本次连接未授予投屏权限。")
            return
        }
        sender.restoreToPeak()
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
        // 接收端 screen.stats 不覆盖本地数值，只合并网络类型/诊断码等可选字段（协议 §3.9）。
        if (cast.dir == CastDirection.PHONE_TO_PC) {
            val netType = msg.optString("netType").takeIf { it.isNotEmpty() }
            val diagCode = msg.optString("diagCode").takeIf { it.isNotEmpty() }
            if (netType != null || diagCode != null) {
                _cast.value = cast.copy(
                    quality = cast.quality.copy(
                        pcNetType = netType ?: cast.quality.pcNetType,
                        diagCode = diagCode ?: cast.quality.diagCode
                    )
                )
            }
            return
        }
        val extraConnectMs = msg.optDouble("connectMs", -1.0)
        val extraReconnects = msg.optInt("reconnects", -1)
        val extraFragRecv = msg.optLong("fragRecv", -1L)
        _cast.value = cast.copy(
            width = msg.optInt("width", cast.width),
            height = msg.optInt("height", cast.height),
            fps = msg.optInt("fps", cast.fps),
            kbps = msg.optInt("kbps", cast.kbps),
            rttMs = msg.optInt("rttMs", cast.rttMs),
            quality = cast.quality.copy(
                decodedFps = Metric.of(msg.optInt("fps", cast.fps), "screen.stats"),
                decodeMs = msg.optDouble("decodeMs", -1.0).let {
                    if (it >= 0) Metric.of(it, "screen.stats") else Metric.notMeasured()
                },
                renderMs = msg.optDouble("renderMs", -1.0).let {
                    if (it >= 0) Metric.of(it, "screen.stats") else Metric.notMeasured()
                },
                fragRecv = if (extraFragRecv >= 0) Metric.of(extraFragRecv, "screen.stats") else Metric.notMeasured(),
                connectMs = if (extraConnectMs >= 0) Metric.of(extraConnectMs, "screen.stats") else cast.quality.connectMs,
                reconnects = if (extraReconnects >= 0) Metric.of(extraReconnects, "screen.stats") else cast.quality.reconnects,
                subnet = msg.optString("subnet").takeIf { it.isNotEmpty() } ?: cast.quality.subnet,
                pcNetType = msg.optString("netType").takeIf { it.isNotEmpty() } ?: cast.quality.pcNetType,
                diagCode = msg.optString("diagCode").takeIf { it.isNotEmpty() } ?: cast.quality.diagCode
            )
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
        val disconnect = DisconnectReason.fromMessage(message)
        _lastQuality.value = _cast.value.quality.copy(disconnectReason = disconnect.label)
        lastSenderStatsAt = 0L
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
            // 电脑端「恢复画质」入口（协议 §5.4）：与手机本地按钮执行同一逻辑
            "cast.abr_restore" -> handleAbrRestore(msg)
            "session.kick" -> handleSessionKick(msg)
            else -> {}
        }
    }

    /**
     * 电脑主动断开（协议 §3.9 扩展）：`code` 区分临时授权撤销 / 连接码作废 / 安全校验失败，
     * 旧电脑只给 `reason` 时沿用原文案兜底。
     */
    private fun handleSessionKick(msg: JSONObject) {
        val code = msg.optString("code").takeIf { it.isNotEmpty() }
        val reason = msg.optString("reason").takeIf { it.isNotEmpty() }
        val text = KickNotice.reason(code, reason)
        val classified = KickNotice.disconnectReason(code, reason)
        Diag.warn("会话被电脑断开 code=${code ?: "-"} reason=${reason ?: "-"} → ${classified.wire}")
        control.disconnect(text)
    }

    private fun handleAbrRestore(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || msg.optString("castId") != cast.castId) return
        if (!allowedBySession(Capability.SCREEN_CAST)) return
        restoreQuality()
    }

    /** 电脑端操控手机：注入点击/滑动/系统键（需无障碍服务） */
    private fun handleInputEvent(msg: JSONObject) {
        val cast = _cast.value
        if (!cast.active || cast.dir != CastDirection.PHONE_TO_PC) return
        val pc = control.pc ?: return
        // 被控端二次校验（§3.8）：① 本机安全开关允许远控；② 本机授予该电脑 remote.input；
        // ③ 无障碍服务在线。任一不满足即丢弃，不回执错误细节（避免向对端泄露本机策略）。
        if (!prefs.localAllowRemoteInput || !allowedLocally(pc.deviceId, Capability.REMOTE_INPUT)) {
            Diag.warn(
                "安全: 已丢弃 input.event，本机未授权远控 deviceId=${pc.deviceId} " +
                    "localAllow=${prefs.localAllowRemoteInput}"
            )
            return
        }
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
        if (!allowedBySession(Capability.REMOTE_INPUT)) return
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
        if (!allowedBySession(Capability.REMOTE_INPUT)) return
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
        if (!allowedBySession(Capability.REMOTE_INPUT)) return
        val castId = cast.castId ?: return
        control.send(
            JSONObject().put("t", "input.event").put("castId", castId).put("kind", "scroll")
                .put("x", nx.toDouble()).put("y", ny.toDouble()).put("dy", dy.toDouble())
        )
    }

    /* ------------------------------ 诊断包（协议 §6.4） ------------------------------ */

    fun suggestDiagFileName(): String = diagnostics.suggestFileName()

    /** 导出到 SAF 目标（用户选择位置），IO 线程生成并回读校验 */
    fun exportDiagnostics(uri: Uri) {
        scope.launch {
            emitNotice("正在生成诊断包…")
            val result = withContext(Dispatchers.IO) {
                runCatching { diagnostics.exportTo(uri) }
            }
            _logSizeBytes.value = Diag.logSizeBytes()
            result.fold(
                onSuccess = { emitNotice("诊断包已导出（${it.length() / 1024} KB）。") },
                onFailure = { emitNotice("诊断包导出失败：${it.message ?: "未知错误"}") }
            )
        }
    }

    /** 生成诊断包并通过 FileProvider 分享（只暴露 filesDir/diag） */
    fun shareDiagnostics(onReady: (Uri) -> Unit, onError: (String) -> Unit) {
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    val file = diagnostics.exportToLocalFile()
                    FileProvider.getUriForFile(
                        app,
                        "${app.packageName}.fileprovider",
                        file
                    )
                }
            }
            _logSizeBytes.value = Diag.logSizeBytes()
            result.fold(
                onSuccess = { uri -> onReady(uri) },
                onFailure = { onError(it.message ?: "生成诊断包失败") }
            )
        }
    }

    /** 只复制摘要文本（≤8 KB），不复制包内容 */
    fun copyDiagnosticsSummary() {
        runCatching {
            val text = diagnostics.summary()
            val cm = app.getSystemService(ClipboardManager::class.java)
            cm?.setPrimaryClip(ClipData.newPlainText("枫连诊断摘要", text))
            emitNotice("诊断摘要已复制到剪贴板。")
        }.onFailure {
            emitNotice("复制诊断摘要失败：${it.message ?: "未知错误"}")
        }
    }

    fun refreshLogSize() {
        _logSizeBytes.value = Diag.logSizeBytes()
    }

    fun clearAccessRecords() {
        accessStore.clear()
        _attempts.value = emptyList()
        emitNotice("连接记录已清空。")
    }

    fun accessRecordSizeBytes(): Long = accessStore.sizeBytes()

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
