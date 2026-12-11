import assert from 'assert';
import { balanceChainOk, editDistance, parsePaymentSms, walletForSender } from '../src/services/sms_match.service';

console.log('Running sms_match.test.ts...');

const bk = parsePaymentSms('bKash', 'You have received Tk 499.00 from 01812555019. Fee Tk 0.00. Balance Tk 18,240.50. TrxID BKC7H2Q9XL at 11/12/2026 21:27');
assert.deepStrictEqual(bk, { wallet: 'bKash', amountBdt: 499, senderNumber: '01812555019', trxId: 'BKC7H2Q9XL', balanceBdt: 18240.5 });

const ng = parsePaymentSms('NAGAD', 'Money Received.\nAmount: Tk 1,299.00\nSender: 8801712404404\nRef: prep404\nTxnID: 73A9K2M1\nBalance: Tk 5,000.00\n11/12/2026 21:27');
assert.deepStrictEqual(ng, { wallet: 'Nagad', amountBdt: 1299, senderNumber: '01712404404', trxId: '73A9K2M1', balanceBdt: 5000 });

// Only official senders are trusted; a lookalike from a normal number is ignored.
assert.strictEqual(parsePaymentSms('01812555019', 'You have received Tk 499.00 from 01812555019. TrxID BKC7H2Q9XL'), null);
assert.strictEqual(walletForSender('16247'), 'bKash');
// Outgoing / other SMS are ignored.
assert.strictEqual(parsePaymentSms('bKash', 'Send Money Tk 100.00 to 01812555019 successful. TrxID AB12CD34EF'), null);

assert.strictEqual(balanceChainOk(17741.5, 499, 18240.5), true);
assert.strictEqual(balanceChainOk(17741.5, 499, 20000), false);
assert.strictEqual(balanceChainOk(null, 499, 18240.5), null);

assert.strictEqual(editDistance('BKC7H2Q9XL', 'BKC7H2Q9XI'), 1);
assert.strictEqual(editDistance('BKC7H2Q9XL', 'bkc7h2q9xl'), 0);

console.log('sms_match.test.ts passed');
