package tech.fengli.app

import android.content.Context
import android.util.Log
import java.io.File

/** 投屏诊断日志：写入 Android/data/tech.fengli.app/files/cast-log.txt，便于反馈问题 */
object Diag {
    private const val TAG = "FengliCast"

    @Volatile
    private var file: File? = null

    fun init(context: Context) {
        try {
            file = File(context.getExternalFilesDir(null) ?: context.filesDir, "cast-log.txt")
        } catch (_: Throwable) {
        }
    }

    fun log(message: String) {
        Log.i(TAG, message)
        try {
            file?.appendText("${System.currentTimeMillis()} $message\n")
        } catch (_: Throwable) {
        }
    }

    /** 安全告警（如设备公钥不一致 / 疑似中间人攻击）：同时输出到 logcat WARN 与投屏诊断日志 */
    fun warn(message: String) {
        Log.w(TAG, message)
        try {
            file?.appendText("${System.currentTimeMillis()} [WARN] $message\n")
        } catch (_: Throwable) {
        }
    }
}
