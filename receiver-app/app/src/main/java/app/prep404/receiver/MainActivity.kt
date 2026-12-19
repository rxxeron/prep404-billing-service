package app.prep404.receiver

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import java.lang.ref.WeakReference
import java.util.concurrent.Executors

/**
 * Two screens: register this phone (server address + the device token finance gave you), then the list of payment SMS
 * this phone has received and what the server did with each. There is deliberately no way to approve a payment here.
 */
class MainActivity : Activity() {
    private lateinit var settings: Settings
    private lateinit var store: Store

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        store = Store.get(this)
        current = WeakReference(this)
        if (checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECEIVE_SMS), 1)
        }
        show()
    }

    override fun onResume() { super.onResume(); if (settings.registered) refresh() }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, results); show()
    }

    private fun show() = if (settings.registered) showList() else showRegister()

    private fun column(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(40, 40, 40, 40)
        // Android 15 draws the app behind the status and navigation bars and the camera cutout, so pad the screen by their size
        setOnApplyWindowInsetsListener { v, insets ->
            val bars: IntArray = if (Build.VERSION.SDK_INT >= 30) {
                val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime() or WindowInsets.Type.displayCutout())
                intArrayOf(i.left, i.top, i.right, i.bottom)
            } else {
                @Suppress("DEPRECATION")
                intArrayOf(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            v.setPadding(40 + bars[0], 40 + bars[1], 40 + bars[2], 40 + bars[3])
            insets
        }
    }
    private fun text(s: String, size: Float = 16f) = TextView(this).apply { text = s; textSize = size; setPadding(0, 12, 0, 12) }
    private fun button(label: String, onClick: () -> Unit) = Button(this).apply { text = label; setOnClickListener { onClick() } }

    private fun showRegister() {
        val root = column()
        root.addView(text("Register this phone", 22f))
        root.addView(text("Use the phone that holds the bKash or Nagad number learners pay to. Paste the device token that Prep404 finance created for this phone. It is shown only once."))
        val url = EditText(this).apply { setText(settings.serverUrl); inputType = InputType.TYPE_TEXT_VARIATION_URI; hint = "Server address" }
        val token = EditText(this).apply { hint = "Device token (starts with p404sms_)"; inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD }
        val status = text("")
        // a registration that was started but not finished keeps its token on the phone, so it can be finished without it
        if (pendingToken() != null) {
            token.hint = "Leave empty to finish the registration you started"
            status.text = "A registration on this phone isn't finished. Press Save and check to finish it, or paste a new token to start over."
        }
        root.addView(url); root.addView(token)
        lateinit var save: Button
        save = button("Save and check") { onSave(url.text.toString().trim(), token.text.toString().trim(), status, save) }
        root.addView(save)
        root.addView(status)
        setContentView(root)
    }

    private fun inputProblem(url: String, token: String): String? = when {
        !url.startsWith("https://") -> "The server address must start with https://"
        !token.startsWith("p404sms_") -> "That doesn't look like a device token."
        else -> null
    }

    private fun pendingToken(): String? = settings.token?.takeIf { !settings.registered && DeviceKey.exists() }

    private fun onSave(url: String, typed: String, status: TextView, save: Button) {
        val token = typed.ifEmpty { pendingToken() ?: "" }
        inputProblem(url, token)?.let { status.text = it; return }
        status.text = "Checking…"
        save.isEnabled = false   // one check at a time, so an older answer can't undo a newer one
        val id = ++attempt
        io.execute {
            // Everything that changes the saved token or key happens here, on the one shared thread, so a check
            // from before the screen was rebuilt can't undo a newer one.
            val outcome = register(url, token)
            if (id != attempt) return@execute
            val message = settle(outcome)
            runOnUiThread {
                if (id != attempt) return@runOnUiThread
                if (message == null) {
                    // the screen may have been rebuilt (say, the phone was turned) while this ran: update the live one
                    live()?.show()
                } else if (!isDestroyed) {
                    save.isEnabled = true; status.text = message
                }
            }
        }
    }

    /** The key step's answer, then the details step's answer (the same failure when the key step failed). */
    private class Outcome(val key: ApiResult, val details: ApiResult)

    private fun register(url: String, token: String): Outcome {
        val sameToken = settings.token == token && settings.serverUrl == url.trimEnd('/') && DeviceKey.exists()
        val key = when {
            sameToken && settings.keyRegistered -> ApiResult(200, null)   // only the details are left to load
            sameToken -> sendKey()   // the last try may have reached the server: offer the same key again
            else -> {
                // drop any key left by an unfinished registration first, so a new token never offers an older key
                DeviceKey.delete()
                if (!settings.startRegistration(url, token)) return Outcome(ApiResult(-2, null), ApiResult(-2, null))
                // a new key for this registration; the server keeps its public half and refuses unsigned requests from then on
                if (runCatching { DeviceKey.create() }.isSuccess) sendKey() else ApiResult(-1, null)
            }
        }
        return Outcome(key, if (key.ok) loadDetails() else key)
    }

    private fun sendKey(): ApiResult =
        runCatching { Api(settings).registerKey() }.getOrElse { ApiResult(-1, null) }.also { if (it.ok) settings.keyRegistered = true }

    /** The key is accepted; a dropped connection or a server hiccup here is retried, never a reason to drop the key. */
    private fun loadDetails(): ApiResult {
        val api = Api(settings)
        var r = api.recent()
        var tries = 1
        while (!r.ok && transient(r) && tries < 3) {
            Thread.sleep(2_000L * tries); r = api.recent(); tries++
        }
        return r
    }

    private fun transient(r: ApiResult) = r.status == 0 || r.status >= 500

    /** Save what the server said. Returns the line to show, or null when the phone is ready. Runs on [io]. */
    private fun settle(o: Outcome): String? {
        val r = o.details
        if (r.ok) {
            val d = r.json!!.getJSONObject("device")
            val wallet = d.optString("wallet")
            settings.deviceLabel = d.optString("label"); settings.deviceWallet = wallet
            store.dropOtherWallets(wallet)   // SMS of the other wallet caught during setup stay on the phone and are deleted
            UploadWorker.schedulePeriodic(applicationContext); UploadWorker.kick(applicationContext)
            return null
        }
        if (o.key.ok && transient(r)) return "This phone is registered, but its details didn't load. Check the internet connection and press Save and check again."
        // the server took the key, so keep it: a refusal of the next step doesn't mean the server let the key go
        if (o.key.ok) return "This phone's key was accepted, but the next check failed: ${failureText(r)} Press Save and check to try again. If it keeps failing, ask an admin to reset this phone."
        // no answer to the key step: the server may have taken the key, so keep the token and key and offer the same key next time
        if (transient(o.key)) return "Couldn't reach the server. Check the internet connection and press Save and check again."
        settings.token = null; settings.keyRegistered = false; DeviceKey.delete()
        return failureText(r)
    }

    private fun failureText(r: ApiResult): String = when {
        r.status == -2 -> "This phone couldn't save the registration. Free up some storage and press Save and check again."
        r.status == -1 -> "This phone couldn't make a signing key. It needs Android 8 or newer with a working screen lock store."
        r.error == "key_already_registered" -> "This token is already tied to another phone's key. Ask an admin to reset this phone, then use the new token."
        r.error == "invalid_server_url" -> "That server address isn't valid."
        r.status == 401 -> "The server doesn't know this token, or the phone was turned off by finance."
        else -> "The server said: ${r.error ?: r.status}"
    }

    private lateinit var header: TextView
    private lateinit var list: ArrayAdapter<String>

    private fun showList() {
        val root = column()
        header = text("", 16f)
        root.addView(text("${settings.deviceLabel ?: "This phone"} · ${(settings.deviceWallet ?: "").replaceFirstChar { it.uppercase() }}", 22f))
        root.addView(header)
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(button("Send now") { UploadWorker.kick(this); refresh() })
        row.addView(button("Check matches") { refresh() })
        row.addView(button("Remove phone") { confirmForget() })
        root.addView(row)
        list = ArrayAdapter(this, android.R.layout.simple_list_item_1, mutableListOf())
        root.addView(ListView(this).apply {
            adapter = list
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
        })
        setContentView(root)
        render()
    }

    /** Ask the server which of this phone's SMS have been matched to a payment since they were sent. */
    private fun refresh() = io.execute {
        val r = Api(settings).recent()
        if (r.ok) {
            val salt = r.json!!.optString("salt")
            val arr = r.json.getJSONArray("sms")
            val matchedTags = (0 until arr.length()).map { arr.getJSONObject(it) }.filter { it.optBoolean("matched") }.map { it.getString("tag") }.toSet()
            settings.deviceWallet?.let { w ->
                // the server sends tags, not TrxIDs: work out which of this phone's own SMS they stand for
                val matched = store.recent().filter { it.wallet == w && TrxTag.of(salt, w, it.trxId) in matchedTags }.map { it.trxId }.toSet()
                store.applyMatched(w, matched)
            }
            if (settings.authError != null) { settings.authError = null; UploadWorker.kick(this) }
        } else if (r.status == 401) settings.authError = r.error ?: "unauthenticated"
        runOnUiThread { if (::list.isInitialized) render(if (r.status == 0) "Offline: showing what this phone knows." else null) }
    }

    private fun render(extra: String? = null) {
        val smsAllowed = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED
        val wallet = settings.deviceWallet
        val pending = store.pendingCount(wallet)
        header.text = listOfNotNull(
            if (!smsAllowed) "SMS permission is off. Allow it in Settings, or payments won't be seen." else null,
            settings.authError?.let { "The server refused this phone ($it). Sending is paused. Ask an admin to reset this phone for a new token, then remove and register the phone again." },
            if (pending > 0) "$pending SMS waiting to send." else "Nothing waiting to send.",
            extra,
        ).joinToString("\n")
        list.clear()
        list.addAll(store.recent().map { s ->
            val amount = "Tk %.2f".format(s.amountPaisa / 100.0)
            val state = when {
                s.status == "pending" && s.wallet != wallet -> "Not this phone's wallet, won't be sent"
                s.status == "pending" -> "Waiting to send" + (if (s.attempts > 0) " (tried ${s.attempts}×: ${s.note})" else "")
                s.status == "refused" -> "Server refused: ${s.note}"
                s.matched -> "Matched to a payment"
                else -> "Sent. No payment with this TrxID yet"
            }
            "${s.trxId} · $amount from ${s.senderNumber ?: "unknown number"}\n${s.receivedAt.replace('T', ' ').take(16)} UTC · $state"
        })
        list.notifyDataSetChanged()
    }

    private fun confirmForget() {
        val unsent = store.pendingCount(settings.deviceWallet)
        val lost = if (unsent > 0) "$unsent SMS haven't been sent yet and will be lost." else "Every SMS has been sent."
        AlertDialog.Builder(this).setTitle("Remove this phone?")
            .setMessage("The token and the list on this phone are deleted. $lost Finance should also turn the device off.")
            .setPositiveButton("Remove") { _, _ -> forget() }
            .setNegativeButton("Cancel", null).show()
    }

    private fun forget() {
        val id = ++attempt
        io.execute {
            UploadWorker.cancel(applicationContext); settings.forget(); store.clear()
            runOnUiThread { if (id == attempt) live()?.show() }
        }
    }

    companion object {
        /** One thread for the whole app, shared by every copy of this screen, so checks and removals run in order. */
        private val io = Executors.newSingleThreadExecutor()
        /** The newest register or remove action; an older one's answer is dropped. Only changed on the UI thread. */
        @Volatile private var attempt = 0L
        /** The newest copy of this screen, so an answer that comes back after the screen was rebuilt still shows. */
        private var current: WeakReference<MainActivity>? = null
        private fun live(): MainActivity? = current?.get()?.takeIf { !it.isDestroyed }
    }
}
