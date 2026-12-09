// End-to-end billing flows through the HTTP handlers and a local database:
// checkout → (simulated) PayFast → verified notification → entitlements.
// Covers forged, tampered, replayed, wrong-amount and wrong-currency
// notifications, and the cancel / change endpoints.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, LIVE_SEQUENCE } from '../helpers/db.js';
import { harness, itnBody, pfId, testJwt, PAYFAST_IP, TEST_CONFIG } from '../helpers/billingHarness.js';
import { handleCheckout, handleNotify, handleManage } from '../../api/_lib/handlers.js';

let db;
before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); });

// Every test runs in a transaction that is rolled back.
const tx = fn => async () => {
  await db.exec('begin');
  try { await fn(); } finally { await db.exec('rollback'); }
};
const auth = user => ({ authorization: `Bearer ${testJwt(user)}` });
const ent = async (deps, user) => {
  const id = (await db.query('select id from auth.users where email = $1', [`${user}@rackstats.test`])).rows[0].id;
  const r = await deps.asUser(testJwt(user)).rpc('my_billing_status');
  assert.equal(r.error, null);
  return { ...r.data.entitlements, subs: r.data.subscriptions, history: r.data.history, id };
};

async function startCheckout(deps, user, body) {
  const r = await handleCheckout({ method: 'POST', headers: auth(user), body }, deps);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return Object.fromEntries(r.json.fields);
}
const notifyWith = (deps, fields, { ip = PAYFAST_IP, passphrase } = {}) =>
  handleNotify({ method: 'POST', rawBody: itnBody(fields, passphrase), ip }, deps);
const paid = (form, extra = {}) => ({
  m_payment_id: form.m_payment_id, pf_payment_id: pfId(), payment_status: 'COMPLETE',
  item_name: form.item_name, amount_gross: form.amount, amount_fee: '-2.30', amount_net: '46.70',
  custom_str1: form.custom_str1, name_first: 'Test', email_address: 'player.a@rackstats.test',
  token: `tok-${form.m_payment_id.slice(0, 8)}`, billing_date: '2026-12-09', ...extra
});

describe('checkout endpoint', () => {
  test('requires a signed-in user, a valid plan and configured billing', tx(async () => {
    const deps = harness(db);
    assert.equal((await handleCheckout({ method: 'POST', headers: {}, body: { plan: 'player_pro', billingInterval: 'monthly' } }, deps)).status, 401);
    assert.equal((await handleCheckout({ method: 'POST', headers: { authorization: 'Bearer forged' }, body: { plan: 'player_pro', billingInterval: 'monthly' } }, deps)).status, 401);
    assert.equal((await handleCheckout({ method: 'GET', headers: auth('player.a') }, deps)).status, 405);
    for (const body of [{ plan: 'gold', billingInterval: 'monthly' }, { plan: 'player_pro', billingInterval: 'weekly' }, { plan: 'organiser_pro', billingInterval: 'monthly', additionalLeagues: 1.5 }]) {
      assert.equal((await handleCheckout({ method: 'POST', headers: auth('player.a'), body }, deps)).status, 400);
    }
    const off = harness(db, { config: null });
    assert.equal((await handleCheckout({ method: 'POST', headers: auth('player.a'), body: { plan: 'player_pro', billingInterval: 'monthly' } }, { ...off, config: () => null })).status, 503);
  }));

  test('the price comes from the database, not the browser', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'organiser', { plan: 'organiser_pro', billingInterval: 'monthly', additionalLeagues: 2, amount: 1 });
    assert.equal(form.amount, '349.00');
    assert.equal(form.recurring_amount, '349.00');
    assert.equal(form.email_address, 'organiser@rackstats.test');
    assert.equal(form.merchant_id, TEST_CONFIG.merchantId);
    // Returning from PayFast (no notification) grants nothing.
    assert.equal((await ent(deps, 'organiser')).organiser_plan, 'free');
  }));

  test('database refusals are passed on as messages', tx(async () => {
    const deps = harness(db);
    const r = await handleCheckout({ method: 'POST', headers: auth('player.a'), body: { plan: 'player_pro', billingInterval: 'monthly', additionalLeagues: 3 } }, deps);
    assert.equal(r.status, 400);
    assert.match(r.json.message, /between 0 and 0/);
  }));
});

