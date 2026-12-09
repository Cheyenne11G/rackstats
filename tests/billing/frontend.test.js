// Browser billing helpers (src/billing.js) and source guards for the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  planAction, describeSubscription, formatRand, checkoutAmount, priceOf, startCheckout, cancelSubscription,
  changeSubscription, loadBilling, loadInsights, takeBillingReturn, submitPaymentForm, isEntitledStatus
} from '../../src/billing.js';

const catalog = [
  { plan: 'player_pro', billing_interval: 'monthly', amount_cents: 4900 },
  { plan: 'organiser_pro', billing_interval: 'monthly', amount_cents: 14900, additional_league_cents: 10000 }
];

test('prices and formatting', () => {
  assert.equal(formatRand(4900), 'R49');
  assert.equal(formatRand(24950), 'R249.50');
  assert.equal(checkoutAmount(priceOf(catalog, 'organiser_pro', 'monthly'), 2), 34900);
  assert.equal(checkoutAmount(null, 2), null);
});

test('planAction: subscribe, current, upgrade, downgrade, unavailable', () => {
  const cur = { plan: 'organiser_pro', billing_interval: 'monthly', additional_leagues: 1, amount_cents: 24900, effective_status: 'active' };
  assert.equal(planAction({ current: null, plan: 'club', interval: 'monthly', amountCents: 39900 }), 'subscribe');
  assert.equal(planAction({ current: { ...cur, effective_status: 'expired' }, plan: 'club', interval: 'monthly', amountCents: 39900 }), 'subscribe');
  assert.equal(planAction({ current: { ...cur, effective_status: 'cancelled' }, plan: 'organiser_pro', interval: 'monthly', additionalLeagues: 1, amountCents: 24900 }), 'subscribe');
  assert.equal(planAction({ current: cur, plan: 'organiser_pro', interval: 'monthly', additionalLeagues: 1, amountCents: 24900 }), 'current');
  assert.equal(planAction({ current: cur, plan: 'club', interval: 'monthly', amountCents: 39900 }), 'upgrade');
  assert.equal(planAction({ current: cur, plan: 'organiser_pro', interval: 'monthly', additionalLeagues: 0, amountCents: 14900 }), 'downgrade');
  const annual = { plan: 'player_pro', billing_interval: 'annual', additional_leagues: 0, amount_cents: 49900, effective_status: 'active' };
  assert.equal(planAction({ current: annual, plan: 'player_pro', interval: 'monthly', amountCents: 4900 }), 'unavailable');
});

test('status descriptions are plain English', () => {
  assert.match(describeSubscription({ effective_status: 'cancelled', current_period_end: '2027-01-09T00:00:00Z' }), /keep your plan until/);
  assert.match(describeSubscription({ effective_status: 'past_due', grace_until: '2027-01-09T00:00:00Z' }), /payment failed/i);
  assert.match(describeSubscription({ effective_status: 'expired' }), /ended/);
  assert.match(describeSubscription({ effective_status: 'active', current_period_end: '2027-01-09T00:00:00Z', scheduled_plan: 'organiser_pro', scheduled_amount_cents: 14900 }), /Changes to Organiser/);
  assert.equal(isEntitledStatus({ effective_status: 'cancelled' }), true);
  assert.equal(isEntitledStatus({ effective_status: 'pending' }), false);
});

test('startCheckout only accepts PayFast as the form target and sends the bearer token', async () => {
  let seen;
  const ok = async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ action: 'https://sandbox.payfast.co.za/eng/process', fields: [['a', 'b']] }) }; };
  const r = await startCheckout({ fetchImpl: ok, accessToken: 'tok', plan: 'player_pro', billingInterval: 'monthly' });
  assert.equal(r.ok, true);
  assert.equal(seen.url, '/api/billing/checkout');
  assert.equal(seen.init.headers.Authorization, 'Bearer tok');
  const evil = async () => ({ ok: true, json: async () => ({ action: 'https://evil.example/eng/process', fields: [] }) });
  assert.equal((await startCheckout({ fetchImpl: evil, accessToken: 'tok', plan: 'player_pro', billingInterval: 'monthly' })).ok, false);
  const refused = async () => ({ ok: false, status: 503, json: async () => ({ message: 'Payments are not available yet.' }) });
  assert.deepEqual(await startCheckout({ fetchImpl: refused, accessToken: 'tok', plan: 'player_pro', billingInterval: 'monthly' }), { ok: false, status: 503, error: 'Payments are not available yet.' });
  const offline = async () => { throw new Error('offline'); };
  assert.match((await startCheckout({ fetchImpl: offline, accessToken: 'tok', plan: 'player_pro', billingInterval: 'monthly' })).error, /Could not reach/);
});

