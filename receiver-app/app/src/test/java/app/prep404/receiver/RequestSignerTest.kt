package app.prep404.receiver

import org.junit.Assert.assertEquals
import org.junit.Test

class RequestSignerTest {
    /** Expected value computed with Node's crypto, the way prep404-backend checks it. */
    @Test fun matchesServer() = assertEquals(
        "229465fe977071b591faf97c0e0999b4da22dc320c37c5f66f83faf0b40593c9",
        RequestSigner.sign("p404sms_example_token_for_tests_only", 1797366538874, """{"sender":"bKash","body":"x"}"""),
    )
}
