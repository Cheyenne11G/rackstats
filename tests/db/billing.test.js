// Migration 0012 (subscriptions and payments) on a local PGlite replica:
// privileges, entitlement enforcement, the verified-event lifecycle,
// idempotency, forgery resistance, regression and rollback.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, userId, leagueId, expectAbort, privilegeSnapshot,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, DOWN_0012, LIVE_SEQUENCE
} from '../helpers/db.js';

let db;
before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); });

const rpcAs = (ctx, user, sql, params = []) => ctx.as(user, d => d.query(sql, params));
const svc = (ctx, sql, params = []) => ctx.asRole('service_role', d => d.query(sql, params));
const status = async (ctx, user) => (await rpcAs(ctx, user, 'select public.my_billing_status() s')).rows[0].s;
const ent = async (ctx, user) => (await status(ctx, user)).entitlements;

async function checkout(ctx, user, plan, interval = 'monthly', extra = 0) {
  return (await rpcAs(ctx, user, 'select * from public.billing_create_checkout($1, $2, $3)', [plan, interval, extra])).rows[0];
}
let seq = 0;
async function notify(ctx, ev) {
  const event = { event_key: `pf${++seq}:${ev.payment_status ?? 'COMPLETE'}`, payment_status: 'COMPLETE', pf_payment_id: `pf${seq}`, ...ev };
  return (await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(event)])).rows[0].r;
}
async function subscribe(ctx, user, plan, { interval = 'monthly', extra = 0, token = `tok-${user}-${plan}-${++seq}` } = {}) {
  const c = await checkout(ctx, user, plan, interval, extra);
  const r = await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: c.amount_cents });
  assert.equal(r.outcome, 'activated');
  return { checkout: c, token };
}
const createLeague = (ctx, user, name) => rpcAs(ctx, user, "select * from public.create_league($1, 'S')", [name]);
const age = (ctx, user, type, sql) => ctx.priv(async d => d.query(
  `update public.subscriptions set ${sql} where user_id = $1 and subscription_type = $2`, [await userId(d, user), type]));

describe('0012 privileges (users can never grant themselves a plan)', () => {
  test('authenticated and anon cannot write subscriptions or billing tables', async () => {
    await inTx(db, async ctx => {
      const uid = await userId(db, 'player.a');
      for (const sql of [
        `insert into public.subscriptions (user_id, subscription_type, plan, status) values ('${uid}', 'player', 'player_pro', 'active')`,
        `update public.subscriptions set status = 'active'`,
        `delete from public.subscriptions`,
        `insert into public.billing_events (provider, event_key, kind, outcome) values ('payfast', 'x', 'notification', 'activated')`,
        `update public.billing_checkouts set status = 'completed'`,
        `update public.billing_plans set amount_cents = 1`,
        `select * from public.billing_events`,
        `select * from public.billing_checkouts`
      ]) {
        await assert.rejects(rpcAs(ctx, 'player.a', sql), /permission denied/, sql);
        await assert.rejects(ctx.asRole('anon', d => d.query(sql)), /permission denied/, sql);
      }
      await assert.rejects(ctx.asRole('anon', d => d.query('select * from public.subscriptions')), /permission denied/);
    });
  });

  test('only the server role can apply payment events or manage subscriptions', async () => {
    await inTx(db, async ctx => {
      const ev = JSON.stringify({ event_key: 'forged', payment_status: 'COMPLETE', m_payment_id: '00000000-0000-0000-0000-000000000000', amount_cents: 4900, token: 't' });
      const uid = await userId(db, 'player.a');
      for (const sql of [
        [`select public.billing_apply_payfast_event($1::jsonb)`, [ev]],
        [`select public.billing_mark_cancelled($1, 'player', 't')`, [uid]],
        [`select public.billing_schedule_change($1, 'organiser', 'organiser_pro', 0)`, [uid]],
        [`select public.billing_get_subscription($1, 'player')`, [uid]],
        [`select public.billing_clear_scheduled_change($1, 'player')`, [uid]],
        [`select public.billing_log_provider_call($1, 'cancel', 't', 'ok')`, [uid]]
      ]) {
        await assert.rejects(rpcAs(ctx, 'player.a', sql[0], sql[1]), /permission denied/, sql[0]);
        await assert.rejects(ctx.asRole('anon', d => d.query(sql[0], sql[1])), /permission denied/, sql[0]);
      }
      await assert.rejects(ctx.asRole('anon', d => d.query("select * from public.billing_create_checkout('player_pro', 'monthly', 0)")), /permission denied/);
      await assert.rejects(ctx.asRole('anon', d => d.query('select public.my_billing_status()')), /permission denied/);
      await assert.rejects(ctx.asRole('anon', d => d.query('select public.get_player_insights(gen_random_uuid())')), /permission denied/);
    });
  });

  test('H2 fixed: subscriptions keeps only SELECT for authenticated, own rows only', async () => {
    const snap = await privilegeSnapshot(db);
    const subs = snap.filter(k => k.startsWith('table public.subscriptions ') && /( anon | authenticated | PUBLIC )/.test(k));
    assert.deepEqual(subs, ['table public.subscriptions authenticated SELECT grantable=false']);
    await inTx(db, async ctx => {
      await subscribe(ctx, 'player.a', 'player_pro');
      assert.equal((await rpcAs(ctx, 'player.a', 'select count(*)::int n from public.subscriptions')).rows[0].n, 1);
      assert.equal((await rpcAs(ctx, 'player.b', 'select count(*)::int n from public.subscriptions')).rows[0].n, 0);
    });
  });

  test('the catalog is public and holds the configured prices', async () => {
    await inTx(db, async ctx => {
      const rows = (await ctx.asRole('anon', d => d.query('select plan, billing_interval, amount_cents, included_leagues, additional_league_cents from public.billing_catalog()'))).rows;
      assert.deepEqual(rows.map(r => [r.plan, r.billing_interval, r.amount_cents, r.included_leagues, r.additional_league_cents]), [
        ['player_pro', 'monthly', 4900, null, null],
        ['player_pro', 'annual', 49900, null, null],
        ['organiser_pro', 'monthly', 14900, 3, 10000],
        ['club', 'monthly', 39900, null, null]
      ]);
    });
  });
});

