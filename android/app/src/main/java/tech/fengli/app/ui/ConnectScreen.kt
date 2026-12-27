package tech.fengli.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material.icons.outlined.Wifi
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import tech.fengli.app.net.Capabilities
import tech.fengli.app.net.CodeState
import tech.fengli.app.net.ConnectionAttempt
import tech.fengli.app.net.DiscoveredPc
import tech.fengli.app.session.AppSession
import tech.fengli.app.session.ConnPhase
import tech.fengli.app.session.ConnectionUi
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun ConnectScreen(session: AppSession, onScanQr: () -> Unit) {
    val connection by session.connection.collectAsState()
    var showPairCode by rememberSaveable { mutableStateOf(false) }
    var showCode by rememberSaveable { mutableStateOf(false) }

    val candidates = remember(connection.discovered, connection.lastHost, connection.lastPcName) {
        val byName = LinkedHashMap<String, DiscoveredPc>()
        for (pc in connection.discovered) {
            val key = pc.name.trim().ifBlank { pc.host }
            val prev = byName[key]
            if (prev == null || scoreHost(pc.host) > scoreHost(prev.host)) byName[key] = pc
        }
        val last = connection.lastHost
        if (last != null) {
            val displayName = connection.lastPcName ?: last
            if (byName.values.none { it.host == last || it.name == displayName }) {
                byName["last:$last"] = DiscoveredPc("last:$last", displayName, last, 47651)
            }
        }
        byName.values.toList()
    }

    LaunchedEffect(connection.phase) {
        when (connection.phase) {
            ConnPhase.NEED_CODE -> showCode = true
            ConnPhase.CONNECTED, ConnPhase.IDLE -> showCode = false
            else -> {}
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        connection.error?.let { error ->
            ErrorBanner(error)
        }

        when (connection.phase) {
            ConnPhase.CONNECTED -> ConnectedCard(session, connection)
            ConnPhase.CONNECTING, ConnPhase.NEED_CODE -> ConnectingCard(session, connection)
            ConnPhase.IDLE -> IdleCard(
                session = session,
                connection = connection,
                onScanQr = onScanQr,
                onPairCode = { showPairCode = true }
            )
        }

        DiscoveredSection(
            discovered = connection.discovered,
            connected = connection.phase == ConnPhase.CONNECTED,
            onRefresh = { session.restartDiscovery() },
            onConnect = { pc -> session.connect(pc.host, pc.port) }
        )

        val attempts by session.attempts.collectAsState()
        if (attempts.isNotEmpty()) {
            AccessRecordsSection(attempts)
        }
    }

    if (showPairCode) {
        PairCodeConnectDialog(
            candidates = candidates,
            onSearch = {
                session.restartDiscovery()
                session.probePc()
            },
            onDismiss = { showPairCode = false },
            onConfirm = { pc, code ->
                showPairCode = false
                session.connectAddress("${pc.host}:${pc.port}", code)
            }
        )
    }

    if (showCode && connection.phase == ConnPhase.NEED_CODE) {
        PairCodeDialog(
            pcName = connection.pcName ?: connection.pcIp ?: "电脑",
            onDismiss = {
                showCode = false
                session.cancelConnect()
            },
            onSubmit = { code -> session.submitCode(code) }
        )
    }
}

@Composable
private fun ErrorBanner(message: String) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.errorContainer
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Icon(
                Icons.Outlined.WarningAmber,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onErrorContainer
            )
            Text(
                message,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onErrorContainer
            )
        }
    }
}

@Composable
private fun IdleCard(
    session: AppSession,
    connection: ConnectionUi,
    onScanQr: () -> Unit,
    onPairCode: () -> Unit
) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(24.dp)) {
            Text(
                "连接电脑",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(Modifier.height(6.dp))
            Text(
                "在电脑上打开「枫连」，扫描二维码，或输入电脑屏幕上的 6 位配对码。请确保手机与电脑在同一 Wi-Fi，且电脑防火墙允许枫连访问专用网络。",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(20.dp))
            Button(
                onClick = onScanQr,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
                shape = RoundedCornerShape(16.dp)
            ) {
                Icon(Icons.Outlined.QrCodeScanner, contentDescription = null)
                Spacer(Modifier.width(8.dp))
                Text("扫描配对二维码")
            }
            Spacer(Modifier.height(10.dp))
            OutlinedButton(
                onClick = onPairCode,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
                shape = RoundedCornerShape(16.dp)
            ) {
                Icon(Icons.Outlined.Keyboard, contentDescription = null)
                Spacer(Modifier.width(8.dp))
                Text("输入配对码")
            }
            if (connection.lastHost != null) {
                Spacer(Modifier.height(6.dp))
                TextButton(
                    onClick = { session.connectLast() },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("重新连接 ${connection.lastPcName ?: connection.lastHost}")
                }
            }
        }
    }
}

