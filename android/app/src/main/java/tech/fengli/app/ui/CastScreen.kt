package tech.fengli.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cast
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.ScreenShare
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material.icons.outlined.Wifi
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import android.content.Intent
import android.provider.Settings
import org.webrtc.EglBase
import org.webrtc.SurfaceViewRenderer
import tech.fengli.app.net.NetInfo
import tech.fengli.app.session.AnnotStroke
import tech.fengli.app.session.AppSession
import tech.fengli.app.session.CastDirection
import tech.fengli.app.session.CastUi
import tech.fengli.app.session.ConnPhase
import tech.fengli.app.session.DiagCode
import tech.fengli.app.session.Metric
import tech.fengli.app.session.QualityUi

@Composable
fun CastScreen(session: AppSession) {
    val connection by session.connection.collectAsState()
    val cast by session.castUi.collectAsState()
    val castFps by session.castFps.collectAsState()
    val castWidth by session.castWidth.collectAsState()
    val castBitrateMode by session.castBitrateMode.collectAsState()
    val castBitrateKbps by session.castBitrateKbps.collectAsState()
    val connected = connection.phase == ConnPhase.CONNECTED

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        if (!connected && !cast.active) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainer
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Icon(
                        Icons.Outlined.Wifi,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Text(
                        "请先在「连接」页连接电脑，然后再开始投屏。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }

        if (!cast.active) {
            CastQualityPanel(
                fps = castFps,
                maxWidth = castWidth,
                bitrateMode = castBitrateMode,
                bitrateKbps = castBitrateKbps,
                onFps = session::setCastFps,
                onWidth = session::setCastWidth,
                onBitrateMode = session::setCastBitrateMode,
                onBitrate = session::setCastBitrateKbps
            )
        }

        if (cast.active) {
            ActiveCastCard(session, cast)
            if (cast.dir == CastDirection.PHONE_TO_PC) {
                Spacer(Modifier.height(12.dp))
                QualityPanelCard(session, cast)
            }
        } else {
            val lastQuality by session.lastQuality.collectAsState()
            lastQuality?.let { last ->
                if (!last.diagCode.isNullOrEmpty()) {
                    LastQualityCard(last)
                    Spacer(Modifier.height(12.dp))
                }
            }
            CastOptionCard(
                icon = Icons.Outlined.ScreenShare,
                title = "手机投屏到电脑",
                description = "自研 RTP/UDP 低延迟内核：MediaCodec 硬编 H.264，Windows 端解码 GPU 渲染。电脑端会先弹窗确认，并支持随时停止。",
                buttonText = "开始投屏",
                enabled = connected,
                onClick = { session.startPhoneToPcCast() }
            )
            CastOptionCard(
                icon = Icons.Outlined.Computer,
                title = "电脑投屏到手机（实验性）",
                description = "在手机上查看电脑屏幕。电脑端会先开启隐私黑屏，手机端不会录制或保存画面。",
                buttonText = "开始接收（实验性）",
                warning = "实验性功能，不稳定性巨大，不建议现阶段投入生产环境",
                enabled = connected,
                onClick = { session.startPcToPhoneCast() }
            )
        }
    }
}

@Composable
private fun CastQualityPanel(
    fps: Int,
    maxWidth: Int,
    bitrateMode: String,
    bitrateKbps: Int,
    onFps: (Int) -> Unit,
    onWidth: (Int) -> Unit,
    onBitrateMode: (String) -> Unit,
    onBitrate: (Int) -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("帧率", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.weight(1f))
            listOf(30, 45, 60).forEach { f ->
                FilterChip(selected = fps == f, onClick = { onFps(f) }, label = { Text("$f fps") })
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("分辨率", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.weight(1f))
            FilterChip(selected = maxWidth == 1920, onClick = { onWidth(1920) }, label = { Text("1080P") })
            FilterChip(selected = maxWidth == 2560, onClick = { onWidth(2560) }, label = { Text("2K") })
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("编码", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.weight(1f))
            Text(
                "H.264 · 硬编优先 / 软编降级 · 1s 关键帧 · 无 B 帧",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("码率", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.weight(1f))
            FilterChip(
                selected = bitrateMode == "auto",
                onClick = { onBitrateMode("auto") },
                label = { Text("自动") }
            )
            FilterChip(
                selected = bitrateMode == "manual",
                onClick = { onBitrateMode("manual") },
                label = { Text("手动") }
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Slider(
                value = bitrateKbps.toFloat(),
                onValueChange = { onBitrate((it / 500f).toInt() * 500) },
                valueRange = 2000f..14000f,
                modifier = Modifier.weight(1f)
            )
            Text(
                "${"%.1f".format(bitrateKbps / 1000f)} Mbps",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        Text(
            if (bitrateMode == "auto")
                "自动模式（ABR）：拥塞/丢包/高 RTT 时自动降低目标码率，网络恢复后逐步回升；不中断投屏"
            else "手动模式：固定发送码率上限（仍保留 1s 关键帧与 NACK 重传）",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}

@Composable
private fun CastOptionCard(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    description: String,
    buttonText: String,
    enabled: Boolean,
    warning: String? = null,
    onClick: () -> Unit
) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(20.dp)) {
            Box(
                Modifier
                    .size(46.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(MaterialTheme.colorScheme.primaryContainer),
                contentAlignment = Alignment.Center
            ) {
                Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimaryContainer)
            }
            Spacer(Modifier.height(14.dp))
            Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(6.dp))
            Text(
                description,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            if (warning != null) {
                Spacer(Modifier.height(10.dp))
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.errorContainer
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            Icons.Outlined.WarningAmber,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.size(18.dp)
                        )
                        Text(
                            warning,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer
                        )
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = onClick,
                enabled = enabled,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                shape = RoundedCornerShape(14.dp)
            ) {
                Text(buttonText)
            }
        }
    }
}

@Composable
private fun ActiveCastCard(session: AppSession, cast: CastUi) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(18.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier
                        .size(42.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(MaterialTheme.colorScheme.primaryContainer),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.Outlined.Cast,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimaryContainer
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        when (cast.dir) {
                            CastDirection.PHONE_TO_PC -> "手机 → 电脑"
                            CastDirection.PC_TO_PHONE -> "电脑 → 手机（实验性）"
                            null -> "投屏"
                        },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        if (cast.phase.isNotEmpty()) cast.phase else "视频连接已建立",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                if (cast.blackout == "active") {
                    AssistChip(
                        onClick = {},
                        label = { Text("隐私黑屏") },
                        leadingIcon = {
                            Icon(
                                Icons.Outlined.Lock,
                                contentDescription = null,
                                modifier = Modifier.size(15.dp)
                            )
                        }
                    )
                }
            }

            val bitrateMode by session.castBitrateMode.collectAsState()
            if (cast.dir == CastDirection.PHONE_TO_PC && bitrateMode == "auto" && cast.abrDegraded) {
                Spacer(Modifier.height(10.dp))
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.tertiaryContainer
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            "已自动降档（分辨率 ${cast.scalePercent}%" +
                                (if (cast.peakKbps > 0) " / 码率 ${cast.targetKbps}kbps" else "") + "）",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onTertiaryContainer,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(onClick = { session.restoreQuality() }) { Text("恢复") }
                    }
                }
            } else if (cast.dir == CastDirection.PHONE_TO_PC && bitrateMode == "manual") {
                Spacer(Modifier.height(6.dp))
                Text(
                    "手动码率模式：ABR 不自动降档",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            if (cast.dir == CastDirection.PHONE_TO_PC) {
                Spacer(Modifier.height(10.dp))
                val context = LocalContext.current
                val controlReady = session.isRemoteControlAvailable()
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerHigh
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            Icons.Outlined.Computer,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Text(
                            if (controlReady) "电脑可远程操控本机" else "开启无障碍服务后，电脑可点击/滑动操控本机",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f)
                        )
                        if (!controlReady) {
                            TextButton(onClick = {
                                runCatching {
                                    context.startActivity(
                                        Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    )
                                }
                            }) { Text("开启") }
                        }
                    }
                }
            }

            if (cast.dir == CastDirection.PC_TO_PHONE) {
                Spacer(Modifier.height(14.dp))
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.errorContainer
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            Icons.Outlined.WarningAmber,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.size(18.dp)
                        )
                        Text(
                            "实验性功能，不稳定性巨大，不建议现阶段投入生产环境",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer
                        )
                    }
                }
                Spacer(Modifier.height(10.dp))
                RemoteVideo(session, cast)
                Spacer(Modifier.height(6.dp))
                Text(
                    "双指缩放/平移画面；单指轻点或拖动可操控电脑鼠标",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            if (cast.width > 0 || cast.fps > 0 || cast.kbps > 0) {
                Spacer(Modifier.height(14.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatTile("分辨率", if (cast.width > 0) "${cast.width}×${cast.height}" else "—", Modifier.weight(1f))
                    StatTile("帧率", if (cast.fps > 0) "${cast.fps} fps" else "—", Modifier.weight(1f))
                }
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatTile("码率", if (cast.kbps > 0) formatMbps(cast.kbps) else "—", Modifier.weight(1f))
                    StatTile("延迟", if (cast.rttMs > 0) "${cast.rttMs} ms" else "—", Modifier.weight(1f))
                }
            }

            if (cast.dir == CastDirection.PHONE_TO_PC && cast.encoderName.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                Text(
                    (if (cast.hardwareEncoder) "硬编" else "软编") + " · " + cast.encoderName +
                        " · 缩放 " + cast.scalePercent + "%" +
                        if (cast.lossPermille > 0) " · 丢包 ${cast.lossPermille / 10.0}%" else "",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            Spacer(Modifier.height(14.dp))
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.surfaceContainerHigh
            ) {
                Row(
                    Modifier.padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(
                        Icons.Outlined.Info,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Text(
                        when (cast.dir) {
                            CastDirection.PHONE_TO_PC ->
                                "自研 RTP/UDP 低延迟内核（1s 关键帧、NACK 重传、动态抖动缓冲）。投屏期间请勿输入密码等敏感信息，可在通知栏或此处停止投屏。"
                            CastDirection.PC_TO_PHONE ->
                                "电脑已开启隐私黑屏，投屏结束后会自动恢复桌面显示。"
                            null -> ""
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }

            Spacer(Modifier.height(14.dp))
            Button(
                onClick = { session.stopCast() },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = MaterialTheme.colorScheme.errorContainer,
                    contentColor = MaterialTheme.colorScheme.onErrorContainer
                )
            ) {
                Icon(Icons.Outlined.Stop, contentDescription = null)
                Spacer(Modifier.width(8.dp))
                Text("停止投屏")
            }
        }
    }
}

@Composable
private fun StatTile(label: String, value: String, modifier: Modifier = Modifier) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        modifier = modifier
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
            Text(
                label,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Text(
                value,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold
            )
        }
    }
}

