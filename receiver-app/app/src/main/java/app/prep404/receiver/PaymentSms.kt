package app.prep404.receiver

/**
 * Mirrors prep404-backend's parsePaymentSms (services/billing/src/gateways.ts). The phone uses it only to decide which SMS
 * to forward and what to show; the server parses the raw text again and its answer is the one that counts.
 */
data class PaymentSms(val wallet: String, val amountPaisa: Long, val senderNumber: String?, val trxId: String)

object PaymentSmsParser {
    private val senders = mapOf("bkash" to "bkash", "16247" to "bkash", "nagad" to "nagad", "16167" to "nagad")

    fun walletForSender(sender: String): String? =
        senders[sender.trim().lowercase().replace(Regex("[^a-z0-9]"), "")]

    private fun paisa(s: String?): Long? {
        val n = s?.replace(",", "")?.toBigDecimalOrNull() ?: return null
        return n.movePointRight(2).setScale(0, java.math.RoundingMode.HALF_UP).toLong().takeIf { it > 0 }
    }

    private fun phone(s: String?): String? {
        val d = s?.replace(Regex("\\D"), "") ?: return null
        if (d.length == 13 && d.startsWith("880")) return "0" + d.substring(3)
        return if (d.length == 11 && d.startsWith("01")) d else null
    }

    private val ci = setOf(RegexOption.IGNORE_CASE)

    /** null for anything that is not an incoming-money SMS from the official bKash or Nagad sender. */
    fun parse(sender: String, body: String): PaymentSms? {
        val wallet = walletForSender(sender) ?: return null
        val text = body.replace(Regex("\\s+"), " ").trim()
        if (wallet == "bkash") {
            val m = Regex("received\\s+Tk\\s*([\\d,]+(?:\\.\\d+)?)\\s+from\\s+(\\+?\\d[\\d\\s-]{9,16})", ci).find(text) ?: return null
            val trx = Regex("TrxID\\s*:?\\s*([A-Z0-9]{8,12})", ci).find(text) ?: return null
            val amt = paisa(m.groupValues[1]) ?: return null
            return PaymentSms(wallet, amt, phone(m.groupValues[2]), trx.groupValues[1].uppercase())
        }
        if (!Regex("received", ci).containsMatchIn(text)) return null
        val amt = paisa(Regex("Amount\\s*:?\\s*Tk\\s*([\\d,]+(?:\\.\\d+)?)", ci).find(text)?.groupValues?.get(1)) ?: return null
        val trx = Regex("TxnID\\s*:?\\s*([A-Z0-9]{6,12})", ci).find(text) ?: return null
        val sender2 = Regex("Sender\\s*:?\\s*(\\+?\\d[\\d\\s-]{9,16})", ci).find(text)?.groupValues?.get(1)
        return PaymentSms(wallet, amt, phone(sender2), trx.groupValues[1].uppercase())
    }
}