describe('checkout (grants nothing)', () => {
  test('a checkout is pending, priced by the database, and does not change entitlements', async () => {
    await inTx(db, async ctx => {
      const c = await checkout(ctx, 'organiser', 'organiser_pro', 'monthly', 2);
      assert.equal(c.amount_cents, 14900 + 2 * 10000);
      assert.equal(c.currency, 'ZAR');
      assert.match(c.item_name, /Organiser \+ 2 extra leagues \(monthly\)/);
      const e = await ent(ctx, 'organiser');
      assert.equal(e.organiser_plan, 'free');
      assert.equal((await status(ctx, 'organiser')).pending_checkouts.length, 1);
    });
  });

  test('invalid plans, intervals and extra-league counts are refused', async () => {
    await inTx(db, async ctx => {
      await assert.rejects(checkout(ctx, 'player.a', 'gold'), /not available/);
      await assert.rejects(checkout(ctx, 'player.a', 'club', 'annual'), /not available/);
      await assert.rejects(checkout(ctx, 'player.a', 'player_pro', 'monthly', 1), /between 0 and 0/);
      await assert.rejects(checkout(ctx, 'player.a', 'organiser_pro', 'monthly', 21), /between 0 and 20/);
      await assert.rejects(checkout(ctx, 'player.a', 'organiser_pro', 'monthly', -1), /between 0 and 20/);
    });
  });

  test('a new checkout replaces an older pending one of the same type', async () => {
    await inTx(db, async ctx => {
      const a = await checkout(ctx, 'player.a', 'player_pro');
      const b = await checkout(ctx, 'player.a', 'player_pro', 'annual');
      const pend = (await status(ctx, 'player.a')).pending_checkouts;
      assert.deepEqual(pend.map(p => p.id), [b.checkout_id]);
      // The old checkout can still be paid (the user may have paid in another tab).
      const r = await notify(ctx, { m_payment_id: a.checkout_id, token: 'tok-old-tab', amount_cents: 4900 });
      assert.equal(r.outcome, 'activated');
    });
  });
});