@Composable
private fun RemoteVideo(session: AppSession, cast: CastUi) {
    val context = LocalContext.current
    val rendererEgl = remember { runCatching { EglBase.create() }.getOrNull() }
    val renderer = remember {
        runCatching {
            SurfaceViewRenderer(context).apply {
                setBackgroundColor(android.graphics.Color.BLACK)
                setEnableHardwareScaler(true)
            }
        }.getOrNull()
    }
    var initialized by remember { mutableStateOf(false) }
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    var lastTapAt by remember { mutableLongStateOf(0L) }

    val annotations by session.annotations.collectAsState()
    val colors = listOf("#FF5252", "#34A853", "#4285F4", "#F9AB00")
    var tool by remember { mutableStateOf("cursor") }
    var colorIdx by remember { mutableIntStateOf(0) }
    var currentStroke by remember { mutableStateOf<AnnotStroke?>(null) }
    var spot by remember { mutableStateOf<Offset?>(null) }
    var frozen by remember { mutableStateOf<Bitmap?>(null) }
    var magBitmap by remember { mutableStateOf<Bitmap?>(null) }
    var magRect by remember { mutableStateOf<android.graphics.Rect?>(null) }

    fun captureFrame(onBitmap: (Bitmap?) -> Unit) {
        val r = renderer
        if (r == null || r.width <= 0 || r.height <= 0) {
            onBitmap(null)
            return
        }
        try {
            val bmp = Bitmap.createBitmap(r.width, r.height, Bitmap.Config.ARGB_8888)
            PixelCopy.request(
                r,
                bmp,
                { result -> onBitmap(if (result == PixelCopy.SUCCESS) bmp else null) },
                Handler(Looper.getMainLooper())
            )
        } catch (_: Throwable) {
            onBitmap(null)
        }
    }

    fun clampView(o: Offset, s: Float, w: Float, h: Float): Offset {
        val maxX = w * (s - 1f) / 2f
        val maxY = h * (s - 1f) / 2f
        return Offset(o.x.coerceIn(-maxX, maxX), o.y.coerceIn(-maxY, maxY))
    }

    fun toNormalized(p: Offset, w: Float, h: Float, s: Float, o: Offset): Offset {
        val cx = w / 2f
        val cy = h / 2f
        val x = (cx + (p.x - cx - o.x) / s) / w
        val y = (cy + (p.y - cy - o.y) / s) / h
        return Offset(x.coerceIn(0f, 1f), y.coerceIn(0f, 1f))
    }

    Box(
        Modifier
            .fillMaxWidth()
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(16.dp))
            .background(Color.Black)
            .pointerInput(cast.castId, tool) {
                if (tool != "cursor") return@pointerInput
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    var last = down.position
                    var dragged = false
                    var multi = false
                    var lastCentroid: Offset? = null
                    var lastDistance = 0f
                    val startTime = System.currentTimeMillis()
                    while (true) {
                        val event = awaitPointerEvent()
                        val pressed = event.changes.filter { it.pressed }
                        if (pressed.isEmpty()) break
                        if (pressed.size >= 2) {
                            multi = true
                            val centroid = pressed.fold(Offset.Zero) { acc, ch -> acc + ch.position } /
                                pressed.size.toFloat()
                            val distance = (pressed[0].position - pressed[1].position).getDistance()
                            val prevC = lastCentroid
                            val prevD = lastDistance
                            if (prevC != null && prevD > 1f) {
                                val zoom = (distance / prevD).coerceIn(0.5f, 2f)
                                val newScale = (scale * zoom).coerceIn(1f, 4f)
                                scale = newScale
                                offset = clampView(
                                    offset + (centroid - prevC),
                                    newScale,
                                    size.width.toFloat().coerceAtLeast(1f),
                                    size.height.toFloat().coerceAtLeast(1f)
                                )
                            }
                            lastCentroid = centroid
                            lastDistance = distance
                            pressed.forEach { it.consume() }
                        } else if (!multi) {
                            val change = pressed.first()
                            last = change.position
                            if ((last - down.position).getDistance() > 12f) dragged = true
                            change.consume()
                        }
                    }
                    if (!multi) {
                        val widthPx = size.width.toFloat().coerceAtLeast(1f)
                        val heightPx = size.height.toFloat().coerceAtLeast(1f)
                        val ms = System.currentTimeMillis() - startTime
                        val now = System.currentTimeMillis()
                        val startNorm = toNormalized(down.position, widthPx, heightPx, scale, offset)
                        val endNorm = toNormalized(last, widthPx, heightPx, scale, offset)
                        if (dragged) {
                            session.sendRemoteSwipe(
                                startNorm.x, startNorm.y, endNorm.x, endNorm.y,
                                ms.coerceIn(80L, 1200L)
                            )
                        } else if (ms < 700) {
                            if (now - lastTapAt < 320L) {
                                scale = 1f
                                offset = Offset.Zero
                                lastTapAt = 0L
                            } else {
                                lastTapAt = now
                                session.sendRemoteTap(startNorm.x, startNorm.y)
                            }
                        }
                    }
                }
            }
            .pointerInput(cast.castId, tool) {
                if (tool == "cursor") return@pointerInput
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val w = size.width.toFloat().coerceAtLeast(1f)
                    val h = size.height.toFloat().coerceAtLeast(1f)
                    if (tool == "pen" || tool == "eraser") {
                        val erase = tool == "eraser"
                        val pts = mutableListOf<Pair<Float, Float>>()
                        fun addPoint(p: Offset) {
                            pts.add(
                                (p.x / w).coerceIn(0f, 1f) to (p.y / h).coerceIn(0f, 1f)
                            )
                            currentStroke = AnnotStroke(
                                pts.toList(), colors[colorIdx],
                                if (erase) 0.05f else 0.006f, erase
                            )
                        }
                        addPoint(down.position)
                        down.consume()
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                            if (!ch.pressed) break
                            addPoint(ch.position)
                            ch.consume()
                        }
                        if (pts.size > 1) {
                            session.addLocalStroke(
                                AnnotStroke(
                                    pts.toList(), colors[colorIdx],
                                    if (erase) 0.05f else 0.006f, erase
                                )
                            )
                        }
                        currentStroke = null
                    } else if (tool == "spotlight") {
                        spot = down.position
                        down.consume()
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                            if (!ch.pressed) break
                            spot = ch.position
                            ch.consume()
                        }
                        spot = null
                    } else if (tool == "magnifier") {
                        down.consume()
                        captureFrame { frame ->
                            if (frame != null) {
                                val fw = frame.width
                                val fh = frame.height
                                val cx = (down.position.x / w).coerceIn(0f, 1f) * fw
                                val cy = (down.position.y / h).coerceIn(0f, 1f) * fh
                                val rw = (fw / 3).coerceAtLeast(1)
                                val rh = (fh / 3).coerceAtLeast(1)
                                val left = (cx - rw / 2).toInt().coerceIn(0, (fw - rw).coerceAtLeast(0))
                                val top = (cy - rh / 2).toInt().coerceIn(0, (fh - rh).coerceAtLeast(0))
                                magRect = android.graphics.Rect(left, top, left + rw, top + rh)
                                magBitmap = frame
                            }
                        }
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                            if (!ch.pressed) break
                            ch.consume()
                        }
                    }
                }
            }
    ) {
        if (renderer != null) {
            AndroidView(
                factory = { renderer },
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        scaleX = scale
                        scaleY = scale
                        translationX = offset.x
                        translationY = offset.y
                    }
            )
        } else {
            Text(
                "当前设备无法初始化视频渲染",
                color = Color.White,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.align(Alignment.Center)
            )
        }

        frozen?.let { bmp ->
            Image(
                bitmap = bmp.asImageBitmap(),
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Fit
            )
        }

        Canvas(
            Modifier
                .fillMaxSize()
                .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
        ) {
            if (tool == "spotlight" && spot != null) {
                drawRect(Color(0xA6000000))
                drawCircle(
                    Color.Transparent,
                    radius = 90.dp.toPx(),
                    center = spot!!,
                    blendMode = BlendMode.Clear
                )
            }
            val toDraw = annotations + listOfNotNull(currentStroke)
            for (s in toDraw) {
                if (s.points.size < 2) continue
                val path = Path()
                s.points.forEachIndexed { i, (x, y) ->
                    if (i == 0) path.moveTo(x * size.width, y * size.height)
                    else path.lineTo(x * size.width, y * size.height)
                }
                val color = try {
                    Color(android.graphics.Color.parseColor(s.color))
                } catch (_: Exception) {
                    Color.Red
                }
                drawPath(
                    path,
                    color = color,
                    style = Stroke(width = (s.width * size.width).coerceAtLeast(1.5f)),
                    blendMode = if (s.erase) BlendMode.Clear else BlendMode.SrcOver
                )
            }
        }

        magBitmap?.let { bmp ->
            Canvas(Modifier.fillMaxSize()) {
                val src = magRect ?: return@Canvas
                val d = 160.dp.toPx()
                val left = size.width - d - 16.dp.toPx()
                val top = 16.dp.toPx()
                drawImage(
                    bmp.asImageBitmap(),
                    srcOffset = IntOffset(src.left, src.top),
                    srcSize = IntSize(src.width(), src.height()),
                    dstOffset = IntOffset(left.toInt(), top.toInt()),
                    dstSize = IntSize(d.toInt(), d.toInt())
                )
                drawRect(
                    Color.White,
                    topLeft = Offset(left, top),
                    size = androidx.compose.ui.geometry.Size(d, d),
                    style = Stroke(2.dp.toPx())
                )
            }
        }

        Row(
            Modifier
                .align(Alignment.BottomCenter)
                .horizontalScroll(rememberScrollState())
                .background(Color(0x99000000), RoundedCornerShape(16.dp))
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            listOf(
                "cursor" to "指针", "pen" to "画笔", "eraser" to "橡皮",
                "spotlight" to "聚光", "magnifier" to "放大"
            ).forEach { (key, label) ->
                FilterChip(
                    selected = tool == key,
                    onClick = {
                        tool = key
                        spot = null
                        if (key != "magnifier") magBitmap = null
                    },
                    label = { Text(label) }
                )
            }
            FilterChip(
                selected = false,
                onClick = { colorIdx = (colorIdx + 1) % colors.size },
                label = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier
                                .size(10.dp)
                                .background(
                                    Color(android.graphics.Color.parseColor(colors[colorIdx])),
                                    CircleShape
                                )
                        )
                        Spacer(Modifier.width(4.dp))
                        Text("颜色")
                    }
                }
            )
            TextButton(onClick = { session.clearLocalAnnotations() }) { Text("清屏") }
            TextButton(onClick = {
                if (frozen != null) {
                    frozen = null
                } else {
                    captureFrame { frame -> frozen = frame }
                }
            }) { Text(if (frozen != null) "解冻" else "冻结") }
            TextButton(onClick = {
                captureFrame { frame ->
                    if (frame != null) {
                        val ok = saveAnnotatedBitmap(context, frame, annotations)
                        session.showNotice(if (ok) "批注截图已保存到 下载/枫连批注" else "保存批注截图失败")
                    }
                }
            }) { Text("截图") }
        }

        if (cast.phase.isNotEmpty()) {
            Column(
                Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.55f)),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(28.dp),
                    strokeWidth = 3.dp,
                    color = Color.White
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    cast.phase,
                    color = Color.White,
                    style = MaterialTheme.typography.bodySmall,
                    textAlign = TextAlign.Center
                )
            }
        }
    }

    LaunchedEffect(cast.castId, cast.phase) {
        if (!initialized && renderer != null && rendererEgl != null) {
            runCatching {
                renderer.init(rendererEgl.eglBaseContext, null)
                initialized = true
            }.onFailure { tech.fengli.app.Diag.log("渲染器初始化失败: ${it.message}") }
        }
        if (initialized && renderer != null) session.bindCastRenderer(renderer)
    }

    DisposableEffect(Unit) {
        onDispose {
            session.unbindCastRenderer()
            if (initialized && renderer != null) {
                runCatching { renderer.release() }
            }
            rendererEgl?.let { runCatching { it.release() } }
        }
    }
}

