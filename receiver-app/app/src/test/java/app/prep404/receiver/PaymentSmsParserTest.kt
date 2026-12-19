package app.prep404.receiver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Same cases as prep404-backend's "sms parsing" test, so phone and server agree on what a payment SMS is. */
class PaymentSmsParserTest {
    @Test fun bkash() = assertEquals(
        PaymentSms("bkash", 29900, "01812555019", "BKC7H2Q9XL"),
        PaymentSmsParser.parse("bKash", "You have received Tk 299.00 from 01812555019. Fee Tk 0.00. Balance Tk 18,240.50. TrxID BKC7H2Q9XL at 11/12/2026 21:27"),
    )

    @Test fun nagadWithCountryCode() = assertEquals(
        PaymentSms("nagad", 29900, "01812555019", "73A9K2M1"),
        PaymentSmsParser.parse("NAGAD", "Money Received. Amount: Tk 299.00 Sender: 8801812555019 Ref: x TxnID: 73A9K2M1 Balance: Tk 1,234.00"),
    )

    @Test fun shortCodes() {
        assertEquals("bkash", PaymentSmsParser.walletForSender("16247"))
        assertEquals("nagad", PaymentSmsParser.walletForSender("16167"))
    }

    @Test fun spoofedSenderIgnored() =
        assertNull(PaymentSmsParser.parse("01812555019", "You have received Tk 299.00 from 01812555019. TrxID BKC7H2Q9XL"))

    @Test fun otpIgnored() = assertNull(PaymentSmsParser.parse("bKash", "Your OTP is 123456"))

    @Test fun sentMoneyIgnored() =
        assertNull(PaymentSmsParser.parse("bKash", "Send Money Tk 500.00 to 01812555019 successful. Fee Tk 0.00. Balance Tk 100.00. TrxID BKC7H2Q9XL"))
}
