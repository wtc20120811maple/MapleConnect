package tech.fengli.app.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FileDownload
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import tech.fengli.app.data.TrustedPc
import tech.fengli.app.classmode.ClassUser
import tech.fengli.app.net.TurnConfig
import tech.fengli.app.net.TurnConfigValidator
import tech.fengli.app.net.TurnValidation
import tech.fengli.app.session.AppSession

@Composable
fun MeScreen(
    session: AppSession,
    onExportDiag: () -> Unit = {},
    onShareDiag: () -> Unit = {}
) {
    val deviceName by session.deviceName.collectAsState()
    val autoAccept by session.autoAcceptFiles.collectAsState()
    val turnConfig by session.turnConfig.collectAsState()
    val trusted by session.trustedPcs.collectAsState()
    val classMode by session.classMode.collectAsState()
    val classUser by session.classUser.collectAsState()
    val allowScreenCast by session.localAllowScreenCast.collectAsState()
    val allowRemoteInput by session.localAllowRemoteInput.collectAsState()
    val allowFileTransfer by session.localAllowFileTransfer.collectAsState()
    val attempts by session.attempts.collectAsState()
    val logSize by session.logSizeBytes.collectAsState()
    var showRename by rememberSaveable { mutableStateOf(false) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        DeviceCard(
            name = deviceName,
            deviceId = session.identity.deviceId,
            onEdit = { showRename = true }
        )

        ClassModeCard(
            mode = classMode,
            user = classUser,
            onPersonal = { session.choosePersonal() },
            onClass = { session.enterClassMode() },
            onLogout = { session.logoutClass() }
        )

        SettingsCard(
            autoAccept = autoAccept,
            onAutoAcceptChange = { session.setAutoAcceptFiles(it) }
        )

        LocalSecurityCard(
            allowScreenCast = allowScreenCast,
            allowRemoteInput = allowRemoteInput,
            allowFileTransfer = allowFileTransfer,
            onScreenCast = { session.setLocalAllowScreenCast(it) },
            onRemoteInput = { session.setLocalAllowRemoteInput(it) },
            onFileTransfer = { session.setLocalAllowFileTransfer(it) }
        )

        TurnRelayCard(
            current = turnConfig,
            onSave = { url, username, credential ->
                session.saveTurnConfig(url, username, credential)
            }
        )

        TrustedPcsSection(
            trusted = trusted,
            onForget = { session.forgetPc(it) }
        )

        DiagnosticsCard(
            logSize = logSize,
            recordCount = attempts.size,
            onExport = onExportDiag,
            onShare = onShareDiag,
            onCopySummary = { session.copyDiagnosticsSummary() },
            onClearRecords = { session.clearAccessRecords() },
            onRefreshLogSize = { session.refreshLogSize() }
        )

        Surface(
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.surfaceContainer
        ) {
            Column(Modifier.padding(16.dp)) {
                Text(
                    "枫连 v${AppSession.VERSION}",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    "局域网内的手机与电脑协作工具。所有连接均经过端到端加密，文件在本机校验后保存。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
    }

    if (showRename) {
        RenameDialog(
            initial = deviceName,
            onDismiss = { showRename = false },
            onConfirm = { name ->
                showRename = false
                session.renameDevice(name)
            }
        )
    }
}

@Composable
private fun DeviceCard(name: String, deviceId: String, onEdit: () -> Unit) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(20.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                Modifier
                    .size(52.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(MaterialTheme.colorScheme.primary),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    Icons.Outlined.Person,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onPrimary
                )
            }
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    name,
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onPrimaryContainer
                )
                Text(
                    "设备标识 $deviceId",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onPrimaryContainer.copy(alpha = 0.7f)
                )
            }
            IconButton(onClick = onEdit) {
                Icon(
                    Icons.Outlined.Edit,
                    contentDescription = "修改名称",
                    tint = MaterialTheme.colorScheme.onPrimaryContainer
                )
            }
        }
    }
}

