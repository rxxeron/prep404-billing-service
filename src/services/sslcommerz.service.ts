/**
 * SSLCommerz hosted-checkout client (bKash, Nagad, Rocket, cards via one gateway).
 *
 * Flow: initSession() -> redirect learner to GatewayPageURL -> SSLCommerz calls
 * our IPN and redirects the browser to success/fail/cancel -> we ALWAYS confirm
 * with validateTransaction() (server-to-server) before activating anything.
 */

export interface SslcommerzConfig {
  storeId: string;
  storePassword: string;
  sandbox: boolean;
}

export interface InitSessionInput {
  tranId: string;
  amountBdt: number;
  productName: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
  ipnUrl: string;
}

export interface ValidationResult {
  status?: string;
  tran_id?: string;
  val_id?: string;
  amount?: string;
  currency?: string;
  currency_type?: string;
  currency_amount?: string;
  bank_tran_id?: string;
  card_type?: string;
  risk_level?: string;
  risk_title?: string;
  [key: string]: unknown;
}

export type ValidationVerdict =
  | { ok: true; bankTranId: string; risky: boolean }
  | { ok: false; reason: string };

export function loadSslcommerzConfig(env: NodeJS.ProcessEnv = process.env): SslcommerzConfig | null {
  const storeId = (env.SSLCZ_STORE_ID || '').trim();
  const storePassword = (env.SSLCZ_STORE_PASSWORD || '').trim();
  if (!storeId || !storePassword) return null;
  // Default to sandbox unless explicitly live, so a missing flag never charges real money.
  const sandbox = (env.SSLCZ_SANDBOX || 'true').toLowerCase() !== 'false';
  return { storeId, storePassword, sandbox };
}

function host(cfg: SslcommerzConfig): string {
  return cfg.sandbox ? 'https://sandbox.sslcommerz.com' : 'https://securepay.sslcommerz.com';
}

export function buildInitForm(cfg: SslcommerzConfig, input: InitSessionInput): URLSearchParams {
  return new URLSearchParams({
    store_id: cfg.storeId,
    store_passwd: cfg.storePassword,
    total_amount: input.amountBdt.toFixed(2),
    currency: 'BDT',
    tran_id: input.tranId,
    success_url: input.successUrl,
    fail_url: input.failUrl,
    cancel_url: input.cancelUrl,
    ipn_url: input.ipnUrl,
    shipping_method: 'NO',
    product_name: input.productName.slice(0, 100),
    product_category: 'Education',
    product_profile: 'non-physical-goods',
    num_of_item: '1',
    cus_name: input.customerName.slice(0, 50) || 'Prep404 Student',
    cus_email: input.customerEmail || 'student@prep404.com',
    cus_phone: input.customerPhone || '01700000000',
    cus_add1: 'Dhaka',
    cus_city: 'Dhaka',
    cus_country: 'Bangladesh',
    value_a: 'prep404',
  });
}

export async function initSession(
  cfg: SslcommerzConfig,
  input: InitSessionInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ gatewayUrl: string; sessionKey: string }> {
  const res = await fetchImpl(`${host(cfg)}/gwprocess/v4/api.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: buildInitForm(cfg, input).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const gatewayUrl = String(data.GatewayPageURL || '');
  if (!res.ok || data.status !== 'SUCCESS' || !gatewayUrl) {
    throw new Error(`SSLCommerz session failed: ${String(data.failedreason || res.status)}`);
  }
  return { gatewayUrl, sessionKey: String(data.sessionkey || '') };
}

export async function validateTransaction(
  cfg: SslcommerzConfig,
  valId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ValidationResult> {
  const qs = new URLSearchParams({
    val_id: valId,
    store_id: cfg.storeId,
    store_passwd: cfg.storePassword,
    format: 'json',
    v: '1',
  });
  const res = await fetchImpl(
    `${host(cfg)}/validator/api/validationserverAPI.php?${qs.toString()}`,
    { signal: AbortSignal.timeout(15000) },
  );
  if (!res.ok) throw new Error(`SSLCommerz validation HTTP ${res.status}`);
  return (await res.json()) as ValidationResult;
}

/** Decides whether a validation response really pays for our invoice. */
export function judgeValidation(
  v: ValidationResult,
  expected: { tranId: string; amountBdt: number },
): ValidationVerdict {
  const status = String(v.status || '').toUpperCase();
  if (status !== 'VALID' && status !== 'VALIDATED') {
    return { ok: false, reason: `status ${status || 'missing'}` };
  }
  if (v.tran_id !== expected.tranId) return { ok: false, reason: 'tran_id mismatch' };
  const currency = String(v.currency_type || v.currency || '').toUpperCase();
  if (currency !== 'BDT') return { ok: false, reason: `currency ${currency}` };
  const paid = Number(v.currency_amount ?? v.amount);
  if (!Number.isFinite(paid) || Math.abs(paid - expected.amountBdt) > 0.009) {
    return { ok: false, reason: `amount ${paid} != ${expected.amountBdt}` };
  }
  return {
    ok: true,
    bankTranId: String(v.bank_tran_id || v.val_id || ''),
    risky: String(v.risk_level || '0') === '1',
  };
}