describe('notification endpoint (ITN)', () => {
  test('a verified payment activates the plan; a replay is a no-op', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    const fields = paid(form);
    const r1 = await notifyWith(deps, fields);
    assert.deepEqual([r1.status, r1.json.outcome], [200, 'activated']);
    const r2 = await notifyWith(deps, fields);
    assert.deepEqual([r2.status, r2.json.outcome], [200, 'duplicate']);
    const e = await ent(deps, 'player.a');
    assert.equal(e.player_premium, true);
    assert.equal(e.subs.length, 1);
    assert.equal(e.history.filter(h => h.outcome === 'activated').length, 1);
    assert.equal((await ent(deps, 'player.b')).player_premium, false);
  }));

  test('invalid signature (forged or tampered) is rejected before the database', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    assert.equal((await notifyWith(deps, paid(form), { passphrase: 'guessed' })).status, 400);
    // Tamper after signing: change the amount.
    const body = itnBody(paid(form)).replace('amount_gross=49.00', 'amount_gross=0.49');
    assert.equal((await handleNotify({ method: 'POST', rawBody: body, ip: PAYFAST_IP }, deps)).status, 400);
    const unsigned = new URLSearchParams(Object.entries({ merchant_id: TEST_CONFIG.merchantId, ...paid(form) })).toString();
    assert.equal((await handleNotify({ method: 'POST', rawBody: unsigned, ip: PAYFAST_IP }, deps)).status, 400);
    assert.equal((await ent(deps, 'player.a')).player_premium, false);
    assert.equal((await db.query('select count(*)::int n from public.billing_events')).rows[0].n, 0);
  }));

  test('only signed fields count: fields after the signature, or repeated fields, are rejected before the database', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    const body = itnBody(paid(form));
    let dbCalls = 0;
    const counting = { ...deps, admin: () => { dbCalls++; return deps.admin(); } };
    for (const forged of [
      `${body}&payment_status=CANCELLED`,                 // unsigned field after the signature
      `${body}&amount_gross=0.01`,                        // repeated field after the signature
      body.replace('payment_status=', 'payment_status=COMPLETE&payment_status='),  // repeated before it
      body.replace(/&signature=[0-9a-f]+/, ''),           // no signature
      `signature=x&${body.replace(/&signature=[0-9a-f]+/, '')}`  // signature first
    ]) {
      const r = await handleNotify({ method: 'POST', rawBody: forged, ip: PAYFAST_IP }, counting);
      assert.equal(r.status, 400, forged.slice(-40));
    }
    assert.equal(dbCalls, 0);
    assert.equal((await ent(deps, 'player.a')).player_premium, false);
    // The untouched notification still works.
    assert.equal((await handleNotify({ method: 'POST', rawBody: body, ip: PAYFAST_IP }, deps)).json.outcome, 'activated');
  }));

  test('wrong merchant, wrong source IP and failed server confirmation are rejected', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    assert.equal((await handleNotify({ method: 'POST', rawBody: itnBody({ ...paid(form), merchant_id: '99999999' }), ip: PAYFAST_IP }, deps)).status, 400);
    assert.equal((await notifyWith(deps, paid(form), { ip: '203.0.113.9' })).status, 400);
    assert.equal((await notifyWith(deps, paid(form), { ip: null })).status, 400);
    const unconfirmed = harness(db, { confirm: () => false });
    assert.equal((await notifyWith(unconfirmed, paid(form))).status, 400);
    assert.equal((await ent(deps, 'player.a')).player_premium, false);
  }));

  test('wrong currency and wrong amount grant nothing', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'annual' });
    assert.equal((await notifyWith(deps, paid(form, { currency: 'USD' }))).status, 400);
    const wrong = await notifyWith(deps, paid(form, { amount_gross: '49.00' }));
    assert.deepEqual([wrong.status, wrong.json.outcome], [200, 'rejected_amount']);
    assert.equal((await notifyWith(deps, paid(form, { amount_gross: 'free' }))).status, 400);
    assert.equal((await ent(deps, 'player.a')).player_premium, false);
  }));

  test('a forged notification for a checkout that does not exist changes nothing', tx(async () => {
    const deps = harness(db);
    const r = await notifyWith(deps, paid({ m_payment_id: '00000000-0000-4000-8000-000000000000', amount: '49.00', item_name: 'x', custom_str1: 'player' }));
    assert.deepEqual([r.status, r.json.outcome], [200, 'rejected_unknown_checkout']);
  }));

  test('renewal, failure, recovery and cancellation notifications', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    const first = paid(form);
    await notifyWith(deps, first);
    const token = first.token;
    assert.equal((await notifyWith(deps, paid(form, { token, payment_status: 'FAILED' }))).json.outcome, 'payment_failed');
    assert.equal((await ent(deps, 'player.a')).subs[0].status, 'past_due');
    assert.equal((await notifyWith(deps, paid(form, { token }))).json.outcome, 'renewed');
    assert.equal((await ent(deps, 'player.a')).subs[0].status, 'active');
    assert.equal((await notifyWith(deps, paid(form, { token, payment_status: 'CANCELLED', pf_payment_id: '' }))).json.outcome, 'cancelled');
    const e = await ent(deps, 'player.a');
    assert.equal(e.subs[0].effective_status, 'cancelled');
    assert.equal(e.player_premium, true);
  }));

  test('a late FAILED notification through the endpoint: validated, then grace = period end + 7 days', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    const first = paid(form);
    assert.equal((await notifyWith(deps, first)).json.outcome, 'activated');
    const token = first.token;
    // The renewal was due 4 days ago (now() is fixed inside this transaction).
    const where = "user_id = (select id from auth.users where email = 'player.a@rackstats.test') and subscription_type = 'player'";
    await db.query(`update public.subscriptions set current_period_end = now() - interval '4 days' where ${where}`);
    const row = async () => (await db.query(
      `select status, grace_until, current_period_end, grace_until = current_period_end + interval '7 days' as from_end,
              grace_until = now() + interval '3 days' as three_left
         from public.subscriptions where ${where}`)).rows[0];
    const untouched = await row();
    assert.equal(untouched.grace_until, null);

    const failed = paid(form, { token, payment_status: 'FAILED' });
    const body = itnBody(failed);
    // Request validation first: none of these reach the database.
    assert.equal((await notifyWith(deps, failed, { passphrase: 'not-the-passphrase' })).status, 400, 'bad signature');
    assert.equal((await handleNotify({ method: 'POST', rawBody: body.replace('FAILED', 'COMPLETE'), ip: PAYFAST_IP }, deps)).status, 400, 'tampered field');
    assert.equal((await handleNotify({ method: 'POST', rawBody: `${body}&payment_status=COMPLETE`, ip: PAYFAST_IP }, deps)).status, 400, 'field after the signature');
    assert.equal((await notifyWith(deps, failed, { ip: '203.0.113.9' })).status, 400, 'not from PayFast');
    assert.equal((await notifyWith(harness(db, { confirm: () => false }), failed)).status, 400, 'PayFast did not confirm');
    assert.equal((await handleNotify({ method: 'GET', rawBody: body, ip: PAYFAST_IP }, deps)).status, 405);
    assert.deepEqual(await row(), untouched);
    assert.equal((await ent(deps, 'player.a')).subs[0].effective_status, 'renewal_due');

    // The genuine notification: past_due, grace from the period end (3 days left, not 7).
    const r = await handleNotify({ method: 'POST', rawBody: body, ip: PAYFAST_IP }, deps);
    assert.deepEqual([r.status, r.json.outcome], [200, 'payment_failed']);
    const after = await row();
    assert.deepEqual([after.status, after.from_end, after.three_left], ['past_due', true, true]);
    const e = await ent(deps, 'player.a');
    assert.equal(e.subs[0].effective_status, 'past_due');
    assert.equal(e.player_premium, true);
    // A replay changes nothing.
    const again = await handleNotify({ method: 'POST', rawBody: body, ip: PAYFAST_IP }, deps);
    assert.deepEqual([again.status, again.json.outcome], [200, 'duplicate']);
    assert.deepEqual(await row(), after);
  }));

  test('upgrade cancels the replaced subscription at PayFast', tx(async () => {
    const deps = harness(db);
    const f1 = await startCheckout(deps, 'owner', { plan: 'organiser_pro', billingInterval: 'monthly' });
    const p1 = paid(f1);
    await notifyWith(deps, p1);
    const f2 = await startCheckout(deps, 'owner', { plan: 'club', billingInterval: 'monthly' });
    const r = await notifyWith(deps, paid(f2));
    assert.equal(r.json.outcome, 'activated');
    assert.deepEqual(deps.calls, [{ action: 'cancel', token: p1.token, body: null }]);
    assert.equal((await ent(deps, 'owner')).organiser_plan, 'club');
    const log = (await db.query("select outcome from public.billing_events where kind = 'provider_api'")).rows;
    assert.deepEqual(log.map(x => x.outcome), ['cancelled_superseded']);
  }));
});

