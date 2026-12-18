package tech.fengli.app.crypto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * 长期身份：AndroidKeyStore 中的 EC P-256 密钥，私钥不可导出。
 * deviceId = sha256(SPKI).hex[0..16]，与桌面端一致。
 */
class IdentityStore {
    companion object {
        private const val ALIAS = "fengli-identity-v1"
    }

    private val ks: KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    val keyPair: KeyPair by lazy { ensureKey() }

    private fun ensureKey(): KeyPair {
        if (!ks.containsAlias(ALIAS)) {
            val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
            gen.initialize(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .build()
            )
            gen.generateKeyPair()
        }
        val priv = ks.getKey(ALIAS, null) as PrivateKey
        val pub = ks.getCertificate(ALIAS).publicKey
        return KeyPair(pub, priv)
    }

    val publicKeyB64: String
        get() = Base64.encodeToString(keyPair.public.encoded, Base64.NO_WRAP)

    val deviceId: String by lazy { FengliCrypto.sha256Hex(keyPair.public.encoded).take(16) }

    fun sign(data: String): String {
        val sig = Signature.getInstance("SHA256withECDSA")
        sig.initSign(keyPair.private)
        sig.update(data.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
    }
}