@Composable
private fun ConnectingCard(session: AppSession, connection: ConnectionUi) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(20.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(30.dp),
                strokeWidth = 3.dp
            )
            Column(Modifier.weight(1f)) {
                Text(
                    if (connection.phase == ConnPhase.NEED_CODE) "请输入电脑上显示的连接码" else "正在连接电脑…",
                    style = MaterialTheme.typography.titleMedium
                )
                connection.pcIp?.let {
                    Text(
                        it,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
            TextButton(onClick = { session.cancelConnect() }) {
                Text("取消")
            }
        }
    }
}

@Composable
private fun ConnectedCard(session: AppSession, connection: ConnectionUi) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)
    ) {
        Column(Modifier.padding(20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier
                        .size(52.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .background(MaterialTheme.colorScheme.primary),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.Outlined.Computer,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimary
                    )
                }
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        connection.pcName ?: "电脑",
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onPrimaryContainer
                    )
                    Text(
                        connection.pcIp ?: "",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.7f)
                    )
                }
                AssistChip(
                    onClick = {},
                    label = { Text("已配对") },
                    leadingIcon = {
                        Icon(
                            Icons.Outlined.Lock,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp)
                        )
                    }
                )
            }
            Spacer(Modifier.height(16.dp))
            if (connection.permLimited) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.tertiaryContainer
                ) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp)
                    ) {
                        Text(
                            connection.permWarn
                                ?: "本次连接仅允许${Capabilities.describe(connection.permissions)}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onTertiaryContainer
                        )
                        val missing = Capabilities.missing(connection.permissions)
                        if (missing.isNotEmpty()) {
                            Text(
                                "未授权：" + missing.joinToString("、") { it.label } +
                                    "。如需使用请在电脑端调整授权后重连。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onTertiaryContainer
                            )
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val rtt = connection.rttMs
                InfoChip("延迟", if (rtt != null) "${rtt}ms" else "测量中")
                InfoChip("加密", "AES-256-GCM")
                connection.connectMs?.let { InfoChip("握手", "${it}ms") }
            }
            Spacer(Modifier.height(16.dp))
            OutlinedButton(
                onClick = { session.disconnect() },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                shape = RoundedCornerShape(16.dp)
            ) {
                Icon(Icons.Outlined.LinkOff, contentDescription = null)
                Spacer(Modifier.width(8.dp))
                Text("断开连接")
            }
        }
    }
}

@Composable
private fun InfoChip(label: String, value: String) {
    Surface(
        shape = RoundedCornerShape(50),
        color = MaterialTheme.colorScheme.surface.copy(alpha = 0.55f)
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.65f)
            )
            Text(
                value,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onPrimaryContainer
            )
        }
    }
}

@Composable
private fun DiscoveredSection(
    discovered: List<DiscoveredPc>,
    connected: Boolean,
    onRefresh: () -> Unit,
    onConnect: (DiscoveredPc) -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "附近的电脑",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(Modifier.weight(1f))
            IconButton(onClick = onRefresh) {
                Icon(Icons.Outlined.Refresh, contentDescription = "重新搜索")
            }
        }
        if (discovered.isEmpty()) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainer
            ) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Icon(
                        Icons.Outlined.Wifi,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "暂未发现电脑",
                        style = MaterialTheme.typography.titleSmall
                    )
                    Text(
                        "请确认电脑端已打开「枫连」，并与手机连接到同一 Wi-Fi。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center
                    )
                }
            }
        } else {
            discovered.forEach { pc ->
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.surfaceContainer,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable(enabled = !connected) { onConnect(pc) }
                ) {
                    Row(
                        Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            Icons.Outlined.Computer,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary
                        )
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(pc.name, style = MaterialTheme.typography.titleSmall)
                            Text(
                                pc.host,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        TextButton(onClick = { onConnect(pc) }, enabled = !connected) {
                            Text("连接")
                        }
                    }
                }
            }
        }
    }
}

private fun scoreHost(host: String): Int = when {
    host.startsWith("192.168.") -> 3
    host.startsWith("10.") -> 2
    host.startsWith("172.") -> 1
    else -> 0
}

@Composable
private fun OtpCodeInput(code: String, onCodeChange: (String) -> Unit) {    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { focusRequester.requestFocus() } }
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            repeat(6) { index ->
                if (index == 3) {
                    Text(
                        "—",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 1.dp)
                    )
                }
                val char = code.getOrNull(index)
                val active = code.length < 6 && index == code.length
                Box(
                    Modifier
                        .weight(1f)
                        .height(48.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .border(
                            width = if (active) 1.6.dp else 1.dp,
                            color = if (active) MaterialTheme.colorScheme.primary
                            else MaterialTheme.colorScheme.outlineVariant,
                            shape = RoundedCornerShape(10.dp)
                        )
                        .clickable { runCatching { focusRequester.requestFocus() } },
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        char?.toString() ?: "",
                        style = MaterialTheme.typography.titleLarge,
                        color = MaterialTheme.colorScheme.onSurface
                    )
                }
            }
        }
        BasicTextField(
            value = code,
            onValueChange = { input -> onCodeChange(input.filter { it.isDigit() }.take(6)) },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
            textStyle = androidx.compose.ui.text.TextStyle(color = Color.Transparent),
            cursorBrush = androidx.compose.ui.graphics.SolidColor(Color.Transparent),
            modifier = Modifier
                .size(1.dp)
                .alpha(0f)
                .focusRequester(focusRequester)
        )
    }
}

