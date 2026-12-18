package tech.fengli.app.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Upload
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import tech.fengli.app.session.AppSession
import tech.fengli.app.session.ConnPhase
import tech.fengli.app.session.TransferDirection
import tech.fengli.app.session.TransferStatus
import tech.fengli.app.session.TransferUi

@Composable
fun TransferScreen(session: AppSession) {
    val connection by session.connection.collectAsState()
    val transfers by session.transfers.collectAsState()
    val connected = connection.phase == ConnPhase.CONNECTED
    val picker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isNotEmpty()) session.sendFiles(uris)
    }

    Column(
        Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp)
            .padding(top = 4.dp, bottom = 16.dp)
    ) {
        SendCard(connected = connected, onPick = { picker.launch(arrayOf("*/*")) })
        Spacer(Modifier.height(18.dp))
        Text(
            "传输记录",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold
        )
        Spacer(Modifier.height(10.dp))
        if (transfers.isEmpty()) {
            EmptyTransfers()
        } else {
            LazyColumn(
                verticalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxSize()
            ) {
                items(transfers, key = { it.taskId }) { task ->
                    TransferRow(session, task)
                }
            }
        }
    }
}

@Composable
private fun SendCard(connected: Boolean, onPick: () -> Unit) {
    Card(
        shape = RoundedCornerShape(24.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier
                        .size(46.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(MaterialTheme.colorScheme.primaryContainer),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.Outlined.Upload,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimaryContainer
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column {
                    Text(
                        "发送文件到电脑",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        "支持多选与断点续传，接收端会校验 SHA-256。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = onPick,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp),
                shape = RoundedCornerShape(14.dp)
            ) {
                Text("选择文件")
            }
            if (!connected) {
                Spacer(Modifier.height(8.dp))
                Text(
                    "尚未连接电脑，发送前请先在「连接」页完成配对。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
    }
}

@Composable
private fun EmptyTransfers() {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainer,
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(
            Modifier.padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Icon(
                Icons.Outlined.Download,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(8.dp))
            Text("暂无传输任务", style = MaterialTheme.typography.titleSmall)
            Text(
                "在电脑端发送文件，或点击上方按钮选择文件发送。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

@Composable
private fun TransferRow(session: AppSession, task: TransferUi) {
    val statusColor = when (task.status) {
        TransferStatus.WAITING -> MaterialTheme.colorScheme.tertiary
        TransferStatus.ACTIVE -> MaterialTheme.colorScheme.primary
        TransferStatus.DONE -> MaterialTheme.colorScheme.primary
        TransferStatus.FAILED -> MaterialTheme.colorScheme.error
        TransferStatus.CANCELED -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    val statusText = when (task.status) {
        TransferStatus.WAITING -> "等待对方确认"
        TransferStatus.ACTIVE -> "传输中"
        TransferStatus.DONE -> "已完成"
        TransferStatus.FAILED -> "失败"
        TransferStatus.CANCELED -> "已取消"
    }
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier
                        .size(36.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(MaterialTheme.colorScheme.surfaceContainerHigh),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        if (task.direction == TransferDirection.IN) Icons.Outlined.Download else Icons.Outlined.Upload,
                        contentDescription = null,
                        modifier = Modifier.size(20.dp),
                        tint = MaterialTheme.colorScheme.primary
                    )
                }
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        task.title,
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        metaLine(task),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    statusText,
                    style = MaterialTheme.typography.labelMedium,
                    color = statusColor
                )
            }

            if (task.status == TransferStatus.ACTIVE) {
                Spacer(Modifier.height(10.dp))
                val fraction = if (task.totalSize > 0) {
                    (task.transferred.toFloat() / task.totalSize.toFloat()).coerceIn(0f, 1f)
                } else {
                    0f
                }
                LinearProgressIndicator(
                    progress = { fraction },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(RoundedCornerShape(3.dp))
                )
            } else if (task.status == TransferStatus.WAITING) {
                Spacer(Modifier.height(10.dp))
                LinearProgressIndicator(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(RoundedCornerShape(3.dp))
                )
            }

            if (task.status == TransferStatus.DONE && task.direction == TransferDirection.IN) {
                Spacer(Modifier.height(8.dp))
                Text(
                    "已保存到 下载/枫连接收",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary
                )
            }

            val message = task.message
            if (message != null && (task.status == TransferStatus.FAILED || task.status == TransferStatus.CANCELED)) {
                Spacer(Modifier.height(6.dp))
                Text(
                    message,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (task.status == TransferStatus.FAILED) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    }
                )
            }

            if (task.status == TransferStatus.ACTIVE || task.status == TransferStatus.WAITING) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End
                ) {
                    TextButton(onClick = { session.cancelTransfer(task.taskId) }) {
                        Text("取消")
                    }
                }
            } else if (task.status == TransferStatus.FAILED && task.direction == TransferDirection.OUT) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End
                ) {
                    TextButton(onClick = { session.retryTransfer(task.taskId) }) {
                        Text("重试")
                    }
                }
            }
        }
    }
}

private fun metaLine(task: TransferUi): String {
    val base = "${task.fileCount} 个文件 · ${formatBytes(task.totalSize)}"
    return when (task.status) {
        TransferStatus.ACTIVE -> {
            val speed = formatSpeed(task.speed)
            val progress = "${formatBytes(task.transferred)} / ${formatBytes(task.totalSize)}"
            if (speed.isNotEmpty()) "$progress · $speed" else progress
        }
        else -> base
    }
}
