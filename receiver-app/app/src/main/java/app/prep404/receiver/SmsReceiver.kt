package app.prep404.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import java.time.Instant

/**
 * Runs for every incoming SMS. Only incoming-money SMS from the official bKash or Nagad sender are kept; everything
 * else (personal messages, OTPs) is ignored and never leaves the phone.
 */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
        val settings = Settings(ctx)
        val store = Store.get(ctx)
        var queued = false
        // a long SMS arrives in parts; join the parts of each sender in order
        parts.filterNotNull().groupBy { it.originatingAddress ?: "" }.forEach { (sender, msgs) ->
            val body = msgs.joinToString("") { it.messageBody ?: "" }
            val parsed = PaymentSmsParser.parse(sender, body) ?: return@forEach
            // a phone is registered for one wallet; the server refuses the other wallet's SMS anyway
            if (settings.deviceWallet != null && parsed.wallet != settings.deviceWallet) return@forEach
            val at = Instant.ofEpochMilli(msgs.first().timestampMillis).toString()
            if (store.enqueue(parsed, sender, body, at)) queued = true
        }
        if (queued) UploadWorker.kick(ctx)
    }
}
