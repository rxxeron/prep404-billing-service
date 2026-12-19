package app.prep404.receiver

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * App settings. The device token is encrypted with a key that lives in the Android Keystore and never leaves this phone,
 * and the app opts out of backups, so the token is not copied anywhere.
 */
class Settings(ctx: Context) {
    private val prefs = ctx.applicationContext.getSharedPreferences("receiver", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString("server_url", DEFAULT_SERVER) ?: DEFAULT_SERVER
        set(v) = prefs.edit().putString("server_url", v.trimEnd('/')).apply()

    var token: String?
        get() = prefs.getString("token", null)?.let { runCatching { decrypt(it) }.getOrNull() }
        set(v) = prefs.edit().apply { if (v == null) remove("token") else putString("token", encrypt(v)) }.apply()

    var deviceLabel: String?
        get() = prefs.getString("label", null)
        set(v) = prefs.edit().putString("label", v).apply()

    var deviceWallet: String?
        get() = prefs.getString("wallet", null)
        set(v) = prefs.edit().putString("wallet", v).apply()

    /** Last refusal of the token itself (unknown device, signature). Sending stops until the phone is registered again. */
    var authError: String?
        get() = prefs.getString("auth_error", null)
        set(v) = prefs.edit().putString("auth_error", v).apply()

    /** Server time minus phone time, from the server's Date header, so a wrong phone clock doesn't break signing. */
    var clockOffsetMs: Long
        get() = prefs.getLong("clock_offset", 0)
        set(v) = prefs.edit().putLong("clock_offset", v).apply()

    /** The phone's key was accepted by the server for the token saved now (so a retry must not make a new key). */
    var keyRegistered: Boolean
        get() = prefs.getBoolean("key_registered", false)
        set(v) { prefs.edit().putBoolean("key_registered", v).commit() }

    /** Goes up on every removal and new registration, so an upload that started before one stops instead of carrying on. */
    val generation: Long get() = prefs.getLong("generation", 0)
    /**
     * Start a new registration with this address and token. Written to disk before the key is sent, so if the app is
     * killed after the server takes the key, the next Save and check finds the same token and offers the same key again.
     */
    fun startRegistration(url: String, newToken: String): Boolean {
        val saved = prefs.edit().putLong("generation", generation + 1).putString("server_url", url.trimEnd('/'))
            .putString("token", encrypt(newToken)).remove("wallet").remove("label").remove("auth_error").putBoolean("key_registered", false).commit()
        // not on disk: drop the token from memory too, so a retry can't treat it as the saved one and reuse a key
        if (!saved) prefs.edit().remove("token").commit()
        return saved
    }

    val registered: Boolean get() = token != null && deviceWallet != null

    fun forget() {
        val next = generation + 1
        prefs.edit().clear().putLong("generation", next).commit()
        DeviceKey.delete()
    }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val out = c.iv + c.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    private fun decrypt(stored: String): String {
        val all = Base64.decode(stored, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12)) }
        return String(c.doFinal(all, 12, all.size - 12), Charsets.UTF_8)
    }

    companion object {
        const val DEFAULT_SERVER = "https://api.prep404.app"
        private const val KEY_ALIAS = "prep404_receiver_token"
    }
}
