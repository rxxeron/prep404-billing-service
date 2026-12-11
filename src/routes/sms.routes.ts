import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { RedisService } from '../redis/redis.service';
import { requireStaffRole, StaffJwtPayload } from '../middleware/rbac.middleware';
import { sendInternalError } from '../services/http_errors';
import {
  activatePendingPayment,
  balanceChainOk,
  editDistance,
  hashDeviceToken,
  matchSmsToPayment,
  newDeviceToken,
  parsePaymentSms,
} from '../services/sms_match.service';

const IngestSchema = z.object({
  sender: z.string().trim().min(1).max(40),
  body: z.string().trim().min(1).max(1000),
  receivedAt: z.string().datetime().optional(),
  batteryPct: z.number().int().min(0).max(100).optional(),
});

const DeviceSchema = z.object({
  label: z.string().trim().min(2).max(80),
  wallet: z.enum(['bKash', 'Nagad']),
  walletNumber: z.string().trim().regex(/^01[3-9]\d{8}$/),
});

const LinkSchema = z.object({
  smsId: z.string().uuid(),
  note: z.string().trim().max(300).optional(),
});

/** Looks for an SMS that arrived before the learner submitted their TrxID. */
export async function matchExistingSmsForTrx(db: Pool, wallet: string, trxId: string): Promise<string | null> {
  if (!trxId || (wallet !== 'bKash' && wallet !== 'Nagad')) return null;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const sms = await client.query(
      `SELECT id FROM public.payment_sms_inbox
        WHERE wallet = $1 AND upper(trx_id) = upper($2) AND matched_transaction_id IS NULL
        LIMIT 1`,
      [wallet, trxId],
    );
    const verified = sms.rows[0] ? await matchSmsToPayment(client, sms.rows[0].id) : null;
    await client.query('COMMIT');
    return verified;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export const smsRoutes: FastifyPluginAsync<{ db: Pool; redis: RedisService }> = async (
  app: FastifyInstance,
  opts,
) => {
  const { db } = opts;

  // Forwarder phone → server. Authenticated by a per-device token (stored hashed).
  app.post(
    '/api/v1/billing/sms/ingest',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const token = String(req.headers['x-device-token'] || '');
      if (token.length < 20) return reply.status(401).send({ error: 'Device token required.' });
      const parsed = IngestSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid SMS payload.' });

      const dev = await db.query(
        `UPDATE public.payment_sms_devices
            SET last_seen_at = now(), battery_pct = COALESCE($2, battery_pct)
          WHERE token_hash = $1 AND is_active
          RETURNING id`,
        [hashDeviceToken(token), parsed.data.batteryPct ?? null],
      );
      const deviceId: string | undefined = dev.rows[0]?.id;
      if (!deviceId) return reply.status(401).send({ error: 'Unknown or disabled device.' });

      const sms = parsePaymentSms(parsed.data.sender, parsed.data.body);
      if (!sms) return reply.send({ accepted: false, reason: 'not_a_payment_sms' });

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Serialize per device so the balance chain is computed in order.
        await client.query('SELECT id FROM public.payment_sms_devices WHERE id = $1::uuid FOR UPDATE', [deviceId]);
        const prev = await client.query(
          `SELECT balance_bdt FROM public.payment_sms_inbox
            WHERE device_id = $1::uuid AND wallet = $2 AND balance_bdt IS NOT NULL
            ORDER BY received_at DESC LIMIT 1`,
          [deviceId, sms.wallet],
        );
        const chain = balanceChainOk(prev.rows[0] ? Number(prev.rows[0].balance_bdt) : null, sms.amountBdt, sms.balanceBdt);

        const ins = await client.query(
          `INSERT INTO public.payment_sms_inbox
             (device_id, wallet, sender_number, amount_bdt, trx_id, balance_bdt, balance_chain_ok, received_at, raw_text)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now()), $9)
           ON CONFLICT (wallet, trx_id) DO NOTHING
           RETURNING id`,
          [deviceId, sms.wallet, sms.senderNumber, sms.amountBdt, sms.trxId, sms.balanceBdt, chain,
            parsed.data.receivedAt ?? null, parsed.data.body],
        );
        if (!ins.rows[0]) {
          await client.query('COMMIT');
          return reply.send({ accepted: true, duplicate: true });
        }
        if (prev.rows[0] && sms.balanceBdt != null) {
          await client.query('UPDATE public.payment_sms_devices SET last_balance_bdt = $2 WHERE id = $1::uuid', [deviceId, sms.balanceBdt]);
        }
        const matched = await matchSmsToPayment(client, ins.rows[0].id);
        await client.query('COMMIT');
        return reply.send({ accepted: true, trxId: sms.trxId, balanceChainOk: chain, matchedTransactionId: matched });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  app.get(
    '/api/v1/management/billing/sms-devices',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (_req, reply) => {
      try {
        const res = await db.query(
          `SELECT id, label, wallet, wallet_number AS "walletNumber", is_active AS "isActive",
                  last_seen_at AS "lastSeenAt", battery_pct AS "batteryPct", last_balance_bdt AS "lastBalanceBdt",
                  (SELECT COUNT(*)::int FROM public.payment_sms_inbox s WHERE s.device_id = d.id AND s.balance_chain_ok = false) AS "brokenChainCount"
             FROM public.payment_sms_devices d ORDER BY created_at`,
        );
        return reply.send({ success: true, devices: res.rows });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  // The token is shown once; only its hash is stored.
  app.post(
    '/api/v1/management/billing/sms-devices',
    { preHandler: requireStaffRole(['super_admin']) },
    async (req, reply) => {
      const parsed = DeviceSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid device details.' });
      const staff = (req as any).staffUser as StaffJwtPayload;
      const token = newDeviceToken();
      try {
        const res = await db.query(
          `INSERT INTO public.payment_sms_devices (label, wallet, wallet_number, token_hash)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [parsed.data.label, parsed.data.wallet, parsed.data.walletNumber, hashDeviceToken(token)],
        );
        await db.query(
          `INSERT INTO public.staff_audit_logs (actor_email, actor_role, action, entity_type, entity_id, metadata)
           VALUES ($1, $2, 'billing.sms_device.created', 'payment_sms_device', $3, $4::jsonb)`,
          [staff.email, staff.role, res.rows[0].id, JSON.stringify({ label: parsed.data.label, wallet: parsed.data.wallet })],
        );
        return reply.status(201).send({ success: true, id: res.rows[0].id, deviceToken: token });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/management/billing/sms-devices/:id/disable',
    { preHandler: requireStaffRole(['super_admin']) },
    async (req, reply) => {
      try {
        await db.query('UPDATE public.payment_sms_devices SET is_active = false WHERE id = $1::uuid', [req.params.id]);
        return reply.send({ success: true });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  // Closest unmatched SMS for a pending payment (typo'd TrxID, wrong amount, etc.).
  app.get<{ Params: { id: string } }>(
    '/api/v1/management/billing/transactions/:id/sms-candidates',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (req, reply) => {
      try {
        const txRes = await db.query(
          `SELECT payment_method, provider_trx_id, amount_bdt, payer_account, created_at
             FROM public.payment_transactions WHERE id = $1::uuid`,
          [req.params.id],
        );
        const tx = txRes.rows[0];
        if (!tx) return reply.status(404).send({ error: 'Transaction not found.' });
        const smsRes = await db.query(
          `SELECT id, wallet, trx_id AS "trxId", amount_bdt AS "amountBdt", sender_number AS "senderNumber",
                  balance_chain_ok AS "balanceChainOk", received_at AS "receivedAt", raw_text AS "rawText"
             FROM public.payment_sms_inbox
            WHERE matched_transaction_id IS NULL AND wallet = $1
              AND received_at BETWEEN $2::timestamptz - interval '3 days' AND $2::timestamptz + interval '3 days'
            ORDER BY received_at DESC LIMIT 200`,
          [tx.payment_method, tx.created_at],
        );
        const wantTrx = String(tx.provider_trx_id || '');
        const wantAmount = Number(tx.amount_bdt);
        const payer = String(tx.payer_account || '').replace(/\D/g, '').slice(-11);
        const candidates = smsRes.rows
          .map((s) => {
            const distance = editDistance(wantTrx, s.trxId);
            const amountOk = Number(s.amountBdt) >= wantAmount;
            const senderOk = !!s.senderNumber && s.senderNumber === payer;
            const score = (distance === 0 ? 60 : distance === 1 ? 45 : distance === 2 ? 25 : 0) + (amountOk ? 25 : 0) + (senderOk ? 15 : 0);
            return { ...s, trxDistance: distance, amountOk, senderOk, score };
          })
          .filter((c) => c.score >= 40)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5);
        return reply.send({ success: true, candidates });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  // Staff confirms a near-match (e.g. one-character TrxID typo) and links the SMS.
  app.post<{ Params: { id: string } }>(
    '/api/v1/management/billing/transactions/:id/link-sms',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (req, reply) => {
      const parsed = LinkSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ error: 'Choose an SMS to link.' });
      const staff = (req as any).staffUser as StaffJwtPayload;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const sms = await client.query(
          `SELECT id, trx_id, amount_bdt FROM public.payment_sms_inbox
            WHERE id = $1::uuid AND matched_transaction_id IS NULL FOR UPDATE`,
          [parsed.data.smsId],
        );
        if (!sms.rows[0]) {
          await client.query('ROLLBACK');
          return reply.status(409).send({ error: 'That SMS is already linked to another payment.' });
        }
        const ok = await activatePendingPayment(client, req.params.id, staff.email, parsed.data.note || `Linked to SMS ${sms.rows[0].trx_id}`);
        if (!ok) {
          await client.query('ROLLBACK');
          return reply.status(400).send({ error: 'This payment is no longer pending.' });
        }
        await client.query(
          `UPDATE public.payment_sms_inbox SET matched_transaction_id = $2::uuid, status = 'matched', matched_at = now()
            WHERE id = $1::uuid`,
          [parsed.data.smsId, req.params.id],
        );
        await client.query(
          `INSERT INTO public.staff_audit_logs (actor_email, actor_role, action, entity_type, entity_id, metadata)
           VALUES ($1, $2, 'billing.transaction.linked_sms', 'payment_transaction', $3, $4::jsonb)`,
          [staff.email, staff.role, req.params.id, JSON.stringify({ smsId: parsed.data.smsId, smsTrxId: sms.rows[0].trx_id, note: parsed.data.note ?? null })],
        );
        await client.query('COMMIT');
        return reply.send({ success: true, status: 'verified' });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );
};
