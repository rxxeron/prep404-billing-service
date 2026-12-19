package app.prep404.receiver

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * This phone's signing key: EC P-256, made inside the Android Keystore and never exportable. Only the public half is
 * sent to the server, once, when the phone is registered. A copied device token is useless without this key.
 */
object DeviceKey {
    private const val ALIAS = "prep404_receiver_signing"

    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** A fresh key for a new registration (an old one is removed first). */
    fun create() {
        delete()
        val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        gen.initialize(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256).build()
        )
        gen.generateKeyPair()
    }

    fun exists(): Boolean = keyStore().containsAlias(ALIAS)

    /** DER SubjectPublicKeyInfo, base64: what the server stores. */
    fun publicKeyBase64(): String =
        Base64.encodeToString(keyStore().getCertificate(ALIAS).publicKey.encoded, Base64.NO_WRAP)

    fun sign(text: String): String {
        val key = keyStore().getKey(ALIAS, null) as? PrivateKey ?: throw IllegalStateException("signing key missing")
        val sig = Signature.getInstance("SHA256withECDSA").apply { initSign(key); update(text.toByteArray(Charsets.UTF_8)) }
        return Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
    }

    fun delete() { keyStore().run { if (containsAlias(ALIAS)) deleteEntry(ALIAS) } }
}
