package tech.fengli.app.crypto

import android.util.Base64
import org.json.JSONObject
import java.io.InputStream
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.spec.ECGenParameterSpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

object FengliCrypto {
    private val random = SecureRandom()

    data class Ephemeral(val privateKey: PrivateKey, val publicB64: String)

    fun generateEphemeral(): Ephemeral {
        val gen = KeyPairGenerator.getInstance("EC")
        gen.initialize(ECGenParameterSpec("secp256r1"))
        val kp = gen.generateKeyPair()
        val pub = Base64.encodeToString(kp.public.encoded, Base64.NO_WRAP)
        return Ephemeral(kp.private, pub)
    }

    fun ecdh(privateKey: PrivateKey, peerSpkiB64: String): ByteArray {
        val peer = KeyFactory.getInstance("EC")
            .generatePublic(X509EncodedKeySpec(unb64(peerSpkiB64)))
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(privateKey)
        ka.doPhase(peer, true)
        return ka.generateSecret()
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun hkdf(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val prk = hmacSha256(salt, ikm)
        val out = ByteArray(length)
        var prev = ByteArray(0)
        var pos = 0
        var counter = 1
        while (pos < length) {
            val data = prev + info + byteArrayOf(counter.toByte())
            prev = hmacSha256(prk, data)
            val take = minOf(prev.size, length - pos)
            System.arraycopy(prev, 0, out, pos, take)
            pos += take
            counter++
        }
        return out
    }

    fun deriveControlKey(shared: ByteArray, sessionId: String): ByteArray =
        hkdf(shared, "fengli-v1:$sessionId".toByteArray(), "fengli-control".toByteArray(), 32)

    fun deriveFileKey(sessionKey: ByteArray, sessionId: String, taskId: String): ByteArray =
        hkdf(sessionKey, "fengli-v1:$sessionId".toByteArray(), "fengli-file|$taskId".toByteArray(), 32)

    fun sealEnvelope(key: ByteArray, payloadJson: String, aad: String = "fengli-ctl"): String {
        val nonce = ByteArray(12).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad.toByteArray())
        val ct = cipher.doFinal(payloadJson.toByteArray(Charsets.UTF_8))
        return JSONObject()
            .put("e", 1)
            .put("n", b64(nonce))
            .put("d", b64(ct))
            .toString()
    }

    fun openEnvelope(key: ByteArray, text: String, aad: String = "fengli-ctl"): JSONObject? {
        return try {
            val obj = JSONObject(text)
            if (obj.optInt("e") != 1) return null
            val nonce = unb64(obj.getString("n"))
            val data = unb64(obj.getString("d"))
            if (data.size <= 16) return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD(aad.toByteArray())
            val plain = cipher.doFinal(data)
            JSONObject(String(plain, Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    /** 数据通道帧：4B 大端长度 + 12B nonce + GCM 密文与 tag */
    fun sealFrame(key: ByteArray, plain: ByteArray, aad: String = "fengli-data"): ByteArray {
        val nonce = ByteArray(12).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad.toByteArray())
        val ct = cipher.doFinal(plain)
        val frame = ByteArray(4 + 12 + ct.size)
        val len = ct.size
        frame[0] = ((len ushr 24) and 0xff).toByte()
        frame[1] = ((len ushr 16) and 0xff).toByte()
        frame[2] = ((len ushr 8) and 0xff).toByte()
        frame[3] = (len and 0xff).toByte()
        System.arraycopy(nonce, 0, frame, 4, 12)
        System.arraycopy(ct, 0, frame, 16, ct.size)
        return frame
    }

    fun openFrame(key: ByteArray, nonce: ByteArray, body: ByteArray, aad: String = "fengli-data"): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad.toByteArray())
        return cipher.doFinal(body)
    }

    fun sha256Hex(data: ByteArray): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        return digest.digest(data).joinToString("") { "%02x".format(it) }
    }

    fun sha256Hex(stream: InputStream): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(256 * 1024)
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            digest.update(buf, 0, n)
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun randomHex(bytes: Int): String = ByteArray(bytes).also { random.nextBytes(it) }
        .joinToString("") { "%02x".format(it) }

    fun b64(data: ByteArray): String = Base64.encodeToString(data, Base64.NO_WRAP)

    fun unb64(s: String): ByteArray = Base64.decode(s, Base64.NO_WRAP)
}
