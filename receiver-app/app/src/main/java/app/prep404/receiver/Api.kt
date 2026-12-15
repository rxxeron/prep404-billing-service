package app.prep404.receiver

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.MalformedURLException
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale

/** What the server said. status 0 means the server could not be reached. */
data class ApiResult(val status: Int, val json: JSONObject?) {
    val ok get() = status in 200..299
    val error: String? get() = json?.optString("error")?.takeIf { it.isNotEmpty() }
}

/**
 * The receiver routes on prep404-backend's billing service. The token names this phone; [DeviceKey] signs every request.
 * The token and server address are read once, when the Api is made, so every attempt of one job (the clock retry
 * included) goes to the same server with the same token even if the phone is removed or registered again meanwhile.
 */
class Api(private val settings: Settings) {
    private val token: String? = settings.token
    private val serverUrl: String = settings.serverUrl

    fun ingest(sms: QueuedSms, batteryPct: Int?): ApiResult {
        val body = JSONObject().apply {
            put("sender", sms.smsSender); put("body", sms.body); put("receivedAt", sms.receivedAt)
            if (batteryPct != null) put("batteryPct", batteryPct)
        }.toString()
        return send("POST", "/api/v2/billing/sms/ingest", body)
    }

    fun recent(): ApiResult = send("GET", "/api/v2/billing/sms/recent", "")

    /** First connect: register this phone's public key. The request is signed by that same key. */
    fun registerKey(): ApiResult = send("POST", "/api/v2/billing/sms/key", JSONObject().put("publicKey", DeviceKey.publicKeyBase64()).toString())

    private fun send(method: String, path: String, body: String, retriedClock: Boolean = false): ApiResult {
        val token = token ?: return ApiResult(401, JSONObject().put("error", "not_registered"))
        if (!DeviceKey.exists()) return ApiResult(401, JSONObject().put("error", "key_missing"))
        val url = parseUrl(serverUrl + path) ?: return ApiResult(400, JSONObject().put("error", "invalid_server_url"))
        if (url.protocol != "https") return ApiResult(400, JSONObject().put("error", "server_must_be_https"))
        val ts = System.currentTimeMillis() + settings.clockOffsetMs
        // the key can be removed between exists() and here (phone removed mid-send): report it, don't crash
        val signature = try { DeviceKey.sign(RequestSigner.signedText(ts, method, path, body)) } catch (e: Exception) {
            return ApiResult(401, JSONObject().put("error", "key_missing"))
        }
        val conn = try {
            (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method; connectTimeout = 15_000; readTimeout = 20_000; useCaches = false
                setRequestProperty("x-device-token", token)
                setRequestProperty("x-device-timestamp", ts.toString())
                setRequestProperty("x-device-signature", signature)
                setRequestProperty("accept", "application/json")
                if (method == "POST") { doOutput = true; setRequestProperty("content-type", "application/json") }
            }
        } catch (e: IOException) {
            return ApiResult(0, JSONObject().put("error", "offline").put("message", e.message ?: "network error"))
        }
        return try {
            if (method == "POST") conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            conn.getHeaderField("Date")?.let { serverDate(it) }?.let { settings.clockOffsetMs = it - System.currentTimeMillis() }
            val text = (if (status < 400) conn.inputStream else conn.errorStream)?.use { it.readBytes().toString(Charsets.UTF_8) }
            val json = text?.let { runCatching { JSONObject(it) }.getOrNull() }
            val result = ApiResult(status, json)
            // a wrong phone clock: the offset was just corrected from the server's Date header, so try once more
            if (status == 401 && result.error == "stale_request" && !retriedClock) send(method, path, body, true) else result
        } catch (e: IOException) {
            ApiResult(0, JSONObject().put("error", "offline").put("message", e.message ?: "network error"))
        } finally {
            conn.disconnect()
        }
    }

    /** null for an address that isn't a valid absolute URL (spaces, a missing scheme, a bad port). */
    private fun parseUrl(s: String): URL? =
        try { URI(s).toURL() }
        catch (e: URISyntaxException) { null }
        catch (e: MalformedURLException) { null }
        catch (e: IllegalArgumentException) { null }

    private fun serverDate(h: String): Long? =
        runCatching { SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US).parse(h)?.time }.getOrNull()
}