@Composable
private fun SettingsCard(autoAccept: Boolean, onAutoAcceptChange: (Boolean) -> Unit) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(vertical = 8.dp)) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    Icons.Outlined.FileDownload,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text("自动接收文件", style = MaterialTheme.typography.titleSmall)
                    Text(
                        "仅对已配对电脑生效；包含可执行文件时仍会询问。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                Switch(checked = autoAccept, onCheckedChange = onAutoAcceptChange)
            }
            HorizontalDivider(Modifier.padding(horizontal = 16.dp))
            SettingRow("控制端口", "47651")
            SettingRow("数据传输端口", "47654")
            SettingRow("文件保存位置", "下载/枫连接收")
        }
    }
}

@Composable
private fun SettingRow(label: String, value: String) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            label,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.weight(1f)
        )
        Text(
            value,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}

@Composable
private fun TurnRelayCard(
    current: TurnConfig,
    onSave: (String, String, String) -> String?
) {
    var url by rememberSaveable(current.url) { mutableStateOf(current.url) }
    var username by rememberSaveable(current.username) { mutableStateOf(current.username) }
    var credential by rememberSaveable(current.credential) { mutableStateOf(current.credential) }
    var saveError by rememberSaveable { mutableStateOf<String?>(null) }
    var saved by rememberSaveable { mutableStateOf(false) }
    val validation = TurnConfigValidator.validate(url, username, credential)
    val validationError = (validation as? TurnValidation.Invalid)?.message
    val statusColor = if (validationError != null || saveError != null) {
        MaterialTheme.colorScheme.error
    } else {
        MaterialTheme.colorScheme.onSurfaceVariant
    }
    val statusText = when {
        validationError != null -> validationError
        saveError != null -> saveError!!
        saved -> "已保存。"
        validation is TurnValidation.Enabled -> "配置有效：打洞失败时将尝试你自备的 TURN 中继。"
        else -> "当前留空：不启用中继，仅直连/打洞。"
    }
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                "TURN 中继（可选，自备 Coturn）",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold
            )
            Text(
                "本项目不提供官方 TURN。只有填写自备 TURN（如自建 Coturn）的地址、账号、凭证才启用中继；三项全部留空 = 不启用中继，仅直连/打洞。凭证仅保存在本机，不写入日志。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            OutlinedTextField(
                value = url,
                onValueChange = {
                    url = it
                    saveError = null
                    saved = false
                },
                label = { Text("TURN 地址") },
                placeholder = { Text("turn:turn.example.com:3478") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp)
            )
            OutlinedTextField(
                value = username,
                onValueChange = {
                    username = it
                    saveError = null
                    saved = false
                },
                label = { Text("TURN 账号") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp)
            )
            OutlinedTextField(
                value = credential,
                onValueChange = {
                    credential = it
                    saveError = null
                    saved = false
                },
                label = { Text("TURN 凭证") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp)
            )
            Text(
                statusText,
                style = MaterialTheme.typography.bodySmall,
                color = statusColor
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(
                    onClick = {
                        val error = onSave(url, username, credential)
                        saveError = error
                        saved = error == null
                        if (error == null) {
                            when (val result = validation) {
                                is TurnValidation.Enabled -> {
                                    url = result.config.url
                                    username = result.config.username
                                    credential = result.config.credential
                                }
                                is TurnValidation.Disabled -> {
                                    url = ""
                                    username = ""
                                    credential = ""
                                }
                                is TurnValidation.Invalid -> {}
                            }
                        }
                    }
                ) { Text("保存 TURN 配置") }
                TextButton(
                    onClick = {
                        url = ""
                        username = ""
                        credential = ""
                        val error = onSave("", "", "")
                        saveError = error
                        saved = error == null
                    }
                ) { Text("清空并禁用中继") }
            }
            Text(
                "打洞失败提示：${TurnConfigValidator.FALLBACK_HINT}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

@Composable
private fun TrustedPcsSection(trusted: List<TrustedPc>, onForget: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            "已配对电脑",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold
        )
        if (trusted.isEmpty()) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainer
            ) {
                Text(
                    "尚未配对电脑。完成首次配对后，电脑会显示在这里。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp)
                )
            }
        } else {
            trusted.forEach { pc ->
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.surfaceContainer
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 10.dp),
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
                                pc.lastHost,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        TextButton(onClick = { onForget(pc.deviceId) }) {
                            Text("解除配对")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LocalSecurityCard(
    allowScreenCast: Boolean,
    allowRemoteInput: Boolean,
    allowFileTransfer: Boolean,
    onScreenCast: (Boolean) -> Unit,
    onRemoteInput: (Boolean) -> Unit,
    onFileTransfer: (Boolean) -> Unit
) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(vertical = 8.dp)) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(
                    "本机安全",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    "这是被控端的独立开关：与电脑端连接码权限是双重校验，任一方拒绝即拒绝。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            SecurityRow(
                title = "允许电脑投屏到本机",
                subtitle = "电脑 → 手机（实验性）需要该授权",
                checked = allowScreenCast,
                onChange = onScreenCast
            )
            HorizontalDivider(Modifier.padding(horizontal = 16.dp))
            SecurityRow(
                title = "允许电脑远程操控本机",
                subtitle = "点击/滑动注入，依赖无障碍服务",
                checked = allowRemoteInput,
                onChange = onRemoteInput
            )
            HorizontalDivider(Modifier.padding(horizontal = 16.dp))
            SecurityRow(
                title = "允许电脑向本机发送文件",
                subtitle = "关闭后所有 file.offer 都会被拒绝",
                checked = allowFileTransfer,
                onChange = onFileTransfer
            )
        }
    }
}