describe('payment lifecycle (verified events only)', () => {
  test('successful payment activates Player Premium; duplicate notification changes nothing', async () => {
    await inTx(db, async ctx => {
      assert.equal((await ent(ctx, 'player.a')).player_premium, false);
      const c = await checkout(ctx, 'player.a', 'player_pro');
      const ev = { event_key: 'pf-dup:COMPLETE', pf_payment_id: 'pf-dup', payment_status: 'COMPLETE', m_payment_id: c.checkout_id, token: 'tok-dup', amount_cents: 4900 };
      const first = (await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(ev)])).rows[0].r;
      assert.equal(first.outcome, 'activated');
      const st1 = await status(ctx, 'player.a');
      const second = (await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(ev)])).rows[0].r;
      assert.equal(second.outcome, 'duplicate');
      const st2 = await status(ctx, 'player.a');
      assert.deepEqual(st2.subscriptions, st1.subscriptions);
      assert.equal(st2.entitlements.player_premium, true);
      const sub = st2.subscriptions[0];
      assert.equal(sub.effective_status, 'active');
      assert.equal(sub.amount_cents, 4900);
      assert.equal((await ctx.priv(d => d.query("select count(*)::int n from public.billing_events where event_key = 'pf-dup:COMPLETE'"))).rows[0].n, 1);
      // Another user is unaffected.
      assert.equal((await ent(ctx, 'player.b')).player_premium, false);
    });
  });

  test('wrong amount is rejected and grants nothing', async () => {
    await inTx(db, async ctx => {
      const c = await checkout(ctx, 'player.a', 'player_pro', 'annual');
      const r = await notify(ctx, { m_payment_id: c.checkout_id, token: 'tok-cheap', amount_cents: 4900 });
      assert.equal(r.outcome, 'rejected_amount');
      assert.equal((await ent(ctx, 'player.a')).player_premium, false);
    });
  });

  test('unknown checkout, missing amount and missing token are rejected', async () => {
    await inTx(db, async ctx => {
      assert.equal((await notify(ctx, { m_payment_id: '11111111-1111-1111-1111-111111111111', token: 't1', amount_cents: 4900 })).outcome, 'rejected_unknown_checkout');
      assert.equal((await notify(ctx, { m_payment_id: 'not-a-uuid', token: 't1', amount_cents: 4900 })).outcome, 'rejected_unknown_checkout');
      const c = await checkout(ctx, 'player.a', 'player_pro');
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token: 't2', amount_cents: null })).outcome, 'rejected_amount');
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token: '', amount_cents: 4900 })).outcome, 'rejected_missing_token');
      assert.equal((await ent(ctx, 'player.a')).player_premium, false);
    });
  });

  test("a payment never lands on another user's account (token tied to the checkout's user)", async () => {
    await inTx(db, async ctx => {
      const { token } = await subscribe(ctx, 'player.a', 'player_pro');
      const cb = await checkout(ctx, 'player.b', 'player_pro');
      // player.b's checkout paid with player.a's subscription token: refused.
      assert.equal((await notify(ctx, { m_payment_id: cb.checkout_id, token, amount_cents: 4900 })).outcome, 'rejected_token_in_use');
      assert.equal((await ent(ctx, 'player.b')).player_premium, false);
      // A renewal-looking event for player.a's token but player.b's checkout: refused.
      const r = await notify(ctx, { m_payment_id: cb.checkout_id, token, amount_cents: 4900 });
      assert.equal(r.outcome, 'rejected_token_in_use');
    });
  });

  test('renewal extends the paid period; a later duplicate does not extend it twice', async () => {
    await inTx(db, async ctx => {
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '1 day'");
      const ev = { event_key: 'renew-1:COMPLETE', pf_payment_id: 'renew-1', payment_status: 'COMPLETE', m_payment_id: c.checkout_id, token, amount_cents: 4900 };
      assert.equal((await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(ev)])).rows[0].r.outcome, 'renewed');
      const end1 = (await status(ctx, 'player.a')).subscriptions[0].current_period_end;
      assert.ok(new Date(end1) > new Date(Date.now() + 25 * 86400000));
      assert.equal((await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(ev)])).rows[0].r.outcome, 'duplicate');
      assert.equal((await status(ctx, 'player.a')).subscriptions[0].current_period_end, end1);
    });
  });

  test('renewal with the wrong amount is rejected', async () => {
    await inTx(db, async ctx => {
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: 100 })).outcome, 'rejected_amount');
    });
  });

  test('failed payment: past_due with a grace period, then expiry', async () => {
    await inTx(db, async ctx => {
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '1 hour'");
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'FAILED', amount_cents: 4900 })).outcome, 'payment_failed');
      let st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'past_due');
      assert.equal(st.entitlements.player_premium, true, 'still usable during grace');
      await age(ctx, 'player.a', 'player', "grace_until = now() - interval '1 minute'");
      st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'expired');
      assert.equal(st.entitlements.player_premium, false);
      // A later successful retry restores it.
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: 4900 })).outcome, 'renewed');
      assert.equal((await ent(ctx, 'player.a')).player_premium, true);
    });
  });

  test('a failed first payment fails the checkout and grants nothing', async () => {
    await inTx(db, async ctx => {
      const c = await checkout(ctx, 'player.a', 'player_pro');
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, payment_status: 'FAILED', amount_cents: 4900 })).outcome, 'checkout_failed');
      assert.equal((await ent(ctx, 'player.a')).player_premium, false);
    });
  });

  test('missed renewal: usable during grace, expired afterwards', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'player.a', 'player_pro');
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '2 days'");
      let st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'renewal_due');
      assert.equal(st.entitlements.player_premium, true);
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '8 days'");
      st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'expired');
      assert.equal(st.entitlements.player_premium, false);
    });
  });

  test('cancellation keeps the plan until the period ends, then it expires', async () => {
    await inTx(db, async ctx => {
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'CANCELLED', amount_cents: null })).outcome, 'cancelled');
      let st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'cancelled');
      assert.equal(st.entitlements.player_premium, true);
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '1 second'");
      st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'expired');
      assert.equal(st.entitlements.player_premium, false, 'no grace after cancellation');
    });
  });

  // The billing fields of player.a's Player subscription, as stored.
  const subRow = ctx => ctx.priv(async d => (await d.query(
    `select plan, status, amount_cents, current_period_start, current_period_end, grace_until, last_payment_at,
            cancel_at_period_end, provider_subscription_id
       from public.subscriptions where user_id = $1 and subscription_type = 'player'`, [await userId(d, 'player.a')])).rows[0]);
  const eventOutcome = (ctx, pfid) => ctx.priv(async d => (await d.query(
    'select outcome, payment_status from public.billing_events where provider_payment_id = $1', [pfid])).rows);

  test('an unknown payment_status is recorded as rejected_status and changes nothing', async () => {
    await inTx(db, async ctx => {
      // On an active subscription: no change to plan, status or dates.
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '2 days'");
      const before = await subRow(ctx);
      const stBefore = await status(ctx, 'player.a');
      const ev = { event_key: 'unk-1:REFUNDED', pf_payment_id: 'unk-1', payment_status: 'REFUNDED', m_payment_id: c.checkout_id, token, amount_cents: 4900 };
      assert.equal((await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(ev)])).rows[0].r.outcome, 'rejected_status');
      assert.deepEqual(await subRow(ctx), before);
      const stAfter = await status(ctx, 'player.a');
      assert.equal(stAfter.subscriptions[0].effective_status, 'renewal_due');
      assert.deepEqual(stAfter.entitlements, stBefore.entitlements);
      assert.deepEqual(await eventOutcome(ctx, 'unk-1'), [{ outcome: 'rejected_status', payment_status: 'REFUNDED' }]);
      // A replay is a duplicate, not a second record.
      assert.equal((await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(ev)])).rows[0].r.outcome, 'duplicate');
      assert.equal((await eventOutcome(ctx, 'unk-1')).length, 1);
      // On a pending checkout: nothing is activated and the checkout stays pending.
      const c2 = await checkout(ctx, 'player.b', 'player_pro');
      assert.equal((await notify(ctx, { m_payment_id: c2.checkout_id, token: 'tok-unk-2', payment_status: '', amount_cents: 4900 })).outcome, 'rejected_status');
      assert.equal((await ent(ctx, 'player.b')).player_premium, false);
      const chk = await ctx.priv(d => d.query('select status, provider_subscription_id from public.billing_checkouts where id = $1', [c2.checkout_id]));
      assert.deepEqual(chk.rows[0], { status: 'pending', provider_subscription_id: null });
    });
  });

  test('PENDING is ignored: it cannot activate or renew, and does not block the later COMPLETE', async () => {
    await inTx(db, async ctx => {
      // A pending checkout: PENDING with a token and the right amount grants nothing.
      const c = await checkout(ctx, 'player.a', 'player_pro');
      const pending = { event_key: 'pend-1:PENDING', pf_payment_id: 'pend-1', payment_status: 'PENDING', m_payment_id: c.checkout_id, token: 'tok-pend', amount_cents: c.amount_cents };
      assert.equal((await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(pending)])).rows[0].r.outcome, 'ignored');
      assert.equal((await ent(ctx, 'player.a')).player_premium, false);
      assert.equal(await subRow(ctx), undefined, 'no subscription row is created');
      // The same payment completing afterwards still activates.
      const complete = { ...pending, event_key: 'pend-1:COMPLETE', payment_status: 'COMPLETE' };
      assert.equal((await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(complete)])).rows[0].r.outcome, 'activated');
      assert.equal((await ent(ctx, 'player.a')).player_premium, true);
      // A lapsed subscription: PENDING on its token does not renew it.
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '10 days'");
      const before = await subRow(ctx);
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token: 'tok-pend', payment_status: 'PENDING', amount_cents: 4900 })).outcome, 'ignored');
      assert.deepEqual(await subRow(ctx), before);
      const st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'expired');
      assert.equal(st.entitlements.player_premium, false);
    });
  });

  test('CANCELLED after the period end grants no grace: access ends at once', async () => {
    await inTx(db, async ctx => {
      // During the missed-renewal window (renewal_due, still usable)...
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '2 days'");
      assert.equal((await ent(ctx, 'player.a')).player_premium, true);
      const end = (await subRow(ctx)).current_period_end;
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'CANCELLED', amount_cents: null })).outcome, 'cancelled');
      const row = await subRow(ctx);
      assert.deepEqual([row.status, row.grace_until, row.current_period_end], ['cancelled', null, end]);
      let st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'expired');
      assert.equal(st.entitlements.player_premium, false);
    });
    await inTx(db, async ctx => {
      // ...and during a failed-payment grace (past_due): the grace is not kept.
      const { checkout: c, token } = await subscribe(ctx, 'player.a', 'player_pro');
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '1 day'");
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'FAILED' })).outcome, 'payment_failed');
      assert.equal((await ent(ctx, 'player.a')).player_premium, true);
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'CANCELLED', amount_cents: null })).outcome, 'cancelled');
      const st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].effective_status, 'expired');
      assert.equal(st.entitlements.player_premium, false);
      // A later FAILED cannot bring it back either.
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'FAILED' })).outcome, 'payment_failed');
      assert.equal((await ent(ctx, 'player.a')).player_premium, false);
    });
  });

  test('user cancellation through the server marks the plan cancelled (token must match)', async () => {
    await inTx(db, async ctx => {
      const { token } = await subscribe(ctx, 'player.a', 'player_pro');
      const uid = await userId(db, 'player.a');
      await assert.rejects(svc(ctx, "select public.billing_mark_cancelled($1, 'player', 'wrong-token')", [uid]), /not found/);
      await svc(ctx, "select public.billing_mark_cancelled($1, 'player', $2)", [uid, token]);
      const st = await status(ctx, 'player.a');
      assert.equal(st.subscriptions[0].status, 'cancelled');
      assert.equal(st.entitlements.player_premium, true);
      assert.ok(st.history.some(h => h.outcome === 'cancelled_by_user'));
    });
  });

  test('upgrade: a new paid checkout replaces the plan and returns the old token for cancelling', async () => {
    await inTx(db, async ctx => {
      const old = await subscribe(ctx, 'organiser', 'organiser_pro');
      // Same or cheaper plans cannot be bought as a new checkout.
      await assert.rejects(checkout(ctx, 'organiser', 'organiser_pro'), /already on this plan/);
      const c = await checkout(ctx, 'organiser', 'club');
      const r = await notify(ctx, { m_payment_id: c.checkout_id, token: 'tok-club', amount_cents: 39900 });
      assert.equal(r.outcome, 'activated');
      assert.equal(r.cancel_token, old.token);
      const e = await ent(ctx, 'organiser');
      assert.equal(e.organiser_plan, 'club');
      assert.equal(e.league_limit, null);
      // A late renewal on the replaced subscription is flagged and cancelled again.
      const late = await notify(ctx, { m_payment_id: old.checkout.checkout_id, token: old.token, amount_cents: 14900 });
      assert.equal(late.outcome, 'superseded_payment');
      assert.equal(late.cancel_token, old.token);
      assert.equal((await ent(ctx, 'organiser')).organiser_plan, 'club');
    });
  });

  test('downgrade is scheduled and applied by the next renewal at the new amount', async () => {
    await inTx(db, async ctx => {
      const { checkout: c, token } = await subscribe(ctx, 'organiser', 'club');
      await assert.rejects(checkout(ctx, 'organiser', 'organiser_pro', 'monthly', 1), /cheaper plan/);
      const uid = await userId(db, 'organiser');
      await assert.rejects(svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'club', 1)", [uid]), /between 0 and 0/);
      const ch = (await svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'organiser_pro', 1) r", [uid])).rows[0].r;
      assert.equal(ch.outcome, 'scheduled');
      assert.equal(ch.amount_cents, 24900);
      assert.equal(ch.token, token);
      assert.equal((await ent(ctx, 'organiser')).organiser_plan, 'club', 'unchanged until the next billing date');
      // Upgrades cannot be scheduled.
      await assert.rejects(svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'organiser_pro', 20)", [uid]), /upgrade/);
      // PayFast charges the new amount at renewal.
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: 24900 })).outcome, 'renewed');
      const e = await ent(ctx, 'organiser');
      assert.equal(e.organiser_plan, 'organiser_pro');
      assert.equal(e.league_limit, 4);
      const sub = (await status(ctx, 'organiser')).subscriptions[0];
      assert.equal(sub.scheduled_plan, null);
      assert.equal(sub.amount_cents, 24900);
    });
  });

  test('a renewal still charged at the old amount keeps the scheduled change for a later renewal', async () => {
    await inTx(db, async ctx => {
      const { checkout: c, token } = await subscribe(ctx, 'organiser', 'club');
      const uid = await userId(db, 'organiser');
      await svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'organiser_pro', 0)", [uid]);
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: 39900 })).outcome, 'renewed');
      let sub = (await status(ctx, 'organiser')).subscriptions[0];
      assert.deepEqual([sub.plan, sub.amount_cents, sub.scheduled_plan, sub.scheduled_amount_cents], ['club', 39900, 'organiser_pro', 14900]);
      assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: 14900 })).outcome, 'renewed');
      sub = (await status(ctx, 'organiser')).subscriptions[0];
      assert.deepEqual([sub.plan, sub.amount_cents, sub.scheduled_plan], ['organiser_pro', 14900, null]);
    });
  });

  test('a recurring notification without m_payment_id is matched by its token only', async () => {
    await inTx(db, async ctx => {
      const { token } = await subscribe(ctx, 'player.a', 'player_pro');
      assert.equal((await notify(ctx, { token, amount_cents: 4900 })).outcome, 'renewed');
      assert.equal((await notify(ctx, { m_payment_id: '', token, amount_cents: 4900 })).outcome, 'renewed');
      assert.equal((await notify(ctx, { token: 'tok-unknown-123', amount_cents: 4900 })).outcome, 'rejected_unknown_checkout');
      assert.equal((await notify(ctx, { amount_cents: 4900 })).outcome, 'rejected_unknown_checkout');
      assert.equal((await notify(ctx, { token, payment_status: 'CANCELLED' })).outcome, 'cancelled');
    });
  });

  test('billing_get_subscription returns the scheduled change in full (server restore needs it)', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'organiser', 'organiser_pro', { extra: 2 });
      const uid = await userId(db, 'organiser');
      await svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'organiser_pro', 1)", [uid]);
      const s = (await svc(ctx, "select public.billing_get_subscription($1, 'organiser') r", [uid])).rows[0].r;
      assert.deepEqual([s.scheduled_plan, s.scheduled_additional_leagues, s.scheduled_amount_cents], ['organiser_pro', 1, 24900]);
    });
  });

  test('choosing the current plan clears a scheduled change', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'organiser', 'club');
      const uid = await userId(db, 'organiser');
      await svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'organiser_pro', 0)", [uid]);
      const r = (await svc(ctx, "select public.billing_schedule_change($1, 'organiser', 'club', 0) r", [uid])).rows[0].r;
      assert.equal(r.outcome, 'schedule_cleared');
      assert.equal(r.amount_cents, 39900);
      assert.equal((await status(ctx, 'organiser')).subscriptions[0].scheduled_plan, null);
    });
  });

  test('billing_events is append-only', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'player.a', 'player_pro');
      await assert.rejects(ctx.priv(d => d.query("update public.billing_events set outcome = 'x'")), /append-only/);
      await assert.rejects(ctx.priv(d => d.query('delete from public.billing_events')), /append-only/);
      await assert.rejects(ctx.asRole('service_role', d => d.query('delete from public.billing_events')), /permission denied|append-only/);
    });
  });
});

