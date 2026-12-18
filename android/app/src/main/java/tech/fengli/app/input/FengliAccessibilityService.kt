package tech.fengli.app.input

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.view.accessibility.AccessibilityEvent

/**
 * 远程操控服务：电脑端把指针事件发到手机，通过无障碍手势注入实现点击/滑动。
 * 需用户在系统设置中手动开启「枫连」无障碍服务。
 */
class FengliAccessibilityService : AccessibilityService() {
    companion object {
        @Volatile
        var instance: FengliAccessibilityService? = null
            private set
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    override fun onInterrupt() {}

    private fun screenSize(): Pair<Int, Int> {
        val dm = resources.displayMetrics
        return dm.widthPixels to dm.heightPixels
    }

    fun tap(nx: Float, ny: Float) {
        val (w, h) = screenSize()
        val x = (nx.coerceIn(0f, 1f) * w)
        val y = (ny.coerceIn(0f, 1f) * h)
        val path = Path().apply { moveTo(x, y) }
        dispatch(path, 60)
    }

    fun swipe(nx1: Float, ny1: Float, nx2: Float, ny2: Float, durationMs: Long) {
        val (w, h) = screenSize()
        val path = Path().apply {
            moveTo(nx1.coerceIn(0f, 1f) * w, ny1.coerceIn(0f, 1f) * h)
            lineTo(nx2.coerceIn(0f, 1f) * w, ny2.coerceIn(0f, 1f) * h)
        }
        dispatch(path, durationMs.coerceIn(50L, 1200L))
    }

    fun key(action: String) {
        val code = when (action) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            else -> return
        }
        performGlobalAction(code)
    }

    private fun dispatch(path: Path, durationMs: Long) {
        try {
            val gesture = GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
                .build()
            dispatchGesture(gesture, null, null)
        } catch (_: Exception) {
        }
    }
}
