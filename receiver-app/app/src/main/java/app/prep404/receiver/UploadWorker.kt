package app.prep404.receiver

import android.content.Context
import android.os.BatteryManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Sends queued SMS to the server, oldest first. Network trouble or a server error leaves the SMS queued and WorkManager
 * tries again later with growing gaps; nothing is lost if the phone is offline or restarts. A refused token stops
 * sending until the phone is registered again.
 */
class UploadWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val settings = Settings(applicationContext)
        if (!settings.registered || settings.authError != null) return Result.success()
        val generation = settings.generation
        val store = Store.get(applicationContext)
        val api = Api(settings)   // made after reading the generation, so it holds the token of that registration
        if (settings.generation != generation) return Result.success()
        val battery = (applicationContext.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager)
            ?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.takeIf { it in 0..100 }
        var retry = false
        for (sms in store.pending()) {
            if (settings.generation != generation) return Result.success()   // removed or registered again meanwhile
            val r = api.ingest(sms, battery)
            if (settings.generation != generation) return Result.success()
            when {
                r.ok && r.json?.optBoolean("accepted") == true ->
                    store.markSent(sms.id, matched = r.json.has("matchedPaymentId") && !r.json.isNull("matchedPaymentId"),
                        note = if (r.json.optBoolean("duplicate")) "server already had it" else null)
                r.ok -> store.markRefused(sms.id, r.json?.optString("reason") ?: "refused")
                r.status == 401 -> { settings.authError = r.error ?: "unauthenticated"; return Result.success() }
                r.status == 400 -> store.markRefused(sms.id, r.error ?: "bad request")
                else -> { store.bumpAttempts(sms.id, r.error ?: "server error ${r.status}"); retry = true; break }
            }
        }
        return if (retry) Result.retry() else Result.success()
    }

    companion object {
        private val online = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** Send now (when online). A new SMS during a run queues one more run after it. */
        fun kick(ctx: Context) {
            val req = OneTimeWorkRequestBuilder<UploadWorker>().setConstraints(online)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
            WorkManager.getInstance(ctx).enqueueUniqueWork("upload", ExistingWorkPolicy.APPEND_OR_REPLACE, req)
        }

        /** Safety net: look at the queue every 15 minutes even if nothing new arrives. */
        /** The phone was removed: stop queued and periodic runs. */
        fun cancel(ctx: Context) {
            WorkManager.getInstance(ctx).run { cancelUniqueWork("upload"); cancelUniqueWork("upload-periodic") }
        }

        fun schedulePeriodic(ctx: Context) {
            val req = PeriodicWorkRequestBuilder<UploadWorker>(15, TimeUnit.MINUTES).setConstraints(online).build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork("upload-periodic", ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}
