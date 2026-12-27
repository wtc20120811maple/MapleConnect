package tech.fengli.app.diag

import android.app.Application
import android.net.Uri
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import tech.fengli.app.Diag
import tech.fengli.app.crypto.FengliCrypto
import tech.fengli.app.net.Capabilities
import tech.fengli.app.net.NetInfo
import tech.fengli.app.session.AppSession
import tech.fengli.app.session.Metric
import tech.fengli.app.session.NetDiagnosis
import tech.fengli.app.util.Redact
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * 诊断包生成器（协议 §6）。
 *
 * 采集范围严格按白名单：版本/系统、网络（IP 掩码）、配对与授权（无码值）、会话、质量、
 * 配置摘要（剔除 TURN 凭证）、日志 tail、崩溃索引；**不读取用户文件、剪贴板、私钥与会话密钥**。
 */
class DiagnosticsExporter(
    private val app: Application,
    private val session: AppSession
) {
    private val stampFormat = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)

    fun suggestFileName(): String = "fengli-diag-android-${stampFormat.format(Date())}.zip"

    private fun diagDir(): File = File(app.filesDir, "diag").apply { mkdirs() }

    /** 导出到 SAF 目标；先在本机生成并回读校验，再复制，失败抛出异常由 UI 提示 */
    fun exportTo(uri: Uri): File {
        val local = exportToLocalFile()
        app.contentResolver.openOutputStream(uri)?.use { out ->
            local.inputStream().use { it.copyTo(out) }
        } ?: throw IllegalStateException("无法写入所选位置")
        Diag.logExport("saf", true, "size=${local.length()}")
        return local
    }

    /** 生成本地诊断包（filesDir/diag），只保留最近 3 个 */
    fun exportToLocalFile(): File {
        val name = suggestFileName()
        val target = File(diagDir(), name)
        val entries = collect()
        val manifest = JSONObject()
            .put("platform", "android")
            .put("appVersion", AppSession.VERSION)
            .put("generatedAt", System.currentTimeMillis())
            .put("generatedAtText", isoNow())
            .put("redaction", "standard")
            .put("device", JSONObject().put("model", Build.MODEL).put("android", Build.VERSION.RELEASE))
            .put("diagCode", session.qualitySnapshot().diagCode ?: "")
        DiagPackage.build(target, entries, manifest)
        pruneOld()
        Diag.logExport("local", true, "size=${target.length()} files=${entries.size}")
        return target
    }

    /** 摘要：仅版本/平台/计数/最近失败/质量聚合/诊断结论/auditId 前 5 条（≤8 KB） */
    fun summary(): String {
        val connection = session.connection.value
        val quality = session.qualitySnapshot()
        val attempts = session.attempts.value
        val diag = quality.diagCode?.let { tech.fengli.app.session.DiagCode.fromWire(it) }
        val agg = NetDiagnosis.aggregate(quality.history)
        val builder = StringBuilder()
        builder.appendLine("枫连诊断摘要（Android）")
        builder.appendLine("版本：${AppSession.VERSION}（${Build.VERSION.RELEASE} / SDK ${Build.VERSION.SDK_INT}）")
        builder.appendLine("生成时间：${isoNow()}")
        builder.appendLine("连接状态：${if (connection.phase.name == "CONNECTED") "已连接" else "未连接"}")
        builder.appendLine("权限：${Capabilities.describe(connection.permissions)}${if (connection.permLimited) "（受限）" else ""}")
        builder.appendLine("连接记录：${attempts.size} 条")
        attempts.firstOrNull { it.result != "success" }?.let {
            builder.appendLine("最近失败：${it.stateLabel()} · ${it.reasonText()}")
        }
        builder.appendLine(
            "质量：RTT均值=${fmt(agg.rttAvg)}ms 峰值=${fmt(agg.rttPeak)}ms " +
                "丢包均值=${fmt(agg.lossAvg)}‰ 峰值=${fmt(agg.lossPeak)}‰ 样本=${agg.samples}"
        )
        builder.appendLine("诊断结论：${diag?.title ?: "无"}（${diag?.wire ?: "n/a"}）")
        val audits = attempts.take(5).map { it.auditId }.filter { it.isNotBlank() }
        if (audits.isNotEmpty()) builder.appendLine("最近审计 ID：${audits.joinToString(", ")}")
        return builder.toString().take(8 * 1024)
    }

    private fun fmt(value: Double?): String =
        if (value == null) "不可用" else "%.1f".format(value)

    private fun isoNow(): String {
        val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.US)
        format.timeZone = TimeZone.getDefault()
        return format.format(Date())
    }

    private fun pruneOld() {
        val files = diagDir().listFiles { f -> f.isFile && f.name.endsWith(".zip") }
            ?.sortedByDescending { it.lastModified() } ?: return
        files.drop(3).forEach { runCatching { it.delete() } }
    }

    /* ------------------------------ 内容采集 ------------------------------ */

    private fun collect(): List<DiagPackage.Entry> {
        val entries = ArrayList<DiagPackage.Entry>()
        entries.add(DiagPackage.Entry("README.txt", readme().toByteArray()))
        entries.add(DiagPackage.Entry("summary.txt", summary().toByteArray()))
        entries.add(DiagPackage.Entry("system.json", systemJson().toString(2).toByteArray()))
        entries.add(DiagPackage.Entry("network.json", networkJson().toString(2).toByteArray()))
        entries.add(DiagPackage.Entry("pairing.json", pairingJson().toString(2).toByteArray()))
        entries.add(DiagPackage.Entry("sessions.json", sessionsJson().toString(2).toByteArray()))
        entries.add(DiagPackage.Entry("quality.json", qualityJson().toString(2).toByteArray()))
        entries.add(DiagPackage.Entry("config.json", configJson().toString(2).toByteArray()))
        entries.add(DiagPackage.Entry("logs/cast-log.txt", Redact.scrubText(Diag.tail(DiagPackage.MAX_LOG_TAIL_BYTES)).toByteArray()))
        val exportLog = Diag.exportLogTail()
        if (exportLog.isNotBlank()) {
            entries.add(DiagPackage.Entry("logs/diag-export.log", Redact.scrubText(exportLog).toByteArray()))
        }
        entries.add(DiagPackage.Entry("crash/crash-index.json", crashJson().toString(2).toByteArray()))
        return entries
    }

    private fun readme(): String = """
        枫连诊断包（Android）
        ============================
        本文件用于在反馈问题时提供可复现的技术信息，由枫连手机端自动生成。

        目录说明
        - manifest.json       生成时间、平台、版本、脱敏档位、文件清单与 sha256
        - checksums.sha256    全部文件的校验和（回读校验通过后才会产出本包）
        - summary.txt         人类可读摘要，可直接复制
        - system.json         版本、设备型号、ABI、内存、屏幕、时区、语言
        - network.json        网络类型、出口网卡、网段（IP 已掩码）
        - pairing.json        已配对设备（名称/公钥指纹）与最近连接记录（IP 已掩码）
        - sessions.json       当前会话与投屏状态、重连次数、断开原因
        - quality.json        质量指标与历史聚合、诊断结论
        - config.json         设置摘要（不含 TURN 凭证、密钥与 token）
        - logs/cast-log.txt   投屏日志 tail（已脱敏，单文件 ≤4 MB）
        - crash/crash-index.json 崩溃摘要（不含堆栈与 .dmp）

        脱敏说明
        - 从不包含：完整连接码、二维码内容、私钥、公钥原文、会话密钥、文件密钥、
          transport token、TURN 凭证、剪贴板内容、用户文件内容。
        - 设备名保留首字（如「小*」），IP 默认掩码为 a.b.*.*。
        - 默认不包含崩溃转储文件。

        本包仅保存在本机，只有你主动分享/上传时才会离开设备。
    """.trimIndent()

    private fun systemJson(): JSONObject {
        val metrics = app.resources.displayMetrics
        return JSONObject()
            .put("appVersion", AppSession.VERSION)
            .put("packageName", app.packageName)
            .put("model", Build.MODEL)
            .put("manufacturer", Build.MANUFACTURER)
            .put("androidRelease", Build.VERSION.RELEASE)
            .put("sdkInt", Build.VERSION.SDK_INT)
            .put("abis", JSONArray(Build.SUPPORTED_ABIS.toList()))
            .put("cpus", Runtime.getRuntime().availableProcessors())
            .put("maxMemoryMb", Runtime.getRuntime().maxMemory() / (1024 * 1024))
            .put("screen", JSONObject().put("width", metrics.widthPixels).put("height", metrics.heightPixels).put("dpi", metrics.densityDpi))
            .put("timezone", TimeZone.getDefault().id)
            .put("locale", Locale.getDefault().toString())
    }

    private fun networkJson(): JSONObject {
        val snap = NetInfo.snapshot(app)
        val addresses = JSONArray()
        snap.addresses.forEach { addresses.put(Redact.maskCidr(it)) }
        val pc = session.connection.value
        return JSONObject()
            .put("netType", snap.type)
            .put("netTypeLabel", NetInfo.label(snap.type))
            .put("interface", snap.iface ?: "")
            .put("subnet", Redact.maskCidr(snap.subnet ?: ""))
            .put("virtual", snap.virtual)
            .put("addresses", addresses)
            .put("peer", JSONObject().put("host", Redact.maskIp(pc.pcIp ?: "")))
            .put("controlPort", 47651)
            .put("dataPort", 47654)
    }

    private fun pairingJson(): JSONObject {
        val trusted = JSONArray()
        session.prefs.listTrusted().forEach { pc ->
            trusted.put(
                JSONObject()
                    .put("deviceId", pc.deviceId)
                    .put("name", Redact.maskDeviceName(pc.name))
                    .put("pubKeyFingerprint", fingerprint(pc.publicKey))
                    .put("pairedAt", pc.pairedAt)
                    .put("lastSeenAt", pc.lastSeenAt)
                    .put("perm", Capabilities.toWire(pc.perm))
                    .put("permRequested", Capabilities.toWire(pc.permRequested))
                    .put("grantId", pc.grantId ?: "")
                    .put("grantSource", pc.grantSource)
                    .put("revokedAt", JSONObject.NULL)
            )
        }
        val attemptsArray = JSONArray()
        session.attempts.value.take(50).forEach { attemptsArray.put(tech.fengli.app.net.ConnectionAttempt.redacted(it)) }
        val connection = session.connection.value
        return JSONObject()
            .put("devices", trusted)
            .put("attempts", attemptsArray)
            .put("session", JSONObject()
                .put("perm", Capabilities.toWire(connection.permissions))
                .put("permRequested", Capabilities.toWire(connection.permissions))
                .put("limited", connection.permLimited)
                .put("grantId", session.permGrantId() ?: "")
                .put("codeId", session.permCodeId() ?: "")
                .put("connectMs", connection.connectMs ?: -1)
            )
            .put("localPolicy", JSONObject()
                .put("allowScreenCast", session.prefs.localAllowScreenCast)
                .put("allowRemoteInput", session.prefs.localAllowRemoteInput)
                .put("allowFileTransfer", session.prefs.localAllowFileTransfer)
            )
    }

    private fun sessionsJson(): JSONObject {
        val connection = session.connection.value
        val cast = session.castUi.value
        return JSONObject()
            .put("connected", connection.phase.name == "CONNECTED")
            .put("peer", JSONObject()
                .put("name", Redact.maskDeviceName(connection.pcName ?: ""))
                .put("host", Redact.maskIp(connection.pcIp ?: ""))
                .put("trusted", connection.trusted)
            )
            .put("connectMs", connection.connectMs ?: -1)
            .put("reconnects", session.reconnectCount())
            .put("cast", JSONObject()
                .put("active", cast.active)
                .put("direction", cast.dir?.wire ?: "")
                .put("width", cast.width)
                .put("height", cast.height)
                .put("fps", cast.fps)
                .put("targetKbps", cast.targetKbps)
                .put("scalePercent", cast.scalePercent)
                .put("encoder", cast.encoderName)
                .put("hardware", cast.hardwareEncoder)
                .put("disconnectReason", cast.quality.disconnectReason ?: "")
            )
    }

    private fun qualityJson(): JSONObject {
        val quality = session.qualitySnapshot()
        val agg = NetDiagnosis.aggregate(quality.history)
        val history = JSONArray()
        quality.history.takeLast(300).forEach { sample ->
            history.put(
                JSONObject()
                    .put("t", sample.t)
                    .put("rttMs", sample.rttMs ?: JSONObject.NULL)
                    .put("lossPermille", sample.lossPermille ?: JSONObject.NULL)
                    .put("kbps", sample.kbps ?: JSONObject.NULL)
                    .put("fps", sample.fps ?: JSONObject.NULL)
            )
        }
        return JSONObject()
            .put("latency", JSONObject().put("controlRttMs", metricJson(quality.controlRttMs)).put("mediaRttMs", metricJson(quality.mediaRttMs)))
            .put("jitterMs", metricJson(quality.jitterMs))
            .put("lossPermille", metricJson(quality.lossPermille))
            .put("bandwidth", JSONObject()
                .put("sentKbps", metricJson(quality.sentKbps))
                .put("targetKbps", metricJson(quality.targetKbps))
                .put("recvKbps", metricJson(quality.recvKbps))
                .put("capacityKbps", metricJson(quality.capacityKbps))
            )
            .put("fps", JSONObject().put("encoded", metricJson(quality.encodedFps)).put("decoded", metricJson(quality.decodedFps)))
            .put("resolution", quality.resolution ?: "")
            .put("encodeMs", metricJson(quality.encodeMs))
            .put("decodeMs", metricJson(quality.decodeMs))
            .put("renderMs", metricJson(quality.renderMs))
            .put("udp", JSONObject()
                .put("nacks", metricJson(quality.nacks))
                .put("resends", metricJson(quality.resends))
                .put("fragSent", metricJson(quality.fragSent))
                .put("fragRecv", metricJson(quality.fragRecv))
            )
            .put("connectMs", metricJson(quality.connectMs))
            .put("reconnects", metricJson(quality.reconnects))
            .put("net", JSONObject().put("phone", quality.phoneNetType).put("pc", quality.pcNetType ?: ""))
            .put("health", quality.health)
            .put("diagCode", quality.diagCode ?: "")
            .put("aggregate", JSONObject()
                .put("rttAvg", agg.rttAvg ?: JSONObject.NULL)
                .put("rttPeak", agg.rttPeak ?: JSONObject.NULL)
                .put("lossAvg", agg.lossAvg ?: JSONObject.NULL)
                .put("lossPeak", agg.lossPeak ?: JSONObject.NULL)
                .put("fpsAvg", agg.fpsAvg ?: JSONObject.NULL)
                .put("samples", agg.samples)
                .put("degradedSamples", agg.degradedSamples)
            )
            .put("history", history)
    }

    private fun configJson(): JSONObject {
        val prefs = session.prefs
        val turnEnabled = prefs.turnUrl.isNotBlank()
        return JSONObject()
            .put("deviceName", Redact.maskDeviceName(prefs.deviceName))
            .put("castFps", prefs.castFps)
            .put("castWidth", prefs.castWidth)
            .put("castCodec", prefs.castCodec)
            .put("castBitrateMode", prefs.castBitrateMode)
            .put("castBitrateKbps", prefs.castBitrateKbps)
            .put("autoAcceptFiles", prefs.autoAcceptFiles)
            .put("classMode", prefs.classMode)
            .put("turn", if (turnEnabled) "enabled" else "disabled")
            .put("receiveDir", "<redacted:path>")
            .put("clipboard", "not_collected")
            .put("schemaVersion", prefs.schemaVersion)
    }

    private fun crashJson(): JSONObject {
        val entries = JSONArray()
        Diag.crashSummary().forEach { line ->
            entries.put(JSONObject().put("entry", Redact.scrubText(line)))
        }
        return JSONObject()
            .put("dumpsIncluded", false)
            .put("count", entries.length())
            .put("entries", entries)
    }

    private fun metricJson(metric: Metric): JSONObject = when (metric) {
        is Metric.Value -> JSONObject().put("v", metric.v).put("src", metric.src).put("at", metric.at)
        is Metric.Unavailable -> JSONObject().put("v", JSONObject.NULL).put("reason", metric.reason.name.lowercase(Locale.US))
    }

    private fun fingerprint(publicKeyB64: String): String = try {
        FengliCrypto.sha256Hex(FengliCrypto.unb64(publicKeyB64))
    } catch (_: Throwable) {
        ""
    }
}
