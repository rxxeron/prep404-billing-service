import assert from 'node:assert/strict';
import { buildInitForm, judgeValidation, loadSslcommerzConfig } from '../src/services/sslcommerz.service';

const exp = { tranId: 'INV-2026-ABC', amountBdt: 499 };
const good = { status: 'VALID', tran_id: 'INV-2026-ABC', currency_type: 'BDT', currency_amount: '499.00', bank_tran_id: 'B1' };

assert.deepEqual(judgeValidation(good, exp), { ok: true, bankTranId: 'B1', risky: false });
assert.equal(judgeValidation({ ...good, status: 'VALIDATED' }, exp).ok, true);
assert.equal(judgeValidation({ ...good, status: 'INVALID_TRANSACTION' }, exp).ok, false);
assert.equal(judgeValidation({ ...good, tran_id: 'INV-OTHER' }, exp).ok, false);
assert.equal(judgeValidation({ ...good, currency_amount: '49.00' }, exp).ok, false);
assert.equal(judgeValidation({ ...good, currency_type: 'USD' }, exp).ok, false);
assert.equal((judgeValidation({ ...good, risk_level: '1' }, exp) as { risky: boolean }).risky, true);

assert.equal(loadSslcommerzConfig({}), null);
assert.equal(loadSslcommerzConfig({ SSLCZ_STORE_ID: 'a', SSLCZ_STORE_PASSWORD: 'b' })!.sandbox, true);
assert.equal(loadSslcommerzConfig({ SSLCZ_STORE_ID: 'a', SSLCZ_STORE_PASSWORD: 'b', SSLCZ_SANDBOX: 'false' })!.sandbox, false);

const form = buildInitForm({ storeId: 's', storePassword: 'p', sandbox: true }, {
  tranId: 'T', amountBdt: 499, productName: 'P', customerName: '', customerEmail: '', customerPhone: '',
  successUrl: 'u', failUrl: 'u', cancelUrl: 'u', ipnUrl: 'i',
});
assert.equal(form.get('total_amount'), '499.00');
assert.equal(form.get('currency'), 'BDT');
console.log('✓ PASS: sslcommerz.test.ts');