test('cancel and change post to the manage endpoint', async () => {
  const bodies = [];
  const f = async (url, init) => { bodies.push([url, JSON.parse(init.body)]); return { ok: true, json: async () => ({ outcome: 'ok' }) }; };
  await cancelSubscription({ fetchImpl: f, accessToken: 't', subscriptionType: 'player' });
  await changeSubscription({ fetchImpl: f, accessToken: 't', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 1 });
  assert.deepEqual(bodies, [
    ['/api/billing/manage', { action: 'cancel', subscriptionType: 'player' }],
    ['/api/billing/manage', { action: 'change', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 1 }]
  ]);
});

test('loadBilling and loadInsights surface errors (no silent fallback)', async () => {
  const client = (status, catalogRes) => ({ rpc: async name => (name === 'my_billing_status' ? status : catalogRes) });
  assert.deepEqual(await loadBilling(client({ data: { x: 1 }, error: null }, { data: [], error: null })), { ok: true, status: { x: 1 }, catalog: [] });
  assert.equal((await loadBilling(client({ data: null, error: { message: 'permission denied' } }, { data: [] }))).error, 'permission denied');
  const premium = { rpc: async () => ({ data: null, error: { message: 'Player Premium is required to view performance insights.', hint: 'premium_required' } }) };
  assert.deepEqual(await loadInsights(premium, 'p'), { ok: false, premiumRequired: true, error: null });
  const other = { rpc: async () => ({ data: null, error: { message: 'Player not found.' } }) };
  assert.deepEqual(await loadInsights(other, 'p'), { ok: false, premiumRequired: false, error: 'Player not found.' });
});

test('takeBillingReturn reads and removes ?billing=', () => {
  let replaced;
  const win = { location: { href: 'https://x.example/?billing=return&a=1#h' }, history: { replaceState: (a, b, u) => { replaced = u; } } };
  assert.equal(takeBillingReturn(win), 'return');
  assert.equal(replaced, '/?a=1#h');
  assert.equal(takeBillingReturn({ location: { href: 'https://x.example/?billing=evil' }, history: { replaceState() {} } }), null);
  assert.equal(takeBillingReturn({ location: { href: 'https://x.example/' }, history: {} }), null);
});

test('submitPaymentForm posts hidden fields', () => {
  const made = [];
  const doc = {
    createElement: tag => { const el = { tag, children: [], style: {}, appendChild(c) { this.children.push(c); }, submit() { this.submitted = true; } }; made.push(el); return el; },
    body: { appendChild(el) { this.form = el; } }
  };
  submitPaymentForm(doc, 'https://sandbox.payfast.co.za/eng/process', [['m_payment_id', 'x'], ['signature', 'y']]);
  const form = doc.body.form;
  assert.equal(form.method, 'POST');
  assert.equal(form.submitted, true);
  assert.deepEqual(form.children.map(c => [c.type, c.name, c.value]), [['hidden', 'm_payment_id', 'x'], ['hidden', 'signature', 'y']]);
});

test('source guards: no subscriptions select(*), plans from the database, no secrets in the browser bundle sources', () => {
  const app = readFileSync(new URL('../../src/RackStats.jsx', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../../src/MembershipPage.jsx', import.meta.url), 'utf8');
  const billing = readFileSync(new URL('../../src/billing.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /from\('subscriptions'\)/);
  // The only remaining select('*') calls are the pre-existing league tables
  // (teams, venues, matches, challenges); none on players or billing data.
  assert.deepEqual([...app.matchAll(/from\('(\w+)'\)\.select\('\*'\)/g)].map(m => m[1]).sort(), ['challenges', 'matches', 'teams', 'venues']);
  assert.match(app, /<MembershipPage /);
  assert.match(app, /loadInsights\(supabase/);
  for (const src of [app, page, billing]) {
    assert.doesNotMatch(src, /PAYFAST_PASSPHRASE|SUPABASE_SECRET_KEY|sb_secret_|merchant_key/);
    assert.doesNotMatch(src, /api\/_lib/);
  }
  // Prices are not hard-coded in the browser: they come from billing_catalog.
  assert.doesNotMatch(page + billing, /4900|14900|39900|49900/);
});
