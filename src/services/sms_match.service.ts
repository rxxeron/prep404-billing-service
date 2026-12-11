import crypto from 'crypto';
import { PoolClient } from 'pg';

/**
 * Non-merchant bKash / Nagad auto-verification.
 *
 * A phone holding the Prep404 personal wallet SIM forwards incoming "money received"
 * SMS to POST /api/v1/billing/sms/ingest. We parse amount, sender, TrxID and balance,
 * and match them against learners' pending manual-TrxID payments.
 *
 * Safety:
 * - Only SMS from the official wallet short codes are parsed.
 * - The balance chain (previous balance + amount = new balance) is checked per device;
 *   a broken chain never auto-verifies, it goes to staff review instead.
 * - An SMS can be linked to one transaction only (unique index), so a TrxID can't be reused.
 */

export type Wallet = 'bKash' | 'Nagad';

export interface ParsedSms {
  wallet: Wallet;
  amountBdt: number;
  senderNumber: string | null;
  trxId: string;
  balanceBdt: number | null;
}

const WALLET_SENDERS: Record<string, Wallet> = {
  bkash: 'bKash',
  '16247': 'bKash',
  nagad: 'Nagad',
  '16167': 'Nagad',
};

const num = (s: string | undefined): number | null => {
  if (!s) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

const phone = (s: string | undefined): string | null => {
  if (!s) return null;
  const d = s.replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('880')) return `0${d.slice(3)}`;
  return d.length === 11 && d.startsWith('01') ? d : null;
};

export function walletForSender(sender: string): Wallet | null {
  return WALLET_SENDERS[sender.trim().toLowerCase().replace(/[^a-z0-9]/g, '')] ?? null;
}

/** Returns null for anything that is not an incoming-money SMS from bKash / Nagad. */
export function parsePaymentSms(sender: string, body: string): ParsedSms | null {
  const wallet = walletForSender(sender);
  if (!wallet) return null;
  const text = body.replace(/\s+/g, ' ').trim();

  if (wallet === 'bKash') {
    // "You have received Tk 499.00 from 01812555019. Fee Tk 0.00. Balance Tk 18,240.50. TrxID BKC7H2Q9XL at 11/12/2026 21:27"
    const m = text.match(/received\s+Tk\s*([\d,]+(?:\.\d+)?)\s+from\s+(\+?\d[\d\s-]{9,16})/i);
    const trx = text.match(/TrxID\s*:?\s*([A-Z0-9]{8,12})/i);
    if (!m || !trx) return null;
    return {
      wallet,
      amountBdt: num(m[1]) ?? 0,
      senderNumber: phone(m[2]),
      trxId: trx[1].toUpperCase(),
      balanceBdt: num(text.match(/Balance\s*:?\s*Tk\s*([\d,]+(?:\.\d+)?)/i)?.[1]),
    };
  }

  // Nagad: "Money Received. Amount: Tk 499.00 Sender: 01812555019 Ref: ... TxnID: 73A9K2M1 Balance: Tk 1,234.00 11/12/2026 21:27"
  if (!/money\s+received|received/i.test(text)) return null;
  const amount = text.match(/Amount\s*:?\s*Tk\s*([\d,]+(?:\.\d+)?)/i);
  const trx = text.match(/Tx[n]?ID\s*:?\s*([A-Z0-9]{6,12})/i);
  if (!amount || !trx) return null;
  return {
    wallet,
    amountBdt: num(amount[1]) ?? 0,
    senderNumber: phone(text.match(/Sender\s*:?\s*(\+?\d[\d\s-]{9,16})/i)?.[1]),
    trxId: trx[1].toUpperCase(),
    balanceBdt: num(text.match(/Balance\s*:?\s*Tk\s*([\d,]+(?:\.\d+)?)/i)?.[1]),
  };
}

/** true = chain holds, false = broken (possible fake SMS), null = can't tell (first SMS / no balance). */
export function balanceChainOk(prevBalance: number | null, amount: number, newBalance: number | null): boolean | null {
  if (prevBalance == null || newBalance == null) return null;
  return Math.abs(prevBalance + amount - newBalance) < 0.01;
}

