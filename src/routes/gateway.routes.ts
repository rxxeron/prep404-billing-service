import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { RedisService } from '../redis/redis.service';
import { sendInternalError } from '../services/http_errors';
import { SupabaseAuthVerificationError, verifySupabaseAccessToken } from '../services/supabase_auth.service';
import {
  initSession,
  judgeValidation,
  loadSslcommerzConfig,
  validateTransaction,
} from '../services/sslcommerz.service';

const InitSchema = z.object({
  planSlug: z.string().min(1).max(50),
  phone: z.string().trim().max(20).optional(),
});

type Outcome = 'verified' | 'failed';

/**
 * Settles a pending gateway invoice exactly once. Row lock + status guard makes
 * IPN and browser-redirect races (or replays) harmless.
 */
export async function settleInvoice(
  client: PoolClient,
  invoiceNumber: string,
  outcome: Outcome,
  providerTrxId: string,
  meta: Record<string, unknown>,
): Promise<'settled' | 'already' | 'missing'> {
  const res = await client.query(
    `SELECT id, user_id, subscription_id, status FROM public.payment_transactions
     WHERE invoice_number = $1 AND payment_method = 'SSLCommerz' FOR UPDATE;`,
    [invoiceNumber],
  );
  if (res.rows.length === 0) return 'missing';
  const trx = res.rows[0];
  if (trx.status !== 'pending') return 'already';

  await client.query(
    `UPDATE public.payment_transactions
     SET status = $1, provider_trx_id = $2, metadata = metadata || $3::jsonb, updated_at = now()
     WHERE id = $4;`,
    [outcome, providerTrxId || null, JSON.stringify(meta), trx.id],
  );

  if (trx.subscription_id && outcome === 'verified') {
    await client.query(
      `UPDATE public.user_subscriptions SET status = 'expired', auto_renew = false, updated_at = now()
       WHERE user_id = $1::uuid AND id <> $2::uuid AND status = 'active';`,
      [trx.user_id, trx.subscription_id],
    );
    // Paid period starts when the money is confirmed, not when checkout opened.
    await client.query(
      `UPDATE public.user_subscriptions us
       SET status = 'active', started_at = now(),
           expires_at = CASE WHEN sp.duration_days > 0 THEN now() + make_interval(days => sp.duration_days) ELSE NULL END,
           updated_at = now()
       FROM public.subscription_plans sp
       WHERE us.id = $1::uuid AND sp.slug = us.plan_slug;`,
      [trx.subscription_id],
    );
  } else if (trx.subscription_id) {
    await client.query(
      `UPDATE public.user_subscriptions SET status = 'cancelled', auto_renew = false, updated_at = now()
       WHERE id = $1::uuid;`,
      [trx.subscription_id],
    );
  }
  return 'settled';
}

