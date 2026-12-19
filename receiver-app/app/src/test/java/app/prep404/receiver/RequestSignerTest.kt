package app.prep404.receiver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec

class RequestSignerTest {
    @Test fun signedTextMatchesServer() = assertEquals(
        "1797366538874\nPOST\n/api/v2/billing/sms/ingest\n{\"sender\":\"bKash\",\"body\":\"x\"}",
        RequestSigner.signedText(1797366538874, "post", "/api/v2/billing/sms/ingest?x=1", """{"sender":"bKash","body":"x"}"""),
    )

    /** Expected value computed with Node's crypto, the way prep404-backend's trxTag does it. */
    @Test fun tagMatchesServer() = assertEquals("77cf95cb", TrxTag.of("0123456789abcdef0123456789abcdef", "bkash", "bkc7h2q9xl"))

    /** The same algorithm the Keystore key uses (EC P-256, SHA256withECDSA, DER), checked with a software key. */
    @Test fun ecdsaRoundTrip() {
        val kp = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val text = RequestSigner.signedText(1797366538874, "GET", "/api/v2/billing/sms/recent", "").toByteArray()
        val sig = Signature.getInstance("SHA256withECDSA").apply { initSign(kp.private); update(text) }.sign()
        assertTrue(Signature.getInstance("SHA256withECDSA").apply { initVerify(kp.public); update(text) }.verify(sig))
        assertEquals("X.509", kp.public.format)
    }
}