describe('entitlement enforcement in create_league', () => {
  test('free users may own one league; the second is refused', async () => {
    await inTx(db, async ctx => {
      const r = await createLeague(ctx, 'organiser', 'Free League');
      assert.equal(r.rows.length, 1);
      await assert.rejects(createLeague(ctx, 'organiser', 'Second League'), /allows 1 league\(s\) and you already own 1/);
      await assert.rejects(createLeague(ctx, 'owner', 'Owner Second'), /Upgrade your plan/);
    });
  });

  test('Organiser plan: 3 leagues, plus paid extra leagues', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'owner', 'organiser_pro');
      await createLeague(ctx, 'owner', 'Two');
      await createLeague(ctx, 'owner', 'Three');
      await assert.rejects(createLeague(ctx, 'owner', 'Four'), /allows 3 league\(s\) and you already own 3/);
    });
    await inTx(db, async ctx => {
      await subscribe(ctx, 'owner', 'organiser_pro', { extra: 1 });
      for (const n of ['Two', 'Three', 'Four']) await createLeague(ctx, 'owner', n);
      await assert.rejects(createLeague(ctx, 'owner', 'Five'), /allows 4 league/);
      const e = await ent(ctx, 'owner');
      assert.deepEqual([e.league_limit, e.owned_leagues, e.can_create_league], [4, 4, false]);
    });
  });

  test('Club: unlimited leagues', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'owner', 'club');
      for (let i = 0; i < 8; i++) await createLeague(ctx, 'owner', `Club League ${i}`);
      assert.equal((await ent(ctx, 'owner')).owned_leagues, 9);
    });
  });

  test('expired or cancelled-and-ended plans fall back to the free allowance; existing leagues are kept', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'owner', 'organiser_pro');
      await createLeague(ctx, 'owner', 'Two');
      await age(ctx, 'owner', 'organiser', "status = 'cancelled', current_period_end = now() - interval '1 day'");
      await assert.rejects(createLeague(ctx, 'owner', 'Three'), /allows 1 league\(s\) and you already own 2/);
      const owned = (await rpcAs(ctx, 'owner', 'select count(*)::int n from public.leagues where user_id = auth.uid()')).rows[0].n;
      assert.equal(owned, 2, 'nothing is taken away');
    });
  });

  test('Player Premium does not raise the league allowance', async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'owner', 'player_pro');
      await assert.rejects(createLeague(ctx, 'owner', 'Two'), /allows 1 league/);
    });
  });

  test("a user cannot use someone else's plan, and cannot fake ownership to dodge the limit", async () => {
    await inTx(db, async ctx => {
      await subscribe(ctx, 'outsider', 'club');
      await assert.rejects(createLeague(ctx, 'owner', 'Two'), /allows 1 league/);
      const lid = await leagueId(db, 'seed:A:league');
      const other = await userId(db, 'player.b');
      await assert.rejects(rpcAs(ctx, 'owner', 'update public.leagues set user_id = $1 where id = $2', [other, lid]), /row-level security|violates/);
    });
  });
});

