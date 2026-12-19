package app.prep404.receiver

import android.content.ContentValues
import android.content.Context
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/** One payment SMS waiting to go to the server, or already sent. */
data class QueuedSms(
    val id: Long, val wallet: String, val trxId: String, val amountPaisa: Long, val senderNumber: String?,
    val smsSender: String, val body: String, val receivedAt: String,
    val status: String, val note: String?, val matched: Boolean, val attempts: Int,
)

/**
 * The offline queue. (wallet, trx_id) is unique, so the same SMS is never queued twice, and the server ignores a
 * resend of an SMS it already has. Status: pending (not sent yet), sent (server has it), refused (server said no).
 */
class Store private constructor(ctx: Context) : SQLiteOpenHelper(ctx, "receiver.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE sms (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                wallet TEXT NOT NULL, trx_id TEXT NOT NULL, amount_paisa INTEGER NOT NULL, sender_number TEXT,
                sms_sender TEXT NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending', note TEXT, matched INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 0,
                UNIQUE (wallet, trx_id))"""
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Only version 1 exists so far. A later schema change bumps the version and migrates here.
    }

    /** Returns false when this SMS was already queued. */
    fun enqueue(p: PaymentSms, smsSender: String, body: String, receivedAt: String): Boolean {
        val v = ContentValues().apply {
            put("wallet", p.wallet); put("trx_id", p.trxId); put("amount_paisa", p.amountPaisa)
            put("sender_number", p.senderNumber); put("sms_sender", smsSender); put("body", body); put("received_at", receivedAt)
        }
        return writableDatabase.insertWithOnConflict("sms", null, v, SQLiteDatabase.CONFLICT_IGNORE) != -1L
    }

    /** This wallet's unsent SMS, oldest first. Filtered before the limit, so other rows can't fill a batch. */
    fun pending(wallet: String): List<QueuedSms> = query("status = 'pending' AND wallet = ?", "id ASC", 100, arrayOf(wallet))
    fun recent(): List<QueuedSms> = query(null, "id DESC", 100)
    /** Every unsent row, whatever its wallet: what removing the phone would delete. */
    fun unsentCount(): Int = DatabaseUtils.queryNumEntries(readableDatabase, "sms", "status = 'pending'").toInt()
    fun pendingCount(wallet: String?): Int =
        if (wallet == null) 0 else DatabaseUtils.queryNumEntries(readableDatabase, "sms", "status = 'pending' AND wallet = ?", arrayOf(wallet)).toInt()

    fun markSent(id: Long, matched: Boolean, note: String?) = update(id, "sent", note, matched)
    fun markRefused(id: Long, note: String) = update(id, "refused", note, false)
    fun bumpAttempts(id: Long, note: String) {
        writableDatabase.execSQL("UPDATE sms SET attempts = attempts + 1, note = ? WHERE id = ?", arrayOf(note, id))
    }

    /** Server's view of which TrxIDs have been matched to a payment since they were sent. */
    fun applyMatched(wallet: String, matchedTrxIds: Set<String>) {
        val db = writableDatabase
        for (trx in matchedTrxIds) db.execSQL("UPDATE sms SET matched = 1 WHERE wallet = ? AND trx_id = ?", arrayOf(wallet, trx))
    }

    fun clear() = writableDatabase.delete("sms", null, null)

    /** SMS of the other wallet, kept before this phone knew which wallet it is for. They never leave the phone. */
    fun dropOtherWallets(wallet: String) = writableDatabase.delete("sms", "wallet != ?", arrayOf(wallet))

    /** matched only ever goes from 0 to 1: an older upload result must not undo a match the server reported since. */
    private fun update(id: Long, status: String, note: String?, matched: Boolean) {
        writableDatabase.execSQL(
            "UPDATE sms SET status = ?, note = ?, matched = CASE WHEN matched = 1 OR ? = 1 THEN 1 ELSE 0 END WHERE id = ?",
            arrayOf<Any?>(status, note, if (matched) 1 else 0, id),
        )
    }

    private fun query(where: String?, order: String, limit: Int, args: Array<String>? = null): List<QueuedSms> =
        readableDatabase.query("sms", null, where, args, null, null, order, limit.toString()).use { c ->
            buildList {
                while (c.moveToNext()) add(
                    QueuedSms(
                        id = c.getLong(c.getColumnIndexOrThrow("id")),
                        wallet = c.getString(c.getColumnIndexOrThrow("wallet")),
                        trxId = c.getString(c.getColumnIndexOrThrow("trx_id")),
                        amountPaisa = c.getLong(c.getColumnIndexOrThrow("amount_paisa")),
                        senderNumber = c.getString(c.getColumnIndexOrThrow("sender_number")),
                        smsSender = c.getString(c.getColumnIndexOrThrow("sms_sender")),
                        body = c.getString(c.getColumnIndexOrThrow("body")),
                        receivedAt = c.getString(c.getColumnIndexOrThrow("received_at")),
                        status = c.getString(c.getColumnIndexOrThrow("status")),
                        note = c.getString(c.getColumnIndexOrThrow("note")),
                        matched = c.getInt(c.getColumnIndexOrThrow("matched")) == 1,
                        attempts = c.getInt(c.getColumnIndexOrThrow("attempts")),
                    )
                )
            }
        }

    companion object {
        @Volatile private var instance: Store? = null
        fun get(ctx: Context): Store = instance ?: synchronized(this) { instance ?: Store(ctx.applicationContext).also { instance = it } }
    }
}