describe('manage endpoint', () => {
  test('cancel: PayFast first, then the plan is marked cancelled (kept until period end)', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    const p = paid(form);
    await notifyWith(deps, p);
    const r = await handleManage({ method: 'POST', headers: auth('player.a'), body: { action: 'cancel', subscriptionType: 'player' } }, deps);
    assert.equal(r.status, 200);
    assert.deepEqual(deps.calls, [{ action: 'cancel', token: p.token, body: null }]);
    const e = await ent(deps, 'player.a');
    assert.equal(e.subs[0].status, 'cancelled');
    assert.equal(e.player_premium, true);
    const again = await handleManage({ method: 'POST', headers: auth('player.a'), body: { action: 'cancel', subscriptionType: 'player' } }, deps);
    assert.equal(again.status, 400);
  }));

  test('cancel: if PayFast refuses, nothing changes', tx(async () => {
    const ok = harness(db);
    const form = await startCheckout(ok, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    await notifyWith(ok, paid(form));
    const down = harness(db, { payfastFails: true });
    const r = await handleManage({ method: 'POST', headers: auth('player.a'), body: { action: 'cancel', subscriptionType: 'player' } }, down);
    assert.equal(r.status, 502);
    assert.equal((await ent(ok, 'player.a')).subs[0].status, 'active');
  }));

  test('a user without a paid plan, or another user, cannot cancel or change it', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'player.a', { plan: 'player_pro', billingInterval: 'monthly' });
    await notifyWith(deps, paid(form));
    const r = await handleManage({ method: 'POST', headers: auth('player.b'), body: { action: 'cancel', subscriptionType: 'player' } }, deps);
    assert.equal(r.status, 400);
    assert.equal((await handleManage({ method: 'POST', headers: {}, body: { action: 'cancel', subscriptionType: 'player' } }, deps)).status, 401);
    assert.equal(deps.calls.length, 0);
    assert.equal((await ent(deps, 'player.a')).subs[0].status, 'active');
  }));

  test('change: downgrade scheduled and the PayFast amount updated (cents); refused upgrades change nothing', tx(async () => {
    const deps = harness(db);
    const form = await startCheckout(deps, 'owner', { plan: 'club', billingInterval: 'monthly' });
    const p = paid(form);
    await notifyWith(deps, p);
    const up = await handleManage({ method: 'POST', headers: auth('owner'), body: { action: 'change', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 20 } }, deps);
    assert.equal(up.status, 400);
    const r = await handleManage({ method: 'POST', headers: auth('owner'), body: { action: 'change', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 1 } }, deps);
    assert.equal(r.status, 200);
    assert.deepEqual(deps.calls, [{ action: 'update', token: p.token, body: { amount: 24900 } }]);
    const e = await ent(deps, 'owner');
    assert.equal(e.organiser_plan, 'club');
    assert.equal(e.subs[0].scheduled_plan, 'organiser_pro');
  }));

  test('change: if PayFast refuses a second change, the earlier schedule (still at PayFast) is put back', tx(async () => {
    const ok = harness(db);
    const form = await startCheckout(ok, 'owner', { plan: 'club', billingInterval: 'monthly' });
    await notifyWith(ok, paid(form));
    const first = await handleManage({ method: 'POST', headers: auth('owner'), body: { action: 'change', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 2 } }, ok);
    assert.equal(first.status, 200);
    const down = harness(db, { payfastFails: true });
    for (const body of [
      { action: 'change', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 0 },  // another downgrade
      { action: 'change', subscriptionType: 'organiser', plan: 'club', additionalLeagues: 0 }            // back to the current plan
    ]) {
      const r = await handleManage({ method: 'POST', headers: auth('owner'), body }, down);
      assert.equal(r.status, 502);
      const sub = (await ent(ok, 'owner')).subs[0];
      assert.deepEqual([sub.scheduled_plan, sub.scheduled_additional_leagues, sub.scheduled_amount_cents], ['organiser_pro', 2, 34900]);
    }
  }));

  test('change: if PayFast refuses the update, the scheduled change is undone', tx(async () => {
    const ok = harness(db);
    const form = await startCheckout(ok, 'owner', { plan: 'club', billingInterval: 'monthly' });
    await notifyWith(ok, paid(form));
    const down = harness(db, { payfastFails: true });
    const r = await handleManage({ method: 'POST', headers: auth('owner'), body: { action: 'change', subscriptionType: 'organiser', plan: 'organiser_pro', additionalLeagues: 0 } }, down);
    assert.equal(r.status, 502);
    assert.equal((await ent(ok, 'owner')).subs[0].scheduled_plan, null);
  }));
});
