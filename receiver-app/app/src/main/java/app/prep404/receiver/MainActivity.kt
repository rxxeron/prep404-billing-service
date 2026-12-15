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
import java.util.concurrent.Executors

/**
 * Two screens: register this phone (server address + the device token finance gave you), then the list of payment SMS
 * this phone has received and what the server did with each. There is deliberately no way to approve a payment here.
 */
class MainActivity : Activity() {
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var settings: Settings
    private lateinit var store: Store

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        store = Store.get(this)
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
        // Android 15 draws the app behind the status and navigation bars, so pad the screen by their size
        setOnApplyWindowInsetsListener { v, insets ->
            val bars: IntArray = if (Build.VERSION.SDK_INT >= 30) {
                val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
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
        root.addView(url); root.addView(token)
        lateinit var save: Button
        save = button("Save and check") {
            val t = token.text.toString().trim(); val u = url.text.toString().trim()
            if (!u.startsWith("https://")) { status.text = "The server address must start with https://"; return@button }
            if (!t.startsWith("p404sms_")) { status.text = "That doesn't look like a device token."; return@button }
            status.text = "Checking…"
            save.isEnabled = false   // one check at a time, so an older answer can't undo a newer one
            io.execute {
                // same token, and the server already took this phone's key: only the details are left to load
                val resume = settings.keyRegistered && settings.token == t && settings.serverUrl == u.trimEnd('/') && DeviceKey.exists()
                val api = Api(settings)
                val key: ApiResult = if (resume) ApiResult(200, null) else {
                    settings.nextGeneration()
                    settings.serverUrl = u; settings.token = t; settings.authError = null; settings.keyRegistered = false
                    // a new key for this registration; the server keeps its public half and refuses unsigned requests from then on
                    runCatching { DeviceKey.create(); api.registerKey() }.getOrElse { ApiResult(-1, null) }
                        .also { if (it.ok) settings.keyRegistered = true }
                }
                // the key is accepted; a dropped connection or a server hiccup here is retried, never a reason to drop the key
                var r = if (key.ok) api.recent() else key
                var tries = 1
                while (key.ok && !r.ok && (r.status == 0 || r.status >= 500) && tries < 3) {
                    Thread.sleep(2_000L * tries); r = api.recent(); tries++
                }
                val result = r
                runOnUiThread {
                    save.isEnabled = true
                    when {
                        result.ok -> {
                            val d = result.json!!.getJSONObject("device")
                            settings.deviceLabel = d.optString("label"); settings.deviceWallet = d.optString("wallet")
                            UploadWorker.schedulePeriodic(this); UploadWorker.kick(this); show()
                        }
                        key.ok && (result.status == 0 || result.status >= 500) ->
                            status.text = "This phone is registered, but its details didn't load. Check the internet connection and press Save and check again."
                        else -> {
                            settings.token = null; settings.keyRegistered = false; DeviceKey.delete()
                            status.text = when {
                                result.status == -1 -> "This phone couldn't make a signing key. It needs Android 8 or newer with a working screen lock store."
                                result.error == "key_already_registered" -> "This token is already tied to another phone's key. Ask an admin to reset this phone, then use the new token."
                                result.error == "invalid_server_url" -> "That server address isn't valid."
                                result.status == 0 -> "Couldn't reach the server. Check the internet connection."
                                result.status == 401 -> "The server doesn't know this token, or the phone was turned off by finance."
                                else -> "The server said: ${result.error ?: result.status}"
                            }
                        }
                    }
                }
            }
        }
        root.addView(save)
        root.addView(status)
        setContentView(root)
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
        val pending = store.pendingCount()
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
        AlertDialog.Builder(this).setTitle("Remove this phone?")
            .setMessage("The token and the list on this phone are deleted. SMS that haven't been sent yet are lost. Finance should also turn the device off.")
            .setPositiveButton("Remove") { _, _ -> UploadWorker.cancel(this); settings.forget(); store.clear(); show() }
            .setNegativeButton("Cancel", null).show()
    }

    override fun onDestroy() { io.shutdown(); super.onDestroy() }

}
