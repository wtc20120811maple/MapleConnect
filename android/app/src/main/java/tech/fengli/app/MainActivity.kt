package tech.fengli.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import tech.fengli.app.classmode.ClassApi
import tech.fengli.app.net.parsePairQr
import tech.fengli.app.session.AppSession
import tech.fengli.app.ui.AppRoot
import tech.fengli.app.ui.RootGate
import tech.fengli.app.ui.theme.FengliTheme

class MainActivity : ComponentActivity() {
    private lateinit var session: AppSession

    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        val contents = result.contents ?: return@registerForActivityResult
        // Class 模式未登录时，扫码用于集控用户登录（不是设备绑定）
        if (session.classMode.value == "class" && session.classUser.value == null) {
            if (ClassApi.isBindQr(contents)) {
                session.showNotice("这是设备绑定二维码，请扫描集控服务器提供的用户登录二维码。")
                return@registerForActivityResult
            }
            val login = ClassApi.parseLoginQr(contents)
            if (login != null) {
                session.loginClass(login.server, login.token)
            } else {
                session.showNotice("无法识别集控登录二维码，请向管理员确认。")
            }
            return@registerForActivityResult
        }
        val pair = parsePairQr(contents)
        if (pair != null) {
            session.connectQr(pair)
        } else {
            session.showNotice("无法识别该二维码，请扫描电脑端「枫连」显示的配对码。")
        }
    }

    private val projectionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val data = result.data
            if (result.resultCode == Activity.RESULT_OK && data != null) {
                session.provideProjection(result.resultCode, data)
            } else {
                session.onProjectionDenied()
            }
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    private val projectionManager: MediaProjectionManager by lazy {
        getSystemService(MediaProjectionManager::class.java)
    }

    /** 诊断包导出：SAF 让用户选择保存位置（协议 §6.4） */
    private val exportDiagLauncher =
        registerForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
            if (uri != null) session.exportDiagnostics(uri)
        }

    private fun shareDiagnostics() {
        session.shareDiagnostics(
            onReady = { uri ->
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = "application/zip"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                runCatching {
                    startActivity(Intent.createChooser(send, "分享枫连诊断包"))
                }.onFailure {
                    session.showNotice("没有可分享的应用。")
                }
            },
            onError = { message -> session.showNotice("生成诊断包失败：$message") }
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = (application as FengliApp).session
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        setContent {
            FengliTheme {
                val cast by session.castUi.collectAsState()
                LaunchedEffect(cast.needProjection) {
                    if (cast.needProjection) {
                        projectionLauncher.launch(projectionManager.createScreenCaptureIntent())
                    }
                }
                RootGate(
                    session = session,
                    onScanQr = {
                        scanLauncher.launch(
                            ScanOptions()
                                .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                                .setPrompt("扫描电脑「枫连」显示的配对二维码")
                                .setBeepEnabled(false)
                                .setOrientationLocked(false)
                        )
                    },
                    onExportDiag = {
                        session.refreshLogSize()
                        runCatching { exportDiagLauncher.launch(session.suggestDiagFileName()) }
                    },
                    onShareDiag = { shareDiagnostics() }
                )
            }
        }
    }
}
