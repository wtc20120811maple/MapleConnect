package tech.fengli.app.net

import android.net.Uri

object Proto {
    const val CONTROL_PORT = 47651
    const val BEACON_PORT = 47652
    const val ANDROID_DATA_PORT = 47654
    const val PC_DATA_FALLBACK = 47653
    const val CHUNK = 1024 * 1024
    const val MAX_FILE_SIZE = 20L * 1024 * 1024 * 1024
    const val CODE_LENGTH = 6
}

data class QrPair(val host: String, val port: Int, val code: String, val pcName: String)

fun parsePairQr(text: String): QrPair? {
    if (!text.startsWith("fengli://pair")) return null
    val uri = try {
        Uri.parse(text)
    } catch (_: Exception) {
        return null
    }
    if (uri.scheme != "fengli" || uri.host != "pair") return null
    val h = uri.getQueryParameter("h") ?: return null
    val code = uri.getQueryParameter("c") ?: ""
    val name = uri.getQueryParameter("n") ?: "电脑"
    val host = h.substringBefore(':')
    val port = h.substringAfter(':', Proto.CONTROL_PORT.toString()).toIntOrNull() ?: Proto.CONTROL_PORT
    if (host.isBlank()) return null
    return QrPair(host, port, code, name)
}
