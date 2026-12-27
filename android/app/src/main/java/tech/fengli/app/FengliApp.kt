package tech.fengli.app

import android.app.Application
import android.util.Log
import tech.fengli.app.session.AppSession

class FengliApp : Application() {
    lateinit var session: AppSession
        private set

    override fun onCreate() {
        super.onCreate()
        instance = this
        Diag.init(this)
        installCrashLogger()
        session = AppSession(this)
    }

    /**
     * 崩溃摘要（协议 §6.5）：只把「时间 / 异常类型 / 线程」写入 crash-summary.txt（最多 5 条），
     * 不写堆栈原文（可能包含用户路径）；完整堆栈只输出到 logcat。
     */
    private fun installCrashLogger() {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                Log.e("FengliCast", "崩溃: ${error.javaClass.name}", error)
            } catch (_: Throwable) {
            }
            Diag.recordCrash(
                threadName = thread?.name ?: "unknown",
                type = error.javaClass.name
            )
            previous?.uncaughtException(thread, error)
        }
    }

    companion object {
        lateinit var instance: FengliApp
            private set
    }
}
