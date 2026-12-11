import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { Pool } from 'pg';
import { z } from 'zod';
import { RedisService } from '../redis/redis.service';
import { requireStaffRole, StaffJwtPayload } from '../middleware/rbac.middleware';
import { sendInternalError } from '../services/http_errors';
import { matchExistingSmsForTrx } from './sms.routes';
import { SupabaseAuthVerificationError, verifySupabaseAccessToken } from '../services/supabase_auth.service';

const CheckoutSchema = z.object({
  planSlug: z.string().min(1).max(50),
  paymentMethod: z.enum(['bKash', 'Nagad', 'Card']),
  payerAccount: z.string().min(4).max(40),
  providerTrxId: z.string().max(80).optional(),
});

const WebhookSchema = z.object({
  providerTrxId: z.string().min(4).max(80),
  invoiceNumber: z.string().min(4).max(40),
  amountBdt: z.number().int().nonnegative(),
  status: z.enum(['verified', 'failed', 'refunded']),
  payerAccount: z.string().optional(),
});

const UpsertPlanSchema = z.object({
  slug: z.string().min(2).max(50),
  tier: z.enum(['free', 'pro', 'elite']),
  name: z.string().min(2).max(120),
  tagline: z.string().max(240).default(''),
  priceBdt: z.number().int().nonnegative(),
  originalPriceBdt: z.number().int().nonnegative().nullable().optional(),
  billingPeriod: z.enum(['forever', 'monthly', 'season']),
  durationDays: z.number().int().nonnegative().default(30),
  badgeText: z.string().max(60).nullable().optional(),
  features: z.array(z.string()).default([]),
  entitlements: z.record(z.unknown()).default({}),
  sortOrder: z.number().int().default(100),
  isActive: z.boolean().default(true),
});

const VerifyTransactionSchema = z.object({
  note: z.string().trim().max(300).optional(),
});

const RejectTransactionSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

const BillingSettingsSchema = z.object({
  checkoutMode: z.enum(['manual_trxid', 'sandbox', 'live_gateway']).optional(),
  bkashNumber: z.string().trim().max(30).optional(),
  bkashAccountType: z.string().trim().max(80).optional(),
  nagadNumber: z.string().trim().max(30).optional(),
  nagadAccountType: z.string().trim().max(80).optional(),
  instructions: z.string().trim().max(2000).optional(),
});

const DEFAULT_MANUAL_ACCOUNTS = {
  bkashNumber: '',
  bkashAccountType: 'Send Money (Personal)',
  nagadNumber: '',
  nagadAccountType: 'Send Money (Personal)',
  instructions:
    '1. Open your bKash or Nagad app and choose Send Money.\n2. Send the exact plan fee to our official number shown below.\n3. Copy the Transaction ID (TrxID) from the confirmation SMS/screen.\n4. Enter your sender mobile number and TrxID below, then submit for verification.',
};

async function requireCandidateUserId(req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!bearer) {
    await reply.status(401).send({ error: 'Authentication required. Please sign in.' });
    return null;
  }
  try {
    const verified = await verifySupabaseAccessToken(bearer);
    return verified.id;
  } catch (err) {
    const statusCode = err instanceof SupabaseAuthVerificationError ? err.statusCode : 503;
    await reply.status(statusCode).send({
      error: err instanceof Error ? err.message : 'Unable to verify candidate session.',
    });
    return null;
  }
}

