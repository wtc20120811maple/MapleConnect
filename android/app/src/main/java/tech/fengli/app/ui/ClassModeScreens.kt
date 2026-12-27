package tech.fengli.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.res.imageResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import tech.fengli.app.R
import tech.fengli.app.session.AppSession

/** 顶层模式闸门：未选择模式 → 模式选择；Class 未登录 → 扫码登录；否则进入原有应用 */
@Composable
fun RootGate(
    session: AppSession,
    onScanQr: () -> Unit,
    onExportDiag: () -> Unit = {},
    onShareDiag: () -> Unit = {}
) {
    val mode by session.classMode.collectAsState()
    val user by session.classUser.collectAsState()
    val showChangelog by session.showChangelog.collectAsState()
    when {
        mode.isEmpty() -> ModeSelectScreen(session)
        mode == "class" && user == null -> ClassLoginScreen(session, onScanQr)
        else -> AppRoot(session, onScanQr, onExportDiag, onShareDiag)
    }
    if (showChangelog) UpdateLogDialog(onClose = { session.dismissChangelog() })
}

@Composable
private fun ModeSelectScreen(session: AppSession) {
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Image(
                bitmap = ImageBitmap.imageResource(R.drawable.ic_brand_logo),
                contentDescription = null,
                modifier = Modifier.size(64.dp),
                filterQuality = FilterQuality.High
            )
            Spacer(Modifier.width(12.dp))
            Text("枫连", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
        }
        Text(
            "请选择使用模式。个人模式无需登录；Class 模式面向课堂教学，集控身份由学校服务器下发。",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        ModeCard(
            title = "枫连个人",
            description = "自由投屏与文件传输。无需扫码登录，全部基础投屏、批注与传输能力可用，无集控权限。",
            actionText = "进入个人模式",
            onClick = { session.choosePersonal() }
        )
        ModeCard(
            title = "枫连 Class",
            description = "校园集控管理模式。需扫描学校集控服务器提供的登录二维码，身份（任课老师/班主任）由服务器下发。",
            actionText = "进入 Class 模式",
            onClick = { session.enterClassMode() }
        )
        Text(
            "本项目开源免费，不提供托管服务；未部署集控服务器时 Class 扫码校验无法完成，请使用个人模式。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}

@Composable
private fun UpdateLogDialog(onClose: () -> Unit) {
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("枫连 v${AppSession.VERSION} 更新日志") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("本次更新：[投屏稳定性与批注体验修复]", fontWeight = FontWeight.SemiBold)
                Text("• 修复 Android 14+ 自动码率（ABR）切换分辨率时重建 VirtualDisplay 导致的闪退；ABR 改为仅动态调整码率，不再中断投屏。")
                Text("• 旋转屏幕或编码器异常时，Android 14+ 会安全结束本次投屏并提示重新发起，不再触发系统异常。")
                Text("• 修复连接页「断开连接」按钮无效；连接过程中取消不再显示错误提示。")
                Text("• 投屏卡片标题移除「低延迟 RTP」字样。")
                Text("• Windows 投影窗口标注工具改为右侧可展开侧边栏，并适配触控/触控笔；两端需同时升级到 v0.2.1。")
                Spacer(Modifier.height(2.dp))
                Text(
                    "电脑投屏到手机为实验性功能，不稳定性巨大，不建议现阶段投入生产环境。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error
                )
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("知道了") } }
    )
}

@Composable
private fun ModeCard(
    title: String,
    description: String,
    actionText: String,
    onClick: () -> Unit
) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(20.dp)) {
            Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(8.dp))
            Text(
                description,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = onClick,
                modifier = Modifier.fillMaxWidth().height(48.dp),
                shape = RoundedCornerShape(14.dp)
            ) {
                Text(actionText)
            }
        }
    }
}

@Composable
private fun ClassLoginScreen(session: AppSession, onScanQr: () -> Unit) {
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Text("枫连 Class 登录", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
        Text(
            "请扫描集控服务器提供的用户登录二维码。登录成功后，服务器将下发你的课堂身份（任课老师 / 班主任）。",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Button(
            onClick = onScanQr,
            modifier = Modifier.fillMaxWidth().height(52.dp),
            shape = RoundedCornerShape(16.dp)
        ) {
            Icon(Icons.Outlined.QrCodeScanner, contentDescription = null)
            Spacer(Modifier.height(0.dp))
            Text("  扫描集控登录二维码")
        }
        OutlinedButton(
            onClick = { session.enterClassMode() },
            modifier = Modifier.fillMaxWidth().height(48.dp),
            shape = RoundedCornerShape(14.dp)
        ) {
            Icon(Icons.Outlined.Lock, contentDescription = null)
            Text("  重新进入 Class 模式")
        }
        TextButton(onClick = { session.choosePersonal() }, modifier = Modifier.fillMaxWidth()) {
            Icon(Icons.Outlined.Person, contentDescription = null)
            Text("  切换回枫连个人模式")
        }
        Text(
            "未部署集控服务器时无法完成扫码校验；退出 Class 不会清除本地个人投屏配置。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }
}
