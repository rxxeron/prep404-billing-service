package app.prep404.receiver

import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Signs a request the way prep404-backend checks it: key = SHA-256(device token),
 * signature = hex HMAC-SHA256(key, "<timestamp ms>\n<raw body>"). The server keeps only the token's hash.
 */
object RequestSigner {
    fun sign(token: String, timestampMs: Long, rawBody: String): String {
        val key = MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8))
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }
        return mac.doFinal("$timestampMs\n$rawBody".toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }
}