/* ------------------------------ 连接质量面板（协议 §5 / §7.3） ------------------------------ */

@Composable
private fun QualityPanelCard(session: AppSession, cast: CastUi) {
    var expanded by rememberSaveable { mutableStateOf(true) }
    val connection by session.connection.collectAsState()
    val quality = cast.quality
    val controlRtt = connection.rttMs?.let { Metric.of(it, "control.ping") } ?: Metric.notMeasured()
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    "连接质量",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold
                )
                Spacer(Modifier.weight(1f))
                Text(
                    when (quality.health) {
                        "good" -> "良好"
                        "degraded" -> "较差"
                        "bad" -> "异常"
                        else -> "采集中"
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = when (quality.health) {
                        "good" -> MaterialTheme.colorScheme.primary
                        "degraded" -> MaterialTheme.colorScheme.tertiary
                        "bad" -> MaterialTheme.colorScheme.error
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                )
                Spacer(Modifier.width(6.dp))
                Text(
                    if (expanded) "收起" else "展开",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            DiagnosisBlock(quality)

            if (expanded) {
                Spacer(Modifier.height(8.dp))
                Sparkline(quality.history)
                Spacer(Modifier.height(4.dp))
                Text(
                    "趋势：最近 ${quality.history.size} 个采样（约 1s/点，最多 2 分钟）",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(8.dp))
                QualityMetricRow("延迟（控制面）", controlRtt, "ms")
                QualityMetricRow("延迟（媒体面）", quality.mediaRttMs, "ms")
                QualityMetricRow("抖动", quality.jitterMs, "ms")
                QualityMetricRow("丢包", quality.lossPermille, "‰")
                QualityMetricRow("发送码率", quality.sentKbps, " kbps")
                QualityMetricRow("目标码率", quality.targetKbps, " kbps")
                QualityMetricRow("可用带宽", quality.capacityKbps, " kbps")
                QualityMetricRow("帧率（编码）", quality.encodedFps, " fps")
                QualityMetricRow("编码耗时", quality.encodeMs, " ms", digits = 1)
                QualityMetricRow("解码耗时", quality.decodeMs, " ms", digits = 1)
                QualityMetricRow("渲染耗时", quality.renderMs, " ms", digits = 1)
                QualityMetricRow("UDP 重传", quality.resends, " 次")
                QualityMetricRow("NACK 请求", quality.nacks, " 次")
                QualityMetricRow("已发送分片", quality.fragSent, " 片")
                QualityMetricRow("连接耗时", quality.connectMs, " ms")
                QualityMetricRow("重连次数", quality.reconnects, " 次")
                QualityTextRow("分辨率", quality.resolution ?: "不可用")
                QualityTextRow("本机网络", NetInfo.label(quality.phoneNetType))
                QualityTextRow(
                    "电脑网络",
                    quality.pcNetType?.let { NetInfo.label(it) } ?: "不可用（电脑未上报）"
                )
                quality.subnet?.let { QualityTextRow("电脑网段", it) }
                QualityTextRow("断开原因", quality.disconnectReason ?: "会话进行中")
            }
        }
    }
}

