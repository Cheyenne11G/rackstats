// PayFast protocol helpers (api/_lib/payfast.js). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  phpUrlencode, checkoutSignature, notificationParamString, notificationSignature, safeEqualHex,
  randToCents, centsToRand, buildSubscriptionCheckout, apiSignature, payfastSubscriptionCall,
  confirmWithPayfast, payfastIps, _resetIpCache
} from '../../api/_lib/payfast.js';

const md5 = s => createHash('md5').update(s).digest('hex');
const config = { mode: 'sandbox', merchantId: '10000100', merchantKey: '46f0cd694581a', passphrase: 'a passphrase' };

test('phpUrlencode matches PHP urlencode()', () => {
  assert.equal(phpUrlencode('a b'), 'a+b');
  assert.equal(phpUrlencode("Joe's (pool) club!*~"), 'Joe%27s+%28pool%29+club%21%2A%7E');
  assert.equal(phpUrlencode('https://x.y/?a=1&b=2'), 'https%3A%2F%2Fx.y%2F%3Fa%3D1%26b%3D2');
  assert.equal(phpUrlencode('é'), '%C3%A9');
});

test('checkout signature: posted order, empty values skipped, trimmed, passphrase last', () => {
  const fields = [['merchant_id', '10000100'], ['merchant_key', '46f0cd694581a'], ['name_first', ''], ['amount', ' 49.00 '], ['item_name', 'RackStats Premium']];
  const expected = md5('merchant_id=10000100&merchant_key=46f0cd694581a&amount=49.00&item_name=RackStats+Premium&passphrase=a+passphrase');
  assert.equal(checkoutSignature(fields, 'a passphrase'), expected);
  // Order matters.
  assert.notEqual(checkoutSignature([...fields].reverse(), 'a passphrase'), expected);
  // Passphrase matters.
  assert.notEqual(checkoutSignature(fields, 'other'), expected);
});

test('notification signature: posted order up to "signature", values not trimmed, empties kept', () => {
  const pairs = [['m_payment_id', 'x'], ['pf_payment_id', '1'], ['name_first', ''], ['item_name', 'A B'], ['signature', 'zzz'], ['late', 'ignored']];
  assert.equal(notificationParamString(pairs), 'm_payment_id=x&pf_payment_id=1&name_first=&item_name=A+B');
  assert.equal(notificationSignature(pairs, 'pp'), md5('m_payment_id=x&pf_payment_id=1&name_first=&item_name=A+B&passphrase=pp'));
});

test('safeEqualHex', () => {
  assert.equal(safeEqualHex('abc', 'abc'), true);
  assert.equal(safeEqualHex('abc', 'abd'), false);
  assert.equal(safeEqualHex('abc', 'abcd'), false);
  assert.equal(safeEqualHex(undefined, 'a'), false);
});

test('amount conversion is exact (no floating point)', () => {
  assert.equal(randToCents('49.00'), 4900);
  assert.equal(randToCents('499'), 49900);
  assert.equal(randToCents('0.1'), 10);
  assert.equal(randToCents('249.99'), 24999);
  for (const bad of ['', '-49.00', '49.001', '4.9e1', 'abc', '49,00', null, undefined]) assert.equal(randToCents(bad), null, String(bad));
  assert.equal(centsToRand(4900), '49.00');
  assert.equal(centsToRand(24905), '249.05');
  assert.throws(() => centsToRand(1.5));
});