export const gatewayRoutes: FastifyPluginAsync<{ db: Pool; redis: RedisService }> = async (
  app: FastifyInstance,
  opts,
) => {
  const { db } = opts;
  const apiBase = (process.env.PUBLIC_API_BASE_URL || 'http://localhost:4040').replace(/\/+$/, '');
  const payBase = (process.env.PAY_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

  // SSLCommerz posts IPN and browser redirects as form data.
  if (!app.hasContentTypeParser('application/x-www-form-urlencoded')) {
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 64 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))),
    );
  }

  async function verifyAndSettle(
    req: FastifyRequest,
    valId: string,
    tranId: string,
  ): Promise<'verified' | 'failed' | 'already' | 'missing'> {
    const cfg = loadSslcommerzConfig();
    if (!cfg) throw new Error('SSLCommerz is not configured');

    const inv = await db.query(
      `SELECT amount_bdt FROM public.payment_transactions
       WHERE invoice_number = $1 AND payment_method = 'SSLCommerz' LIMIT 1;`,
      [tranId],
    );
    if (inv.rows.length === 0) return 'missing';

    // Never trust the posted fields: ask SSLCommerz directly.
    const validation = await validateTransaction(cfg, valId);
    const verdict = judgeValidation(validation, { tranId, amountBdt: Number(inv.rows[0].amount_bdt) });
    if (verdict.ok && verdict.risky) {
      req.log.warn({ tranId }, 'SSLCommerz flagged payment as risky; left pending for staff review');
      return 'already';
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const outcome: Outcome = verdict.ok ? 'verified' : 'failed';
      const r = await settleInvoice(client, tranId, outcome, verdict.ok ? verdict.bankTranId : valId, {
        gateway: 'sslcommerz',
        valId,
        cardType: validation.card_type ?? null,
        ...(verdict.ok ? {} : { failReason: verdict.reason }),
      });
      await client.query('COMMIT');
      return r === 'settled' ? outcome : r;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // 1. Learner starts a hosted checkout; returns the SSLCommerz page to open.
  app.post(
    '/api/v1/billing/gateway/init',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const cfg = loadSslcommerzConfig();
      if (!cfg) return reply.status(503).send({ error: 'Online payment is not available right now.' });

      const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (!bearer) return reply.status(401).send({ error: 'Authentication required. Please sign in.' });
      let user: { id: string; email?: string | null };
      try {
        user = await verifySupabaseAccessToken(bearer);
      } catch (err) {
        const code = err instanceof SupabaseAuthVerificationError ? err.statusCode : 503;
        return reply.status(code).send({ error: 'Unable to verify your session.' });
      }

      const parsed = InitSchema.safeParse(req.body || {});
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid checkout parameters' });

      const client = await db.connect();
      let invoiceNumber = '';
      let amount = 0;
      let planName = '';
      let fullName = '';
      try {
        await client.query('BEGIN');
        const planRes = await client.query(
          `SELECT slug, name, price_bdt FROM public.subscription_plans
           WHERE slug = $1 AND is_active = true LIMIT 1;`,
          [parsed.data.planSlug],
        );
        if (planRes.rows.length === 0 || Number(planRes.rows[0].price_bdt) <= 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Selected plan is not available for online payment.' });
        }
        const plan = planRes.rows[0];
        amount = Number(plan.price_bdt);
        planName = plan.name;

        const userRes = await client.query(
          `INSERT INTO public.users (id, full_name, email, is_onboarded, created_at, updated_at)
           SELECT au.id,
                  COALESCE(NULLIF(au.raw_user_meta_data->>'full_name', ''), split_part(COALESCE(au.email, 'Student'), '@', 1)),
                  au.email, false, COALESCE(au.created_at, now()), now()
           FROM auth.users au WHERE au.id = $1::uuid
           ON CONFLICT (id) DO UPDATE SET updated_at = public.users.updated_at
           RETURNING full_name;`,
          [user.id],
        );
        fullName = userRes.rows[0]?.full_name || 'Prep404 Student';

        // Drop this learner's abandoned gateway attempts so they don't pile up.
        await client.query(
          `UPDATE public.user_subscriptions SET status = 'cancelled', updated_at = now()
           WHERE id IN (SELECT subscription_id FROM public.payment_transactions
                        WHERE user_id = $1::uuid AND payment_method = 'SSLCommerz' AND status = 'pending'
                          AND created_at < now() - interval '30 minutes');`,
          [user.id],
        );
        await client.query(
          `UPDATE public.payment_transactions SET status = 'failed', updated_at = now(),
                  metadata = metadata || '{"failReason":"abandoned"}'::jsonb
           WHERE user_id = $1::uuid AND payment_method = 'SSLCommerz' AND status = 'pending'
             AND created_at < now() - interval '30 minutes';`,
          [user.id],
        );

        const sub = await client.query(
          `INSERT INTO public.user_subscriptions (user_id, plan_slug, status, payment_method, amount_paid_bdt, started_at, expires_at, auto_renew)
           VALUES ($1::uuid, $2, 'pending', 'SSLCommerz', $3, now(), NULL, false) RETURNING id;`,
          [user.id, plan.slug, amount],
        );
        invoiceNumber = `INV-${new Date().getFullYear()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
        await client.query(
          `INSERT INTO public.payment_transactions (invoice_number, user_id, subscription_id, plan_slug, amount_bdt, payment_method, payer_account, status)
           VALUES ($1, $2::uuid, $3::uuid, $4, $5, 'SSLCommerz', $6, 'pending');`,
          [invoiceNumber, user.id, sub.rows[0].id, plan.slug, amount, parsed.data.phone || null],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }

      try {
        const cb = `${apiBase}/api/v1/billing/gateway`;
        const session = await initSession(cfg, {
          tranId: invoiceNumber,
          amountBdt: amount,
          productName: `Prep404 ${planName}`,
          customerName: fullName,
          customerEmail: user.email || '',
          customerPhone: parsed.data.phone || '',
          successUrl: `${cb}/return/success`,
          failUrl: `${cb}/return/fail`,
          cancelUrl: `${cb}/return/cancel`,
          ipnUrl: `${cb}/ipn`,
        });
        return reply.status(201).send({ invoiceNumber, gatewayUrl: session.gatewayUrl });
      } catch (err) {
        req.log.error({ err, invoiceNumber }, 'SSLCommerz init failed');
        await db.query(
          `UPDATE public.payment_transactions SET status = 'failed', updated_at = now() WHERE invoice_number = $1;`,
          [invoiceNumber],
        ).catch(() => undefined);
        return reply.status(502).send({ error: 'Could not reach the payment gateway. Please try again.' });
      }
    },
  );

  // 2. Server-to-server IPN from SSLCommerz: the authoritative signal.
  app.post('/api/v1/billing/gateway/ipn', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as Record<string, string>;
    const tranId = String(body.tran_id || '');
    const valId = String(body.val_id || '');
    if (!tranId) return reply.status(400).send({ error: 'tran_id missing' });
    try {
      if (!valId) {
        // FAILED / CANCELLED IPNs carry no val_id; mark failed without validation.
        const client = await db.connect();
        try {
          await client.query('BEGIN');
          await settleInvoice(client, tranId, 'failed', '', { gateway: 'sslcommerz', ipnStatus: body.status ?? null });
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
        return reply.send({ ok: true });
      }
      const result = await verifyAndSettle(req, valId, tranId);
      return reply.send({ ok: true, result });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // 3. Browser returns from the gateway. Verify too (IPN may be late), then send
  //    the learner to the pay site's result screen.
  app.post<{ Params: { outcome: string } }>(
    '/api/v1/billing/gateway/return/:outcome',
    async (req, reply) => {
      const body = (req.body || {}) as Record<string, string>;
      const tranId = String(body.tran_id || '');
      const valId = String(body.val_id || '');
      let status = req.params.outcome === 'success' ? 'pending' : req.params.outcome === 'cancel' ? 'cancelled' : 'failed';
      if (req.params.outcome === 'success' && valId && tranId) {
        try {
          const r = await verifyAndSettle(req, valId, tranId);
          if (r === 'verified') status = 'success';
          else if (r === 'failed') status = 'failed';
          else if (r === 'already') {
            const s = await db.query(
              `SELECT status FROM public.payment_transactions WHERE invoice_number = $1 LIMIT 1;`,
              [tranId],
            );
            status = s.rows[0]?.status === 'verified' ? 'success' : 'pending';
          }
        } catch (err) {
          req.log.error({ err, tranId }, 'SSLCommerz return verification failed');
        }
      }
      const qs = new URLSearchParams({ payment: status, ...(tranId ? { invoice: tranId } : {}) });
      return reply.redirect(303, `${payBase}/?${qs.toString()}`);
    },
  );
};
