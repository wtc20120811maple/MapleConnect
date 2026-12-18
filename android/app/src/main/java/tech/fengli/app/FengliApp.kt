package tech.fengli.app

import android.app.Application
import android.util.Log
import tech.fengli.app.session.AppSession
import java.io.File

class FengliApp : Application() {
    lateinit var session: AppSession
        private set

    override fun onCreate() {
        super.onCreate()
        instance = this
        installCrashLogger()
        Diag.init(this)
        session = AppSession(this)
    }

    /** 崩溃堆栈写入 Android/data/tech.fengli.app/files，便于反馈问题时定位 */
    private fun installCrashLogger() {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                val dir = getExternalFilesDir(null) ?: filesDir
                File(dir, "crash-${System.currentTimeMillis()}.txt")
                    .writeText(Log.getStackTraceString(error))
            } catch (_: Throwable) {
            }
            previous?.uncaughtException(thread, error)
        }
    }

    companion object {
        lateinit var instance: FengliApp
            private set
    }
}