@Composable
private fun PairCodeConnectDialog(
    candidates: List<DiscoveredPc>,
    onSearch: () -> Unit,
    onDismiss: () -> Unit,
    onConfirm: (DiscoveredPc, String) -> Unit
) {
    var code by rememberSaveable { mutableStateOf("") }
    var selectedKey by rememberSaveable { mutableStateOf(candidates.firstOrNull()?.serviceName ?: "") }
    LaunchedEffect(candidates) {
        if (candidates.none { it.serviceName == selectedKey }) {
            selectedKey = candidates.firstOrNull()?.serviceName ?: ""
        }
    }
    val selected = candidates.firstOrNull { it.serviceName == selectedKey } ?: candidates.firstOrNull()
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("输入配对码") },
        text = {
            Column {
                Text(
                    "配对码显示在电脑端「枫连」首页，6 位数字，5 分钟内有效。无需输入 IP 地址。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(12.dp))
                if (candidates.isEmpty()) {
                    Text(
                        "暂未发现电脑。请确认电脑端已打开「枫连」并与手机连接同一 Wi-Fi。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.error
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedButton(onClick = onSearch) {
                        Icon(Icons.Outlined.Refresh, contentDescription = null)
                        Spacer(Modifier.width(6.dp))
                        Text("搜索电脑")
                    }
                } else {
                    Text("选择电脑", style = MaterialTheme.typography.titleSmall)
                    candidates.forEach { pc ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .clickable { selectedKey = pc.serviceName }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            RadioButton(
                                selected = pc.serviceName == selectedKey,
                                onClick = { selectedKey = pc.serviceName }
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(pc.name, style = MaterialTheme.typography.bodyLarge)
                        }
                    }
                    TextButton(onClick = onSearch) { Text("重新搜索") }
                }
                Spacer(Modifier.height(8.dp))
                OtpCodeInput(code) { code = it }
            }
        },
        confirmButton = {
            TextButton(
                enabled = code.length == 6 && selected != null,
                onClick = { selected?.let { onConfirm(it, code) } }
            ) { Text("连接") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        }
    )
}

@Composable
private fun PairCodeDialog(
    pcName: String,
    onDismiss: () -> Unit,
    onSubmit: (String) -> Unit
) {
    var code by rememberSaveable { mutableStateOf("") }
    var submitted by rememberSaveable { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("输入连接码") },
        text = {
            Column {
                Text(
                    "首次连接需要在电脑「$pcName」上确认配对，请输入电脑屏幕上显示的 6 位连接码。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(14.dp))
                OtpCodeInput(code) { code = it }
                if (submitted) {
                    Spacer(Modifier.height(10.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            "正在验证…",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = code.length == 6 && !submitted,
                onClick = {
                    submitted = true
                    onSubmit(code)
                }
            ) { Text("配对") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !submitted) { Text("取消") }
        }
    )
}

/** 连接记录（协议 §7.3）：最近 20 条，六态徽标 + 失败原因中文解释 */
@Composable
private fun AccessRecordsSection(attempts: List<ConnectionAttempt>) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "连接记录",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(Modifier.weight(1f))
            Text(
                "最近 ${minOf(attempts.size, 20)} 条",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        attempts.take(20).forEach { attempt -> AccessRecordRow(attempt) }
    }
}

@Composable
private fun AccessRecordRow(attempt: ConnectionAttempt) {
    val state = attempt.state
    val color = when (state) {
        CodeState.USED -> MaterialTheme.colorScheme.primary
        CodeState.BINDING_MISMATCH -> MaterialTheme.colorScheme.tertiary
        CodeState.EXPIRED -> MaterialTheme.colorScheme.tertiary
        CodeState.REVOKED, CodeState.FAILED -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceContainer
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 10.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Surface(
                    shape = RoundedCornerShape(50),
                    color = color.copy(alpha = 0.12f)
                ) {
                    Text(
                        attempt.stateLabel(),
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        style = MaterialTheme.typography.labelSmall,
                        color = color
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    attempt.pcName ?: attempt.host ?: "电脑",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.weight(1f),
                    maxLines = 1
                )
                Text(
                    formatAttemptTime(attempt.startedAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Spacer(Modifier.height(2.dp))
            Text(
                attempt.reasonText(),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            val connectMs = attempt.connectMs
            if (connectMs != null && connectMs > 0) {
                Text(
                    "握手耗时 ${connectMs}ms",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
    }
}

private fun formatAttemptTime(timestamp: Long): String {
    if (timestamp <= 0) return ""
    return SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(timestamp))
}
