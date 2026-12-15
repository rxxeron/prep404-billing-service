package app.prep404.receiver

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.pm.PackageManager
import android.os.Bundle
import android.text.InputType
import android.view.ViewGroup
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

    private fun column(): LinearLayout = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(40, 40, 40, 40) }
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
        root.addView(button("Save and check") {
            val t = token.text.toString().trim(); val u = url.text.toString().trim()
            if (!u.startsWith("https://")) { status.text = "The server address must start with https://"; return@button }
            if (!t.startsWith("p404sms_")) { status.text = "That doesn't look like a device token."; return@button }
            status.text = "Checking…"
            io.execute {
                settings.serverUrl = u; settings.token = t; settings.authError = null
                // a new key for this registration; the server keeps its public half and refuses unsigned requests from then on
                val api = Api(settings)
                val r = runCatching { DeviceKey.create(); api.registerKey() }.getOrElse { ApiResult(-1, null) }.let { k -> if (k.ok) api.recent() else k }
                runOnUiThread {
                    if (r.ok) {
                        val d = r.json!!.getJSONObject("device")
                        settings.deviceLabel = d.optString("label"); settings.deviceWallet = d.optString("wallet")
                        UploadWorker.schedulePeriodic(this); UploadWorker.kick(this); show()
                    } else {
                        settings.token = null; DeviceKey.delete()
                        status.text = when {
                            r.status == -1 -> "This phone couldn't make a signing key. It needs Android 8 or newer with a working screen lock store."
                            r.error == "key_already_registered" -> "This token is already tied to another phone's key. Ask an admin to reset this phone, then use the new token."
                            r.status == 0 -> "Couldn't reach the server. Check the internet connection."
                            r.status == 401 -> "The server doesn't know this token, or the phone was turned off by finance."
                            else -> "The server said: ${r.error ?: r.status}"
                        }
                    }
                }
            }
        })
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
            .setPositiveButton("Remove") { _, _ -> settings.forget(); store.clear(); show() }
            .setNegativeButton("Cancel", null).show()
    }

    override fun onDestroy() { io.shutdown(); super.onDestroy() }

}