describe('Player Premium insights (server-enforced)', () => {
  test('free users are refused; premium members get insights for players in their league only', async () => {
    await inTx(db, async ctx => {
      const pid = (await ctx.priv(d => d.query("select id from public.players where name = 'Test Player B'"))).rows[0].id;
      const outsiderPid = (await ctx.priv(d => d.query("select id from public.players where name = 'Test Outsider Player 01'"))).rows[0].id;
      await assert.rejects(rpcAs(ctx, 'player.a', 'select public.get_player_insights($1)', [pid]), /Player Premium is required/);
      await subscribe(ctx, 'player.a', 'player_pro');
      const x = (await rpcAs(ctx, 'player.a', 'select public.get_player_insights($1) x', [pid])).rows[0].x;
      assert.equal(x.player_id, pid);
      for (const k of ['golden_breaks', 'pots_made', 'shots_taken', 'head_to_head', 'recent_1v1']) assert.ok(k in x, k);
      assert.equal('email' in x, false);
      await assert.rejects(rpcAs(ctx, 'player.a', 'select public.get_player_insights($1)', [outsiderPid]), /Player not found/);
      await age(ctx, 'player.a', 'player', "current_period_end = now() - interval '30 days'");
      await assert.rejects(rpcAs(ctx, 'player.a', 'select public.get_player_insights($1)', [pid]), /Player Premium is required/);
    });
  });
});