@Composable
private fun DiagnosisBlock(quality: QualityUi) {
    val code = quality.diagCode?.let { DiagCode.fromWire(it) } ?: return
    if (code == DiagCode.HEALTHY) return
    val container = when (code) {
        DiagCode.DEGRADED -> MaterialTheme.colorScheme.tertiaryContainer
        else -> MaterialTheme.colorScheme.errorContainer
    }
    val content = when (code) {
        DiagCode.DEGRADED -> MaterialTheme.colorScheme.onTertiaryContainer
        else -> MaterialTheme.colorScheme.onErrorContainer
    }
    Spacer(Modifier.height(8.dp))
    Surface(shape = RoundedCornerShape(12.dp), color = container) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp)
        ) {
            Text(
                "网络诊断：${code.title}",
                style = MaterialTheme.typography.labelLarge,
                color = content,
                fontWeight = FontWeight.SemiBold
            )
            Text(
                quality.diagAdvice ?: code.advice,
                style = MaterialTheme.typography.bodySmall,
                color = content
            )
        }
    }
}

@Composable
private fun QualityMetricRow(
    label: String,
    metric: Metric,
    unit: String,
    digits: Int = 0
) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f)
        )
        if (metric is Metric.Unavailable) {
            Text(
                metricText(metric),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f)
            )
            Spacer(Modifier.width(4.dp))
            Text(
                "(${metricTooltip(metric)})",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f)
            )
        } else {
            Text(
                metricText(metric, unit, digits),
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium
            )
        }
    }
}

