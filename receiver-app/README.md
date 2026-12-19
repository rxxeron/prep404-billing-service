# Prep404 Receiver (Android)

The app for the phone that holds the bKash or Nagad number learners send manual payments to. It turns that phone into
the receiving side of the payment check: every incoming-money SMS from the official bKash or Nagad sender goes to the
billing service, which settles a payment only when the SMS matches the learner's TrxID, wallet, amount and sender number.

What it does:
- Listens for incoming SMS (`RECEIVE_SMS` only; it never reads the inbox, sends SMS or touches calls).
- Keeps only incoming-money SMS from the official senders (`bKash`/`16247`, `NAGAD`/`16167`). Personal SMS and OTPs are
  ignored and never leave the phone.
- Queues each one on the phone (one row per wallet + TrxID, so nothing is queued twice) and sends it with WorkManager:
  it waits for internet, retries with growing gaps, and survives restarts. The server also ignores a resend.
- Makes its own signing key (EC P-256) inside the Android Keystore when the phone is registered. The key can't be copied
  off the phone; only its public half goes to the server, once. Every request is then signed (ECDSA over the time,
  method, path and body, 5-minute window, clock corrected from the server's time), and the server refuses unsigned
  requests for that device. So a copied device token on its own can't send SMS or read anything.
- Never receives TrxIDs from the server. The server's list sends a short tag for each SMS, and the phone works out
  which of its own SMS each tag stands for.
- Shows the SMS it has seen and what happened: waiting to send, sent, matched to a payment, or refused by the server.
- Cannot approve, reject or change any payment. Finance does that in the admin site, and only against an SMS.

Server side: `POST /api/v2/billing/sms/key`, `POST /api/v2/billing/sms/ingest` and `GET /api/v2/billing/sms/recent` in
prep404-backend's billing service.

## Get the APK

Google Play only allows SMS permissions for default SMS apps and a few other kinds of app, so this is installed as an
APK, not from the Play Store.

- **From CI:** every pull request that touches `receiver-app/` builds a debug APK. Open the run of
  "Receiver app (Android)" on the PR and download the `prep404-receiver-debug-apk` artifact.
- **From Android Studio:** open `receiver-app/`, then Build > Build App Bundle(s) / APK(s) > Build APK(s). For the phone
  you keep long-term, use Build > Generate Signed App Bundle / APK with your own key, so later versions install over it.
  A debug APK from CI is signed with a throwaway key, so a newer one needs the old one removed first. Removing the app
  deletes its queue: first open it, press **Send now** and wait until nothing is waiting to send. SMS that arrive while
  the app is removed are not picked up later, so replace it when no payment is expected.

Install: copy the APK to the phone, open it, and allow "Install unknown apps" for the file manager when Android asks.

## Register the phone

1. An admin creates the device for this wallet number in the billing service:
   `POST /api/v2/management/billing/sms-devices` with `{ "label": "Office bKash phone", "wallet": "bkash", "walletNumber": "01XXXXXXXXX" }`
   (signed in as an admin). The answer has a `token` that starts with `p404sms_`. It is shown once.
2. On the phone, open Prep404 Receiver, allow SMS, paste the token and keep the server address
   `https://api.prep404.app`. Tap **Save and check**. The phone makes its key and registers it; its label and wallet
   appear when the server accepts it.
3. One phone per wallet number. To retire a phone, an admin calls
   `POST /api/v2/management/billing/sms-devices/<id>/disable`, then tap **Remove phone** in the app.
4. A phone that was wiped, reinstalled or replaced: an admin calls
   `POST /api/v2/management/billing/sms-devices/<id>/reset-key`. That gives a new token (shown once) and clears the old
   key; the old token stops working. Remove and register the phone again with the new token.

Keep the phone charged and online. On some phones (Xiaomi, Oppo, Vivo, Samsung) also turn off battery optimisation for
the app, or the system may delay sending.

## Tests

`gradle testDebugUnitTest` runs the parser tests (the same SMS cases as the server's), checks the signed text and the
TrxID tag against what the server computes, and round-trips an ECDSA signature.

## Dependencies

Versions live in `gradle/libs.versions.toml`. `gradle/verification-metadata.xml` holds the SHA-256 of every
dependency, and the build refuses any download that doesn't match. After changing a version, run
`gradle --write-verification-metadata sha256 testDebugUnitTest assembleDebug`. The file covers what Gradle
downloads as dependencies (libraries and build plugins, AAPT2 for Linux, macOS and Windows), not the Android SDK or the
Gradle download itself. Before committing it, read the diff: every new checksum should belong to a version you changed.
Check each new one before committing: download that file yourself from the repository that publishes it (Maven Central
or Google's Maven repository), confirm its SHA-1 matches the `.sha1` published next to it, then compute its SHA-256 and
confirm it equals the new entry.
An existing entry that gained a second checksum, or changed, for a version you didn't touch is a reason to stop and
find out why, not to commit it.
