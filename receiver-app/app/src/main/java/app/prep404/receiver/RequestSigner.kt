package app.prep404.receiver

import java.security.MessageDigest

/**
 * What prep404-backend checks. Every request from a phone that has registered its key carries
 * x-device-timestamp (ms) and x-device-signature = base64 DER ECDSA-SHA256 over the text below, signed by [DeviceKey].
 */
object RequestSigner {
    fun signedText(timestampMs: Long, method: String, path: String, rawBody: String): String =
        "$timestampMs\n${method.uppercase()}\n${path.substringBefore('?')}\n$rawBody"
}

/**
 * The server's recent list sends no TrxIDs. Each row has a tag: the first 8 hex of SHA-256("salt\nwallet\nTRXID") with a
 * fresh salt per answer. The phone computes the tag for each SMS it holds and compares.
 */
object TrxTag {
    fun of(salt: String, wallet: String, trxId: String): String =
        MessageDigest.getInstance("SHA-256").digest("$salt\n$wallet\n${trxId.uppercase()}".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }.take(8)
}
