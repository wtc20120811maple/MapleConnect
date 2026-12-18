package tech.fengli.app.classmode

import android.net.Uri
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class ClassLoginQr(val server: String, val token: String)

data class ClassUser(
    val role: String,
    val name: String,
    val classId: String,
    val className: String,
    val server: String,
    val expiresAt: Long
) {
    val roleLabel: String
        get() = when (role) {
            "head_teacher", "班主任" -> "班主任"
            "teacher", "任课老师" -> "任课老师"
            else -> role
        }
}

object ClassApi {
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    /** 解析集控服务器提供的用户登录二维码；设备绑定二维码会被识别并提示 */
    fun parseLoginQr(text: String): ClassLoginQr? {
        if (!text.startsWith("fengli-class://")) return null
        val uri = try {
            Uri.parse(text)
        } catch (_: Exception) {
            return null
        }
        if (uri.scheme != "fengli-class") return null
        if (uri.host == "bind") return null
        if (uri.host != "login") return null
        val server = uri.getQueryParameter("server") ?: return null
        val token = uri.getQueryParameter("token") ?: return null
        if (server.isBlank() || token.isBlank()) return null
        return ClassLoginQr(server.trimEnd('/'), token)
    }

    fun isBindQr(text: String): Boolean =
        text.startsWith("fengli-class://bind")

    /** 用户账号登录（非设备绑定）；身份由服务器下发 */
    fun login(server: String, token: String, deviceName: String): ClassUser? {
        return try {
            val body = JSONObject().put("token", token).put("deviceName", deviceName).toString()
            val request = Request.Builder()
                .url("$server/api/class/user/login")
                .post(body.toRequestBody("application/json".toMediaType()))
                .build()
            http.newCall(request).execute().use { res ->
                if (!res.isSuccessful) return null
                val text = res.body?.string() ?: return null
                val obj = JSONObject(text)
                if (!obj.optBoolean("ok", false)) return null
                ClassUser(
                    role = obj.optString("role"),
                    name = obj.optString("name"),
                    classId = obj.optString("classId"),
                    className = obj.optString("className"),
                    server = server,
                    expiresAt = obj.optLong("expiresAt", 0L)
                )
            }
        } catch (_: Exception) {
            null
        }
    }
}