@Composable
private fun SecurityRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onChange: (Boolean) -> Unit
) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(
                subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

@Composable
private fun DiagnosticsCard(
    logSize: Long,
    recordCount: Int,
    onExport: () -> Unit,
    onShare: () -> Unit,
    onCopySummary: () -> Unit,
    onClearRecords: () -> Unit,
    onRefreshLogSize: () -> Unit
) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                "诊断与日志",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold
            )
            Text(
                "诊断包含版本、系统、网络（IP 掩码）、配对记录（无连接码）、会话、质量与日志 tail；" +
                    "不含私钥、会话密钥、token、剪贴板与文件内容。默认只保存在本机。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Text(
                "投屏日志 ${formatBytes(logSize)}（自动轮转 2 MB × 3） · 连接记录 $recordCount 条",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = {
                    onRefreshLogSize()
                    onExport()
                }) { Text("导出诊断包") }
                TextButton(onClick = onShare) { Text("分享") }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = onCopySummary) { Text("复制摘要") }
                TextButton(onClick = onClearRecords) { Text("清空连接记录") }
            }
        }
    }
}

@Composable
private fun RenameDialog(initial: String, onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var text by rememberSaveable { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("修改设备名称") },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { if (it.length <= 40) text = it },
                singleLine = true,
                label = { Text("名称") },
                shape = RoundedCornerShape(14.dp)
            )
        },
        confirmButton = {
            TextButton(
                enabled = text.trim().isNotEmpty(),
                onClick = { onConfirm(text) }
            ) { Text("保存") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        }
    )
}

@Composable
private fun ClassModeCard(
    mode: String,
    user: ClassUser?,
    onPersonal: () -> Unit,
    onClass: () -> Unit,
    onLogout: () -> Unit
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainer
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(
                "使用模式",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold
            )
            when {
                mode == "class" && user != null -> {
                    Text(
                        "枫连 Class · ${user.className.ifBlank { user.classId }}",
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.primary
                    )
                    Text(
                        "身份：${user.roleLabel}（由集控服务器下发）",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Text(
                        "服务器：${user.server}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    TextButton(onClick = onLogout) { Text("退出 Class 身份") }
                }
                mode == "class" -> {
                    Text(
                        "枫连 Class（未完成扫码登录）",
                        style = MaterialTheme.typography.titleMedium
                    )
                    Text(
                        "集控面板在登录成功前不可见；身份由服务器下发，手机端不能切换。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = onClass) { Text("重新扫码登录") }
                        TextButton(onClick = onPersonal) { Text("切换个人模式") }
                    }
                }
                else -> {
                    Text(
                        "枫连个人（自由投屏）",
                        style = MaterialTheme.typography.titleMedium
                    )
                    Text(
                        "无集控权限；全部基础投屏、批注与文件传输可用。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    TextButton(onClick = onClass) { Text("进入 Class 模式") }
                }
            }
        }
    }
}