test('subscription checkout form: PayFast fields, monthly/annual frequency, valid signature', () => {
  const checkout = { checkout_id: '6b1f3c1e-8a0a-4d1b-9c3e-111111111111', amount_cents: 49900, billing_interval: 'annual', subscription_type: 'player', item_name: 'RackStats Player Premium (annual)' };
  const form = buildSubscriptionCheckout({ config, checkout, buyerEmail: 'p@example.com', baseUrl: 'https://rackstats.example' });
  assert.equal(form.action, 'https://sandbox.payfast.co.za/eng/process');
  const f = Object.fromEntries(form.fields);
  assert.equal(f.amount, '499.00');
  assert.equal(f.recurring_amount, '499.00');
  assert.equal(f.frequency, '6');
  assert.equal(f.subscription_type, '1');
  assert.equal(f.cycles, '0');
  assert.equal(f.m_payment_id, checkout.checkout_id);
  assert.equal(f.notify_url, 'https://rackstats.example/api/billing/notify');
  assert.equal(f.return_url, 'https://rackstats.example/?billing=return');
  assert.equal('passphrase' in f, false, 'the passphrase never leaves the server');
  assert.equal(form.fields.at(-1)[0], 'signature');
  // Sandbox on a protected Preview: the notification URL carries the bypass
  // secret, and the signature covers it.
  const bypassed = buildSubscriptionCheckout({ config: { ...config, notifyBypass: 'Abc123_secret-XYZ456' }, checkout, buyerEmail: 'p@example.com', baseUrl: 'https://rackstats.example' });
  const g = Object.fromEntries(bypassed.fields);
  assert.equal(g.notify_url, 'https://rackstats.example/api/billing/notify?x-vercel-protection-bypass=Abc123_secret-XYZ456');
  assert.equal(g.return_url, f.return_url, 'only the notification URL carries it');
  assert.equal(g.signature, checkoutSignature(bypassed.fields.slice(0, -1), config.passphrase));
  assert.notEqual(g.signature, f.signature);
  assert.equal(f.signature, checkoutSignature(form.fields.slice(0, -1), config.passphrase));
  assert.deepEqual(form.fields.slice(0, 5).map(x => x[0]), ['merchant_id', 'merchant_key', 'return_url', 'cancel_url', 'notify_url']);
  const monthly = buildSubscriptionCheckout({ config: { ...config, mode: 'live' }, checkout: { ...checkout, billing_interval: 'monthly', amount_cents: 4900 }, baseUrl: 'https://x.example' });
  assert.equal(Object.fromEntries(monthly.fields).frequency, '3');
  assert.equal(monthly.action, 'https://www.payfast.co.za/eng/process');
  assert.equal('email_address' in Object.fromEntries(monthly.fields), false);
});

test('API signature: sorted keys, urlencoded, passphrase included', () => {
  const sig = apiSignature({ 'merchant-id': '10000100', version: 'v1', timestamp: '2026-12-09T10:00:00+0000', amount: 4900 }, 'pp');
  assert.equal(sig, md5('amount=4900&merchant-id=10000100&passphrase=pp&timestamp=2026-12-09T10%3A00%3A00%2B0000&version=v1'));
});

test('subscription API calls: cancel (PUT) and update (PATCH, cents), sandbox flag, errors throw', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ status: 'success' }) }; };
  await payfastSubscriptionCall({ config, token: 'abc-123-token', action: 'cancel', fetchImpl, now: () => new Date('2026-12-09T10:00:00Z') });
  await payfastSubscriptionCall({ config: { ...config, mode: 'live' }, token: 'abc-123-token', action: 'update', body: { amount: 24900 }, fetchImpl });
  assert.equal(calls[0].url, 'https://api.payfast.co.za/subscriptions/abc-123-token/cancel?testing=true');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.headers['merchant-id'], '10000100');
  assert.equal(calls[0].init.headers.timestamp, '2026-12-09T10:00:00+0000');
  assert.equal(calls[1].url, 'https://api.payfast.co.za/subscriptions/abc-123-token/update');
  assert.equal(calls[1].init.method, 'PATCH');
  assert.deepEqual(JSON.parse(calls[1].init.body), { amount: 24900 });
  await assert.rejects(payfastSubscriptionCall({ config, token: '../../etc', action: 'cancel', fetchImpl }), /invalid subscription token/);
  await assert.rejects(payfastSubscriptionCall({ config, token: 'abc-123-token', action: 'pause', fetchImpl }), /unsupported/);
  const failing = async () => ({ ok: false, status: 400, json: async () => ({ status: 'failed' }) });
  await assert.rejects(payfastSubscriptionCall({ config, token: 'abc-123-token', action: 'cancel', fetchImpl: failing }), /failed/);
});

test('server confirmation requires exactly VALID', async () => {
  const mk = text => async (url, init) => { assert.equal(url, 'https://sandbox.payfast.co.za/eng/query/validate'); assert.equal(init.body, 'a=1'); return { ok: true, text: async () => text }; };
  assert.equal(await confirmWithPayfast({ mode: 'sandbox', paramString: 'a=1', fetchImpl: mk('VALID') }), true);
  assert.equal(await confirmWithPayfast({ mode: 'sandbox', paramString: 'a=1', fetchImpl: mk('INVALID') }), false);
});

test('PayFast IPs are resolved from the official host names', async () => {
  _resetIpCache();
  const seen = [];
  const ips = await payfastIps({ lookup: async host => { seen.push(host); return host === 'w2w.payfast.co.za' ? Promise.reject(new Error('x')) : [{ address: `1.1.1.${seen.length}` }]; } });
  assert.deepEqual(seen, ['www.payfast.co.za', 'sandbox.payfast.co.za', 'w1w.payfast.co.za', 'w2w.payfast.co.za']);
  assert.deepEqual([...ips], ['1.1.1.1', '1.1.1.2', '1.1.1.3']);
  _resetIpCache();
});
