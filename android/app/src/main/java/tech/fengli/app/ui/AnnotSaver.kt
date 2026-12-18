package tech.fengli.app.ui

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.os.Environment
import android.provider.MediaStore
import tech.fengli.app.session.AnnotStroke
import kotlin.math.max

/** 将当前帧与批注叠加后保存到「下载/枫连批注」 */
fun saveAnnotatedBitmap(context: Context, frame: Bitmap, strokes: List<AnnotStroke>): Boolean {
    return try {
        val bitmap = frame.copy(Bitmap.Config.ARGB_8888, true)
        val canvas = Canvas(bitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        val w = bitmap.width.toFloat()
        val h = bitmap.height.toFloat()
        for (s in strokes) {
            if (s.points.size < 2) continue
            paint.color = try {
                android.graphics.Color.parseColor(s.color)
            } catch (_: Exception) {
                android.graphics.Color.RED
            }
            paint.strokeWidth = max(2f, s.width * w)
            paint.xfermode = if (s.erase) PorterDuffXfermode(PorterDuff.Mode.CLEAR) else null
            val path = Path()
            s.points.forEachIndexed { i, (x, y) ->
                val px = x * w
                val py = y * h
                if (i == 0) path.moveTo(px, py) else path.lineTo(px, py)
            }
            canvas.drawPath(path, paint)
        }
        paint.xfermode = null
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, "枫连批注-${System.currentTimeMillis()}.png")
            put(MediaStore.Downloads.MIME_TYPE, "image/png")
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/枫连批注")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
        resolver.openOutputStream(uri)?.use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        } ?: return false
        values.clear()
        values.put(MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        true
    } catch (_: Throwable) {
        false
    }
}