export const billingRoutes: FastifyPluginAsync<{ db: Pool; redis: RedisService }> = async (
  app: FastifyInstance,
  opts: { db: Pool; redis: RedisService }
) => {
  const { db, redis } = opts;
  const PLANS_CACHE_KEY = 'billing:plans:v1';
  const BOOTSTRAP_CACHE_KEY = 'app:bootstrap:v1';

  // 1. Public: Get all active subscription plans & manual payment instructions (Redis cached)
  app.get('/api/v1/billing/plans', async (_req: FastifyRequest, reply: FastifyReply) => {
    try {
      const cached = await redis.get(PLANS_CACHE_KEY);
      if (cached) {
        const parsedCache = JSON.parse(cached);
        if (Array.isArray(parsedCache)) {
          return reply.send({
            success: true,
            source: 'cache',
            plans: parsedCache,
            checkoutMode: 'manual_trxid',
            manualPaymentAccounts: DEFAULT_MANUAL_ACCOUNTS,
          });
        }
        return reply.send({ success: true, source: 'cache', ...parsedCache });
      }

      const [res, cfgRes] = await Promise.all([
        db.query(`
          SELECT
            slug,
            tier,
            name,
            tagline,
            price_bdt AS "priceBdt",
            original_price_bdt AS "originalPriceBdt",
            billing_period AS "billingPeriod",
            duration_days AS "durationDays",
            badge_text AS "badgeText",
            features,
            entitlements,
            sort_order AS "sortOrder"
          FROM public.subscription_plans
          WHERE is_active = true
          ORDER BY sort_order ASC, price_bdt ASC;
        `),
        db.query(`
          SELECT config_key, config_value
          FROM public.app_remote_config
          WHERE config_key IN ('platform_settings', 'manual_payment_accounts');
        `),
      ]);

      const cfgMap: Record<string, any> = {};
      for (const row of cfgRes.rows) {
        cfgMap[row.config_key] = row.config_value;
      }
      const rawCheckoutMode = String(cfgMap.platform_settings?.checkoutMode || 'sandbox');
      const allowProdSandbox = process.env.ALLOW_SANDBOX_BILLING === 'true';
      const checkoutMode =
        process.env.NODE_ENV === 'production' && rawCheckoutMode === 'sandbox' && !allowProdSandbox
          ? 'manual_trxid'
          : rawCheckoutMode;
      const manualPaymentAccounts = {
        ...DEFAULT_MANUAL_ACCOUNTS,
        ...(cfgMap.manual_payment_accounts && typeof cfgMap.manual_payment_accounts === 'object'
          ? cfgMap.manual_payment_accounts
          : {}),
      };

      const payload = {
        plans: res.rows,
        checkoutMode,
        manualPaymentAccounts,
      };
      await redis.set(PLANS_CACHE_KEY, JSON.stringify(payload), 300);
      return reply.send({ success: true, source: 'database', ...payload });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // 2. Authenticated: Fetch candidate's active subscription, entitlements & transaction receipts
  app.get('/api/v1/billing/my-subscription', async (req: FastifyRequest, reply: FastifyReply) => {
    const userId = await requireCandidateUserId(req, reply);
    if (!userId) return;

    try {
      const [subRes, trxRes, freePlanRes] = await Promise.all([
        db.query(`
          SELECT
            us.id,
            us.plan_slug AS "planSlug",
            us.status,
            us.payment_method AS "paymentMethod",
            us.amount_paid_bdt AS "amountPaidBdt",
            us.started_at AS "startedAt",
            us.expires_at AS "expiresAt",
            us.cancelled_at AS "cancelledAt",
            us.auto_renew AS "autoRenew",
            sp.tier,
            sp.name AS "planName",
            sp.tagline,
            sp.price_bdt AS "priceBdt",
            sp.billing_period AS "billingPeriod",
            sp.features,
            sp.entitlements
          FROM public.user_subscriptions us
          JOIN public.subscription_plans sp ON sp.slug = us.plan_slug
          WHERE us.user_id = $1::uuid
            AND (us.expires_at IS NULL OR us.expires_at > now())
            AND us.status IN ('active', 'cancelled', 'pending')
          ORDER BY us.created_at DESC
          LIMIT 1;
        `, [userId]),
        db.query(`
          SELECT
            pt.id,
            pt.invoice_number AS "invoiceNumber",
            pt.plan_slug AS "planSlug",
            sp.name AS "planName",
            pt.amount_bdt AS "amountBdt",
            pt.payment_method AS "paymentMethod",
            pt.payer_account AS "payerAccount",
            pt.provider_trx_id AS "providerTrxId",
            pt.status,
            pt.created_at AS "createdAt"
          FROM public.payment_transactions pt
          LEFT JOIN public.subscription_plans sp ON sp.slug = pt.plan_slug
          WHERE pt.user_id = $1::uuid
          ORDER BY pt.created_at DESC
          LIMIT 25;
        `, [userId]),
        db.query(`
          SELECT slug AS "planSlug", tier, name AS "planName", tagline, price_bdt AS "priceBdt",
                 billing_period AS "billingPeriod", features, entitlements
          FROM public.subscription_plans
          WHERE slug = 'free'
          LIMIT 1;
        `),
      ]);

      const activeSub = subRes.rows[0] || {
        id: null,
        planSlug: 'free',
        tier: 'free',
        planName: freePlanRes.rows[0]?.planName || 'Free Starter Plan',
        tagline: freePlanRes.rows[0]?.tagline || 'Essential daily practice and community leaderboards',
        status: 'active',
        paymentMethod: 'Free',
        amountPaidBdt: 0,
        priceBdt: 0,
        billingPeriod: 'forever',
        startedAt: new Date().toISOString(),
        expiresAt: null,
        autoRenew: false,
        features: freePlanRes.rows[0]?.features || [],
        entitlements: freePlanRes.rows[0]?.entitlements || {},
      };

      return reply.send({
        success: true,
        subscription: activeSub,
        transactions: trxRes.rows,
      });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // 3. Authenticated: Initiate Subscription Checkout (bKash / Nagad / Card)
  app.post(
    '/api/v1/billing/checkout',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = await requireCandidateUserId(req, reply);
      if (!userId) return;

      const parsed = CheckoutSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid checkout parameters', details: parsed.error.flatten() });
      }
      const { planSlug, paymentMethod, payerAccount, providerTrxId } = parsed.data;

      const client = await db.connect();
      try {
        await client.query('BEGIN');

        const planRes = await client.query(`
          SELECT slug, tier, name, price_bdt, billing_period, duration_days, features, entitlements
          FROM public.subscription_plans
          WHERE slug = $1 AND is_active = true
          LIMIT 1;
        `, [planSlug]);

        if (planRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Selected subscription plan does not exist or is inactive.' });
        }
        const plan = planRes.rows[0];

        // Check remote config checkoutMode ('sandbox' | 'manual_trxid' | 'live_gateway')
        // In production, never auto-verify paid plans via sandbox unless ALLOW_SANDBOX_BILLING=true.
        const cfgRes = await client.query(`
          SELECT config_value FROM public.app_remote_config WHERE config_key = 'platform_settings' LIMIT 1;
        `);
        const rawCheckoutMode = String(cfgRes.rows[0]?.config_value?.checkoutMode || 'sandbox');
        const allowProdSandbox = process.env.ALLOW_SANDBOX_BILLING === 'true';
        const checkoutMode =
          process.env.NODE_ENV === 'production' &&
          rawCheckoutMode === 'sandbox' &&
          !allowProdSandbox &&
          Number(plan.price_bdt) > 0
            ? 'manual_trxid'
            : rawCheckoutMode;
        const isImmediateVerify = checkoutMode === 'sandbox' || Number(plan.price_bdt) === 0;
        const trimmedTrxId = (providerTrxId || '').trim();
        if (checkoutMode === 'manual_trxid' && Number(plan.price_bdt) > 0) {
          if (trimmedTrxId.length < 4) {
            await client.query('ROLLBACK');
            return reply.status(400).send({
              error: 'Please enter the Transaction ID (TrxID) from your bKash or Nagad payment.',
            });
          }
          const dupTrx = await client.query(
            `SELECT id FROM public.payment_transactions
             WHERE lower(provider_trx_id) = lower($1)
               AND status IN ('pending', 'verified')
             LIMIT 1;`,
            [trimmedTrxId],
          );
          if (dupTrx.rows.length > 0) {
            await client.query('ROLLBACK');
            return reply.status(409).send({
              error: 'This Transaction ID has already been submitted. Check your billing history or contact support.',
            });
          }
        }

        await client.query(
          `INSERT INTO public.users (id, full_name, email, is_onboarded, created_at, updated_at)
           SELECT au.id,
                  COALESCE(NULLIF(au.raw_user_meta_data->>'full_name', ''), NULLIF(au.raw_user_meta_data->>'name', ''), split_part(COALESCE(au.email, 'Student'), '@', 1)),
                  au.email,
                  false,
                  COALESCE(au.created_at, now()),
                  now()
           FROM auth.users au
           WHERE au.id = $1::uuid
           ON CONFLICT (id) DO NOTHING;`,
          [userId],
        );

        const subStatus = isImmediateVerify ? 'active' : 'pending';
        const trxStatus = isImmediateVerify ? 'verified' : 'pending';

        // Expire previous active subscriptions if immediately verified
        if (isImmediateVerify) {
          await client.query(`
            UPDATE public.user_subscriptions
            SET status = 'expired', auto_renew = false, updated_at = now()
            WHERE user_id = $1::uuid AND status = 'active';
          `, [userId]);
        }

        const durationDays = Number(plan.duration_days) || 30;
        const expiresAt = durationDays > 0
          ? new Date(Date.now() + durationDays * 86400 * 1000).toISOString()
          : null;

        const subInsert = await client.query(`
          INSERT INTO public.user_subscriptions (
            user_id, plan_slug, status, payment_method, amount_paid_bdt, started_at, expires_at, auto_renew
          ) VALUES ($1::uuid, $2, $3, $4, $5, now(), $6, true)
          RETURNING id, plan_slug AS "planSlug", status, payment_method AS "paymentMethod",
                    amount_paid_bdt AS "amountPaidBdt", started_at AS "startedAt",
                    expires_at AS "expiresAt", auto_renew AS "autoRenew";
        `, [userId, plan.slug, subStatus, paymentMethod, plan.price_bdt, expiresAt]);

        const invoiceNumber = `INV-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const trxId = trimmedTrxId || `${paymentMethod.toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

        const trxInsert = await client.query(`
          INSERT INTO public.payment_transactions (
            invoice_number, user_id, subscription_id, plan_slug, amount_bdt,
            payment_method, payer_account, provider_trx_id, status
          ) VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9)
          RETURNING id, invoice_number AS "invoiceNumber", plan_slug AS "planSlug",
                    amount_bdt AS "amountBdt", payment_method AS "paymentMethod",
                    payer_account AS "payerAccount", provider_trx_id AS "providerTrxId",
                    status, created_at AS "createdAt";
        `, [
          invoiceNumber,
          userId,
          subInsert.rows[0].id,
          plan.slug,
          plan.price_bdt,
          paymentMethod,
          payerAccount,
          trxId,
          trxStatus,
        ]);

        await client.query('COMMIT');

        // The learner's SMS may already be in the inbox (forwarder is faster than people).
        let autoVerified = false;
        if (trxStatus === 'pending' && trimmedTrxId) {
          try {
            autoVerified = Boolean(await matchExistingSmsForTrx(db, paymentMethod, trimmedTrxId));
          } catch (err) {
            req.log.warn({ err }, 'SMS auto-match at checkout failed; left for review');
          }
          if (autoVerified) {
            subInsert.rows[0].status = 'active';
            trxInsert.rows[0].status = 'verified';
          }
        }

        return reply.status(201).send({
          success: true,
          autoVerified,
          checkoutMode,
          subscription: {
            ...subInsert.rows[0],
            tier: plan.tier,
            planName: plan.name,
            priceBdt: plan.price_bdt,
            billingPeriod: plan.billing_period,
            features: plan.features,
            entitlements: plan.entitlements,
          },
          transaction: {
            ...trxInsert.rows[0],
            planName: plan.name,
          },
        });
      } catch (err) {
        await client.query('ROLLBACK');
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    }
  );

  // 4. Signature-Verified Webhook for bKash / Nagad Payment Confirmation (P2-1)
  app.post<{ Params: { provider: string } }>(
    '/api/v1/billing/webhooks/:provider',
    async (req, reply) => {
      const provider = (req.params.provider || '').toLowerCase();
      if (!['bkash', 'nagad'].includes(provider)) {
        return reply.status(400).send({ error: 'Unsupported payment webhook provider.' });
      }

      const webhookSecret = process.env.BILLING_WEBHOOK_SECRET;
      const signature = req.headers['x-prep404-signature'] as string | undefined;
      if (!webhookSecret || !signature) {
        return reply.status(401).send({ error: 'Missing webhook signature or server secret configuration.' });
      }

      const rawPayload = JSON.stringify(req.body || {});
      const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');
      const sigBuffer = Buffer.from(signature, 'utf8');
      const expectedBuffer = Buffer.from(expectedSig, 'utf8');
      if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
        return reply.status(401).send({ error: 'Invalid webhook signature.' });
      }

      const parsed = WebhookSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid webhook payload.' });
      }
      const { invoiceNumber, providerTrxId, status } = parsed.data;

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const trxRes = await client.query(`
          UPDATE public.payment_transactions
          SET status = $1, provider_trx_id = $2, updated_at = now()
          WHERE invoice_number = $3
          RETURNING id, user_id, subscription_id;
        `, [status, providerTrxId, invoiceNumber]);

        if (trxRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Invoice not found.' });
        }

        const { user_id: userId, subscription_id: subId } = trxRes.rows[0];
        if (subId && status === 'verified') {
          await client.query(`
            UPDATE public.user_subscriptions
            SET status = 'expired', auto_renew = false, updated_at = now()
            WHERE user_id = $1::uuid AND id <> $2::uuid AND status = 'active';
          `, [userId, subId]);
          await client.query(`
            UPDATE public.user_subscriptions
            SET status = 'active', updated_at = now()
            WHERE id = $1::uuid;
          `, [subId]);
        } else if (subId && (status === 'failed' || status === 'refunded')) {
          await client.query(`
            UPDATE public.user_subscriptions
            SET status = 'cancelled', auto_renew = false, updated_at = now()
            WHERE id = $1::uuid;
          `, [subId]);
        }

        await client.query('COMMIT');
        return reply.send({ success: true, invoiceNumber, status });
      } catch (err) {
        await client.query('ROLLBACK');
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    }
  );

  // 5. Authenticated: Cancel Active Subscription
  app.post('/api/v1/billing/cancel', async (req: FastifyRequest, reply: FastifyReply) => {
    const userId = await requireCandidateUserId(req, reply);
    if (!userId) return;

    try {
      await db.query(`
        UPDATE public.user_subscriptions
        SET status = 'cancelled', auto_renew = false, cancelled_at = now(), updated_at = now()
        WHERE user_id = $1::uuid AND status IN ('active', 'pending');
      `, [userId]);

      return reply.send({
        success: true,
        message: 'Your subscription has been cancelled and reverted to the Free Starter Plan.',
      });
    } catch (err) {
      return sendInternalError(reply, err);
    }
  });

  // 6. Staff Management: Upsert Subscription Plan & View Transactions
  app.post(
    '/api/v1/management/billing/plans',
    { preHandler: requireStaffRole(['super_admin']) },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = UpsertPlanSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid subscription plan payload', details: parsed.error.flatten() });
      }
      const p = parsed.data;
      try {
        const res = await db.query(`
          INSERT INTO public.subscription_plans (
            slug, tier, name, tagline, price_bdt, original_price_bdt, billing_period,
            duration_days, badge_text, features, entitlements, sort_order, is_active, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, now())
          ON CONFLICT (slug) DO UPDATE SET
            tier = EXCLUDED.tier,
            name = EXCLUDED.name,
            tagline = EXCLUDED.tagline,
            price_bdt = EXCLUDED.price_bdt,
            original_price_bdt = EXCLUDED.original_price_bdt,
            billing_period = EXCLUDED.billing_period,
            duration_days = EXCLUDED.duration_days,
            badge_text = EXCLUDED.badge_text,
            features = EXCLUDED.features,
            entitlements = EXCLUDED.entitlements,
            sort_order = EXCLUDED.sort_order,
            is_active = EXCLUDED.is_active,
            updated_at = now()
          RETURNING *;
        `, [
          p.slug, p.tier, p.name, p.tagline, p.priceBdt, p.originalPriceBdt ?? null,
          p.billingPeriod, p.durationDays, p.badgeText ?? null,
          JSON.stringify(p.features), JSON.stringify(p.entitlements), p.sortOrder, p.isActive,
        ]);

        await redis.del(PLANS_CACHE_KEY);
        await redis.del(BOOTSTRAP_CACHE_KEY);
        return reply.send({ success: true, plan: res.rows[0] });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    }
  );

  app.get(
    '/api/v1/management/billing/transactions',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const q = (req.query || {}) as { status?: string; search?: string; limit?: string };
      const statusFilter = (q.status || '').trim().toLowerCase();
      const searchFilter = (q.search || '').trim();
      const limit = Math.min(200, Math.max(10, parseInt(q.limit || '100', 10) || 100));

      const conditions: string[] = [];
      const params: unknown[] = [];

      if (['pending', 'verified', 'failed', 'refunded'].includes(statusFilter)) {
        params.push(statusFilter);
        conditions.push(`pt.status = $${params.length}`);
      }
      if (searchFilter.length > 0) {
        params.push(`%${searchFilter}%`);
        const idx = params.length;
        conditions.push(
          `(pt.invoice_number ILIKE $${idx} OR pt.provider_trx_id ILIKE $${idx} OR pt.payer_account ILIKE $${idx} OR COALESCE(u.email, '') ILIKE $${idx} OR COALESCE(u.full_name, '') ILIKE $${idx})`,
        );
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);
      const limitIdx = params.length;

      try {
        const [res, summaryRes] = await Promise.all([
          db.query(
            `SELECT
              pt.id,
              pt.invoice_number AS "invoiceNumber",
              pt.user_id AS "userId",
              u.full_name AS "userName",
              u.email AS "userEmail",
              u.phone AS "userPhone",
              pt.plan_slug AS "planSlug",
              sp.name AS "planName",
              pt.amount_bdt AS "amountBdt",
              pt.payment_method AS "paymentMethod",
              pt.payer_account AS "payerAccount",
              pt.provider_trx_id AS "providerTrxId",
              pt.status,
              pt.reviewed_by_email AS "reviewedByEmail",
              pt.reviewed_at AS "reviewedAt",
              pt.review_note AS "reviewNote",
              pt.created_at AS "createdAt",
              CASE
                WHEN sms.id IS NULL THEN 'none'
                WHEN sms.matched_transaction_id = pt.id THEN 'matched'
                WHEN sms.matched_transaction_id IS NOT NULL THEN 'duplicate'
                WHEN sms.amount_bdt < pt.amount_bdt THEN 'amount_short'
                WHEN sms.balance_chain_ok = false THEN 'suspicious'
                ELSE 'found'
              END AS "smsMatch",
              sms.id AS "smsId"
            FROM public.payment_transactions pt
            LEFT JOIN public.users u ON u.id = pt.user_id
            LEFT JOIN public.subscription_plans sp ON sp.slug = pt.plan_slug
            LEFT JOIN LATERAL (
              SELECT s.id, s.amount_bdt, s.matched_transaction_id, s.balance_chain_ok
                FROM public.payment_sms_inbox s
               WHERE s.matched_transaction_id = pt.id
                  OR (s.wallet = pt.payment_method AND upper(s.trx_id) = upper(pt.provider_trx_id))
               ORDER BY (s.matched_transaction_id = pt.id) DESC NULLS LAST
               LIMIT 1
            ) sms ON true
            ${whereSql}
            ORDER BY CASE WHEN pt.status = 'pending' THEN 0 ELSE 1 END, pt.created_at DESC
            LIMIT $${limitIdx};`,
            params,
          ),
          db.query(`
            SELECT
              COUNT(*) FILTER (WHERE status = 'pending')::int AS "pendingCount",
              COUNT(*) FILTER (WHERE status = 'verified')::int AS "verifiedCount",
              COUNT(*) FILTER (WHERE status IN ('failed', 'refunded'))::int AS "rejectedCount",
              COALESCE(SUM(amount_bdt) FILTER (WHERE status = 'verified'), 0)::int AS "verifiedRevenueBdt"
            FROM public.payment_transactions;
          `),
        ]);
        return reply.send({
          success: true,
          transactions: res.rows,
          summary: summaryRes.rows[0] || {
            pendingCount: 0,
            verifiedCount: 0,
            rejectedCount: 0,
            verifiedRevenueBdt: 0,
          },
        });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    }
  );

  // 7. Staff Management: Manually Verify Pending Transaction & Activate Subscription
  app.post<{ Params: { id: string } }>(
    '/api/v1/management/billing/transactions/:id/verify',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (req, reply) => {
      const parsed = VerifyTransactionSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid verification note.' });
      }
      const staff = (req as any).staffUser as StaffJwtPayload;
      const txId = req.params.id;
      const note = parsed.data.note || null;

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const txRes = await client.query(
          `SELECT pt.id, pt.invoice_number, pt.user_id, pt.subscription_id, pt.plan_slug,
                  pt.amount_bdt, pt.provider_trx_id, pt.status,
                  sp.tier, COALESCE(sp.duration_days, 30) AS duration_days
           FROM public.payment_transactions pt
           LEFT JOIN public.subscription_plans sp ON sp.slug = pt.plan_slug
           WHERE pt.id = $1::uuid
           FOR UPDATE OF pt;`,
          [txId],
        );

        if (txRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Transaction not found.' });
        }
        const tx = txRes.rows[0];
        if (tx.status === 'verified') {
          await client.query('ROLLBACK');
          return reply.send({ success: true, alreadyVerified: true, invoiceNumber: tx.invoice_number });
        }
        if (tx.status !== 'pending') {
          await client.query('ROLLBACK');
          return reply.status(400).send({ error: `Cannot verify a transaction with status "${tx.status}".` });
        }

        await client.query(
          `UPDATE public.payment_transactions
           SET status = 'verified',
               reviewed_by_email = $2,
               reviewed_at = now(),
               review_note = COALESCE($3, review_note),
               updated_at = now()
           WHERE id = $1::uuid;`,
          [txId, staff.email, note],
        );

        const durationDays = Number(tx.duration_days) || 30;
        const expiresAt = durationDays > 0
          ? new Date(Date.now() + durationDays * 86400 * 1000).toISOString()
          : null;

        if (tx.subscription_id) {
          await client.query(
            `UPDATE public.user_subscriptions
             SET status = 'expired', auto_renew = false, updated_at = now()
             WHERE user_id = $1::uuid AND id <> $2::uuid AND status = 'active';`,
            [tx.user_id, tx.subscription_id],
          );
          await client.query(
            `UPDATE public.user_subscriptions
             SET status = 'active', started_at = now(), expires_at = $2, updated_at = now()
             WHERE id = $1::uuid;`,
            [tx.subscription_id, expiresAt],
          );
        }

        if (tx.tier && tx.tier !== 'free') {
          await client.query(
            `UPDATE public.users SET is_premium = true, updated_at = now() WHERE id = $1::uuid;`,
            [tx.user_id],
          );
        }

        await client.query(
          `INSERT INTO public.staff_audit_logs
             (actor_email, actor_role, action, entity_type, entity_id, metadata)
           VALUES ($1, $2, 'billing.transaction.verified', 'payment_transaction', $3, $4::jsonb);`,
          [
            staff.email,
            staff.role,
            txId,
            JSON.stringify({
              invoiceNumber: tx.invoice_number,
              providerTrxId: tx.provider_trx_id,
              amountBdt: tx.amount_bdt,
              planSlug: tx.plan_slug,
              note,
            }),
          ],
        );

        await client.query('COMMIT');
        return reply.send({
          success: true,
          invoiceNumber: tx.invoice_number,
          status: 'verified',
          reviewedByEmail: staff.email,
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  // 8. Staff Management: Reject Pending Transaction
  app.post<{ Params: { id: string } }>(
    '/api/v1/management/billing/transactions/:id/reject',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (req, reply) => {
      const parsed = RejectTransactionSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid rejection reason.' });
      }
      const staff = (req as any).staffUser as StaffJwtPayload;
      const txId = req.params.id;
      const reason = parsed.data.reason || 'Payment could not be matched with bKash/Nagad statement.';

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const txRes = await client.query(
          `SELECT id, invoice_number, user_id, subscription_id, provider_trx_id, status
           FROM public.payment_transactions
           WHERE id = $1::uuid
           FOR UPDATE;`,
          [txId],
        );
        if (txRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Transaction not found.' });
        }
        const tx = txRes.rows[0];
        if (tx.status !== 'pending') {
          await client.query('ROLLBACK');
          return reply.status(400).send({ error: `Cannot reject a transaction with status "${tx.status}".` });
        }

        await client.query(
          `UPDATE public.payment_transactions
           SET status = 'failed',
               reviewed_by_email = $2,
               reviewed_at = now(),
               review_note = $3,
               updated_at = now()
           WHERE id = $1::uuid;`,
          [txId, staff.email, reason],
        );

        if (tx.subscription_id) {
          await client.query(
            `UPDATE public.user_subscriptions
             SET status = 'cancelled', auto_renew = false, cancelled_at = now(), updated_at = now()
             WHERE id = $1::uuid AND status = 'pending';`,
            [tx.subscription_id],
          );
        }

        await client.query(
          `INSERT INTO public.staff_audit_logs
             (actor_email, actor_role, action, entity_type, entity_id, metadata)
           VALUES ($1, $2, 'billing.transaction.rejected', 'payment_transaction', $3, $4::jsonb);`,
          [
            staff.email,
            staff.role,
            txId,
            JSON.stringify({
              invoiceNumber: tx.invoice_number,
              providerTrxId: tx.provider_trx_id,
              reason,
            }),
          ],
        );

        await client.query('COMMIT');
        return reply.send({
          success: true,
          invoiceNumber: tx.invoice_number,
          status: 'failed',
          reviewedByEmail: staff.email,
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  // 9. Staff Management: Read & Update Manual Payment Accounts + Checkout Mode
  app.get(
    '/api/v1/management/billing/settings',
    { preHandler: requireStaffRole(['super_admin', 'support']) },
    async (_req: FastifyRequest, reply: FastifyReply) => {
      try {
        const res = await db.query(
          `SELECT config_key, config_value
           FROM public.app_remote_config
           WHERE config_key IN ('platform_settings', 'manual_payment_accounts');`,
        );
        const map: Record<string, any> = {};
        for (const r of res.rows) map[r.config_key] = r.config_value;
        const accounts = { ...DEFAULT_MANUAL_ACCOUNTS, ...(map.manual_payment_accounts || {}) };
        return reply.send({
          success: true,
          settings: {
            checkoutMode: String(map.platform_settings?.checkoutMode || 'manual_trxid'),
            ...accounts,
          },
        });
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  app.put(
    '/api/v1/management/billing/settings',
    { preHandler: requireStaffRole(['super_admin']) },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = BillingSettingsSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid billing settings payload', details: parsed.error.flatten() });
      }
      const staff = (req as any).staffUser as StaffJwtPayload;
      const data = parsed.data;

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const curRes = await client.query(
          `SELECT config_key, config_value
           FROM public.app_remote_config
           WHERE config_key IN ('platform_settings', 'manual_payment_accounts');`,
        );
        const map: Record<string, any> = {};
        for (const r of curRes.rows) map[r.config_key] = r.config_value;

        if (data.checkoutMode) {
          const nextPlatform = {
            minSupportedVersion: '1.0.0',
            latestVersion: '1.0.0',
            maintenanceMode: false,
            maintenanceMessage: '',
            ...(map.platform_settings || {}),
            checkoutMode: data.checkoutMode,
          };
          await client.query(
            `INSERT INTO public.app_remote_config (config_key, config_value, updated_by_email, updated_at)
             VALUES ('platform_settings', $1::jsonb, $2, now())
             ON CONFLICT (config_key) DO UPDATE SET
               config_value = EXCLUDED.config_value,
               updated_by_email = EXCLUDED.updated_by_email,
               updated_at = now();`,
            [JSON.stringify(nextPlatform), staff.email],
          );
        }

        const nextAccounts = {
          ...DEFAULT_MANUAL_ACCOUNTS,
          ...(map.manual_payment_accounts || {}),
          ...(data.bkashNumber !== undefined ? { bkashNumber: data.bkashNumber } : {}),
          ...(data.bkashAccountType !== undefined ? { bkashAccountType: data.bkashAccountType } : {}),
          ...(data.nagadNumber !== undefined ? { nagadNumber: data.nagadNumber } : {}),
          ...(data.nagadAccountType !== undefined ? { nagadAccountType: data.nagadAccountType } : {}),
          ...(data.instructions !== undefined ? { instructions: data.instructions } : {}),
        };

        await client.query(
          `INSERT INTO public.app_remote_config (config_key, config_value, description, updated_by_email, updated_at)
           VALUES ('manual_payment_accounts', $1::jsonb, 'Official bKash/Nagad receiving accounts and manual payment instructions for web checkout', $2, now())
           ON CONFLICT (config_key) DO UPDATE SET
             config_value = EXCLUDED.config_value,
             updated_by_email = EXCLUDED.updated_by_email,
             updated_at = now();`,
          [JSON.stringify(nextAccounts), staff.email],
        );

        await client.query(
          `INSERT INTO public.staff_audit_logs
             (actor_email, actor_role, action, entity_type, entity_id, metadata)
           VALUES ($1, $2, 'billing.settings.updated', 'app_remote_config', 'manual_payment_accounts', $3::jsonb);`,
          [staff.email, staff.role, JSON.stringify({ checkoutMode: data.checkoutMode || map.platform_settings?.checkoutMode })],
        );

        await client.query('COMMIT');
        await redis.del(PLANS_CACHE_KEY);
        await redis.del(BOOTSTRAP_CACHE_KEY);

        return reply.send({
          success: true,
          settings: {
            checkoutMode: data.checkoutMode || String(map.platform_settings?.checkoutMode || 'manual_trxid'),
            ...nextAccounts,
          },
        });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );
};