/** Levenshtein distance, capped for speed (TrxIDs are ~10 chars). */
export function editDistance(a: string, b: string): number {
  a = a.toUpperCase();
  b = b.toUpperCase();
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

export const hashDeviceToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

export const newDeviceToken = (): string => `p404sms_${crypto.randomBytes(24).toString('base64url')}`;

/**
 * Marks a pending manual payment verified and activates its subscription.
 * Caller holds a transaction; returns false when the payment isn't pending any more.
 */
export async function activatePendingPayment(
  client: PoolClient,
  transactionId: string,
  reviewer: string,
  note: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT pt.id, pt.user_id, pt.subscription_id, pt.status, sp.tier
       FROM public.payment_transactions pt
       LEFT JOIN public.subscription_plans sp ON sp.slug = pt.plan_slug
      WHERE pt.id = $1::uuid FOR UPDATE OF pt`,
    [transactionId],
  );
  const tx = res.rows[0];
  if (!tx || tx.status !== 'pending') return false;

  await client.query(
    `UPDATE public.payment_transactions
        SET status = 'verified', reviewed_by_email = $2, reviewed_at = now(),
            review_note = COALESCE(review_note, $3), updated_at = now()
      WHERE id = $1::uuid`,
    [transactionId, reviewer, note],
  );
  if (tx.subscription_id) {
    await client.query(
      `UPDATE public.user_subscriptions SET status = 'expired', auto_renew = false, updated_at = now()
        WHERE user_id = $1::uuid AND id <> $2::uuid AND status = 'active'`,
      [tx.user_id, tx.subscription_id],
    );
    await client.query(
      `UPDATE public.user_subscriptions us
          SET status = 'active', started_at = now(),
              expires_at = CASE WHEN sp.duration_days > 0 THEN now() + make_interval(days => sp.duration_days) ELSE NULL END,
              updated_at = now()
         FROM public.subscription_plans sp
        WHERE us.id = $1::uuid AND sp.slug = us.plan_slug`,
      [tx.subscription_id],
    );
  }
  if (tx.tier && tx.tier !== 'free') {
    await client.query(`UPDATE public.users SET is_premium = true, updated_at = now() WHERE id = $1::uuid`, [tx.user_id]);
  }
  return true;
}

/**
 * Tries to pair one SMS with one pending payment (exact TrxID, same wallet, amount covers the plan).
 * Only auto-verifies when the balance chain isn't broken. Returns the verified transaction id.
 */
export async function matchSmsToPayment(client: PoolClient, smsId: string): Promise<string | null> {
  const smsRes = await client.query(
    `SELECT id, wallet, trx_id, amount_bdt, balance_chain_ok, matched_transaction_id
       FROM public.payment_sms_inbox WHERE id = $1::uuid FOR UPDATE`,
    [smsId],
  );
  const sms = smsRes.rows[0];
  if (!sms || sms.matched_transaction_id || sms.balance_chain_ok === false) return null;

  const txRes = await client.query(
    `SELECT id FROM public.payment_transactions
      WHERE status = 'pending' AND payment_method = $1
        AND upper(provider_trx_id) = upper($2) AND amount_bdt <= $3
      ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
    [sms.wallet, sms.trx_id, sms.amount_bdt],
  );
  const txId: string | undefined = txRes.rows[0]?.id;
  if (!txId) return null;

  const ok = await activatePendingPayment(client, txId, 'sms-auto-match', `Auto-verified from ${sms.wallet} SMS ${sms.trx_id}`);
  if (!ok) return null;
  await client.query(
    `UPDATE public.payment_sms_inbox SET matched_transaction_id = $2::uuid, status = 'matched', matched_at = now()
      WHERE id = $1::uuid`,
    [smsId, txId],
  );
  await client.query(
    `INSERT INTO public.staff_audit_logs (actor_email, actor_role, action, entity_type, entity_id, metadata)
     VALUES ('sms-auto-match', 'system', 'billing.transaction.verified', 'payment_transaction', $1, $2::jsonb)`,
    [txId, JSON.stringify({ smsId, trxId: sms.trx_id, wallet: sms.wallet, amountBdt: Number(sms.amount_bdt) })],
  );
  return txId;
}