@Composable
private fun QualityTextRow(label: String, value: String) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f)
        )
        Text(value, style = MaterialTheme.typography.bodySmall)
    }
}

/** 极简 sparkline：RTT（主色）与丢包（错误色）两条折线，不引入图表库 */
@Composable
private fun Sparkline(history: List<tech.fengli.app.session.QualitySample>) {
    val primary = MaterialTheme.colorScheme.primary
    val error = MaterialTheme.colorScheme.error
    Canvas(
        Modifier
            .fillMaxWidth()
            .height(44.dp)
    ) {
        if (history.size < 2) return@Canvas
        val maxRtt = 200.0
        val maxLoss = 100.0
        val stepX = size.width / (history.size - 1)
        fun path(selector: (tech.fengli.app.session.QualitySample) -> Double?, max: Double): Path {
            val p = Path()
            var started = false
            history.forEachIndexed { index, sample ->
                val value = selector(sample)
                if (value == null) return@forEachIndexed
                val x = index * stepX
                val y = (size.height - (value.coerceIn(0.0, max) / max) * size.height).toFloat()
                if (!started) {
                    p.moveTo(x, y)
                    started = true
                } else {
                    p.lineTo(x, y)
                }
            }
            return p
        }
        drawPath(path({ it.rttMs }, maxRtt), color = primary, style = Stroke(width = 2f))
        drawPath(path({ it.lossPermille }, maxLoss), color = error, style = Stroke(width = 1.5f))
    }
}

@Composable
private fun LastQualityCard(quality: QualityUi) {
    val code = quality.diagCode?.let { DiagCode.fromWire(it) } ?: return
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainer
    ) {
        Column(Modifier.padding(14.dp)) {
            Text(
                "上次投屏诊断：${code.title}",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold
            )
            Text(
                code.advice,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            if (quality.disconnectReason != null) {
                Text(
                    "结束原因：${quality.disconnectReason}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Text(
                "可在「我的 → 诊断与日志」导出诊断包。",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}