describe('0012 migration safety', () => {
  test('aborts when applied twice or before 0003', async () => {
    const msg = await expectAbort(db, MIGRATION_0012);
    assert.match(msg, /already been applied/);
    const early = await buildDb({ migrations: HARDENING });
    assert.match(await expectAbort(early, MIGRATION_0012), /0003/);
  });

  test('recommended Live order works: 0007–0009, 0001–0005, 0012, then 0010 and 0011', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0012, MIGRATION_0010, MIGRATION_0011] });
    const full = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012] });
    assert.deepEqual(await privilegeSnapshot(d), await privilegeSnapshot(full));
  });

  test('current Staging order works: 0001–0005, 0007–0009, 0010, 0011, then 0012 (same changes as on Live)', async () => {
    // Staging applied 0002–0005 before 0009, so it differs from the Live
    // order by one pre-existing grant set (result_audit_log_id_seq). 0012 must
    // make exactly the same privilege changes on both.
    const delta = async migrations => {
      const d = await buildDb({ migrations });
      const before = await privilegeSnapshot(d);
      await d.exec(MIGRATION_0012);
      const after = await privilegeSnapshot(d);
      return { d, before, added: after.filter(x => !before.includes(x)), removed: before.filter(x => !after.includes(x)) };
    };
    const { d: staging, before: stagingBefore, ...stagingDelta } = await delta([...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011]);
    const { d: _live, before: _lb, ...liveDelta } = await delta([...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011]);
    assert.deepEqual(stagingDelta, liveDelta);
    // The rollback restores Staging exactly (then 0012 can be applied again).
    await staging.exec(DOWN_0012);
    assert.deepEqual(await privilegeSnapshot(staging), stagingBefore);
    await staging.exec(MIGRATION_0012);
    assert.ok(stagingDelta.removed.includes('table public.subscriptions anon TRUNCATE grantable=false') ||
              stagingDelta.removed.some(x => x.startsWith('table public.subscriptions anon')), 'H2 fixed on Staging too');
    // The current frontend's calls on that database.
    await inTx(staging, async ctx => {
      await createLeague(ctx, 'organiser', 'Staging League');
      await rpcAs(ctx, 'player.a', 'select public.billing_catalog()');
      await rpcAs(ctx, 'player.a', 'select public.my_billing_status()');
      await rpcAs(ctx, 'organiser', 'select id, plan, status from public.subscriptions where user_id = auth.uid()');
    });
  });

  test('the 5746dea frontend calls still work right after 0012 (before 0010)', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0012] });
    await inTx(d, async ctx => {
      // Old app: select('*') on subscriptions and players; create_league.
      await rpcAs(ctx, 'owner', 'select * from public.subscriptions where user_id = auth.uid()');
      await rpcAs(ctx, 'owner', 'select * from public.players limit 1');
      await createLeague(ctx, 'organiser', 'Old App League');
    });
  });

  test('keeps existing subscriptions rows unchanged', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011] });
    await d.query(`insert into public.subscriptions (user_id, subscription_type, plan, status, amount_cents)
                   select id, 'player', 'player_pro', 'active', 4900 from auth.users where email = 'player.b@rackstats.test'`);
    const before = (await d.query('select id, user_id, plan, status, amount_cents, created_at from public.subscriptions')).rows;
    await d.exec(MIGRATION_0012);
    const after = (await d.query('select id, user_id, plan, status, amount_cents, created_at from public.subscriptions')).rows;
    assert.deepEqual(after, before);
    // A row with no period end is a manual grant: entitled.
    await inTx(d, async ctx => assert.equal((await ent(ctx, 'player.b')).player_premium, true));
  });

  test('the 7c9221d frontend calls still work after 0012 (create_league, subscriptions select)', async () => {
    await inTx(db, async ctx => {
      const r = await createLeague(ctx, 'organiser', 'Compat League');
      assert.deepEqual(Object.keys(r.rows[0]).sort(), ['id', 'invite_code', 'name', 'season']);
      await rpcAs(ctx, 'organiser', 'select * from public.subscriptions where user_id = auth.uid()');
    });
  });

  test('rollback restores the exact previous privileges and create_league; refuses after real activity', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011] });
    const snap = await privilegeSnapshot(d);
    const src = async () => (await d.query("select md5(prosrc) m from pg_proc where oid = 'public.create_league(text,text)'::regprocedure")).rows[0].m;
    const f0 = await src();
    await d.exec(MIGRATION_0012);
    await d.exec(DOWN_0012);
    assert.deepEqual(await privilegeSnapshot(d), snap);
    assert.equal(await src(), f0);
    await d.exec(MIGRATION_0012);
    await d.query(`insert into public.billing_events (provider, event_key, kind, outcome) values ('payfast', 'k', 'notification', 'activated')`);
    assert.match(await expectAbort(d, DOWN_0012), /billing_events has rows/);
  });
});
