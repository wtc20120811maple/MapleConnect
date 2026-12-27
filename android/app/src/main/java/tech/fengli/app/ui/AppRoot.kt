package tech.fengli.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cast
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.imageResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.collectAsState
import tech.fengli.app.R
import tech.fengli.app.session.AppSession
import tech.fengli.app.session.ConnPhase
import tech.fengli.app.session.ConnectionUi
import tech.fengli.app.session.IncomingOfferUi

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppRoot(
    session: AppSession,
    onScanQr: () -> Unit,
    onExportDiag: () -> Unit = {},
    onShareDiag: () -> Unit = {}
) {
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val connection by session.connection.collectAsState()
    val incoming by session.incomingOffer.collectAsState()
    val snackbarHostState = remember { SnackbarHostState() }

    LaunchedEffect(session) {
        session.notices.collect { snackbarHostState.showSnackbar(it) }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Image(
                            bitmap = ImageBitmap.imageResource(R.drawable.ic_brand_logo),
                            contentDescription = null,
                            modifier = Modifier.size(32.dp),
                            filterQuality = FilterQuality.High
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            "枫连",
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Spacer(Modifier.width(12.dp))
                        StatusPill(connection, Modifier.weight(1f, fill = false))
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                )
            )
        },
        bottomBar = {
            NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
                NavItem("连接", Icons.Outlined.Link, tab == 0) { tab = 0 }
                NavItem("投屏", Icons.Outlined.Cast, tab == 1) { tab = 1 }
                NavItem("传输", Icons.Outlined.SwapVert, tab == 2) { tab = 2 }
                NavItem("我的", Icons.Outlined.Person, tab == 3) { tab = 3 }
            }
        },
        snackbarHost = { SnackbarHost(snackbarHostState) }
    ) { padding ->
        Box(
            Modifier
                .fillMaxSize()
                .padding(padding)
        ) {
            when (tab) {
                0 -> ConnectScreen(session, onScanQr)
                1 -> CastScreen(session)
                2 -> TransferScreen(session)
                else -> MeScreen(session, onExportDiag, onShareDiag)
            }
        }
    }

    val offer = incoming
    if (offer != null) {
        IncomingOfferDialog(
            offer = offer,
            onAccept = { session.acceptIncoming() },
            onDecline = { session.declineIncoming() }
        )
    }
}

@Composable
private fun RowScope.NavItem(label: String, icon: ImageVector, selected: Boolean, onClick: () -> Unit) {
    NavigationBarItem(
        selected = selected,
        onClick = onClick,
        icon = { Icon(icon, contentDescription = label) },
        label = { Text(label) }
    )
}

@Composable
fun StatusPill(connection: ConnectionUi, modifier: Modifier = Modifier) {
    val (text, color) = when (connection.phase) {
        ConnPhase.CONNECTED -> (connection.pcName ?: "已连接") to MaterialTheme.colorScheme.primary
        ConnPhase.CONNECTING -> "连接中…" to MaterialTheme.colorScheme.tertiary
        ConnPhase.NEED_CODE -> "待配对" to MaterialTheme.colorScheme.tertiary
        ConnPhase.IDLE -> "未连接" to MaterialTheme.colorScheme.onSurfaceVariant
    }
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(50),
        color = MaterialTheme.colorScheme.surfaceContainerHigh
    ) {
        Row(
            Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(color)
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text,
                style = MaterialTheme.typography.labelMedium,
                color = color,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            if (connection.phase == ConnPhase.CONNECTED && connection.permLimited) {
                Text(
                    " · 受限",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.tertiary,
                    maxLines = 1
                )
            }
            if (connection.phase == ConnPhase.CONNECTED && connection.rttMs != null) {
                Text(
                    " · ${connection.rttMs}ms",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1
                )
            }
        }
    }
}

@Composable
private fun IncomingOfferDialog(
    offer: IncomingOfferUi,
    onAccept: () -> Unit,
    onDecline: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDecline,
        icon = { Icon(Icons.Outlined.SwapVert, contentDescription = null) },
        title = { Text("来自「${offer.deviceName}」的文件") },
        text = {
            Column(
                Modifier
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState())
            ) {
                Text(
                    "共 ${offer.files.size} 个文件 · ${formatBytes(offer.totalSize)}",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.size(10.dp))
                offer.files.take(6).forEach { f ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(vertical = 3.dp)
                    ) {
                        Text(
                            f.name,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodyMedium
                        )
                        Text(
                            formatBytes(f.size),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
                if (offer.files.size > 6) {
                    Text(
                        "… 以及另外 ${offer.files.size - 6} 个文件",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                if (offer.dangerous.isNotEmpty()) {
                    Spacer(Modifier.size(12.dp))
                    HorizontalDivider()
                    Spacer(Modifier.size(12.dp))
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.errorContainer
                    ) {
                        Row(
                            Modifier.padding(12.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(
                                Icons.Outlined.WarningAmber,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onErrorContainer
                            )
                            Column {
                                Text(
                                    "包含可执行文件",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MaterialTheme.colorScheme.onErrorContainer
                                )
                                Text(
                                    offer.dangerous.distinct().joinToString("、"),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onErrorContainer
                                )
                                Text(
                                    "请确认来源可信后再接收。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onErrorContainer
                                )
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onAccept) { Text("接收") }
        },
        dismissButton = {
            TextButton(onClick = onDecline) { Text("拒绝") }
        }
    )
}
