// Migration 0014: the grace period after a PayFast FAILED notification runs
// from the paid-through date (period end), never from when the notice
// arrived. Inside one test transaction now() is fixed, so boundaries are exact.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, userId, expectAbort, privilegeSnapshot,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013,
  MIGRATION_0014, DOWN_0014, LIVE_SEQUENCE
} from '../helpers/db.js';

const rpcAs = (ctx, user, sql, params = []) => ctx.as(user, d => d.query(sql, params));
const svc = (ctx, sql, params = []) => ctx.asRole('service_role', d => d.query(sql, params));

let seq = 0;
async function notify(ctx, ev) {
  const id = ev.pf_payment_id ?? `g${++seq}`;
  const event = { event_key: `${id}:${ev.payment_status ?? 'COMPLETE'}`, payment_status: 'COMPLETE', pf_payment_id: id, ...ev };
  return (await svc(ctx, 'select public.billing_apply_payfast_event($1::jsonb) r', [JSON.stringify(event)])).rows[0].r;
}
async function subscribe(ctx, user = 'player.a') {
  const c = (await rpcAs(ctx, user, "select * from public.billing_create_checkout('player_pro', 'monthly', 0)")).rows[0];
  const token = `tok-grace-${++seq}`;
  assert.equal((await notify(ctx, { m_payment_id: c.checkout_id, token, amount_cents: c.amount_cents })).outcome, 'activated');
  return { c, token, fail: (extra = {}) => notify(ctx, { m_payment_id: c.checkout_id, token, payment_status: 'FAILED', ...extra }) };
}
// Sets columns of player.a's Player subscription (SQL expressions, evaluated at the fixed now()).
const setSub = (ctx, sql) => ctx.priv(async d => d.query(
  `update public.subscriptions set ${sql} where user_id = $1 and subscription_type = 'player'`, [await userId(d, 'player.a')]));
// Evaluates a boolean SQL expression over player.a's Player subscription row.
const subIs = (ctx, expr) => ctx.priv(async d => (await d.query(
  `select (${expr}) as ok from public.subscriptions where user_id = $1 and subscription_type = 'player'`,
  [await userId(d, 'player.a')])).rows[0].ok);
async function state(ctx) {
  const s = (await rpcAs(ctx, 'player.a', 'select public.my_billing_status() s')).rows[0].s;
  return { effective: s.subscriptions[0].effective_status, entitled: s.entitlements.player_premium };
}

describe('0014: grace after a failed payment runs from the period end', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); });

  test('failure before the period end: grace = period end + 7 days, still usable', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() + interval '3 days'");
      assert.equal((await s.fail()).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "status = 'past_due' and grace_until = current_period_end + interval '7 days'"), true);
      assert.deepEqual(await state(ctx), { effective: 'past_due', entitled: true });
    });
  });

  test('failure on the period-end date: grace = period end + 7 days', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, 'current_period_end = now()');
      assert.equal((await s.fail()).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "grace_until = now() + interval '7 days'"), true);
      assert.deepEqual(await state(ctx), { effective: 'past_due', entitled: true });
    });
  });

  test('failure 4 days after the period end: 3 days of grace left, not 7', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '4 days'");
      assert.deepEqual(await state(ctx), { effective: 'renewal_due', entitled: true });
      assert.equal((await s.fail()).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "grace_until = now() + interval '3 days'"), true);
      assert.deepEqual(await state(ctx), { effective: 'past_due', entitled: true });
    });
  });

  test('failure after the plan has already expired does not restore access', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '10 days'");
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
      assert.equal((await s.fail()).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "grace_until = now() - interval '3 days'"), true);
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
    });
  });

  test('failure after a past_due grace has expired does not restore access', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '8 days'");
      await s.fail();
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
      await setSub(ctx, "current_period_end = now() - interval '20 days', grace_until = now() - interval '13 days'");
      assert.equal((await s.fail()).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "grace_until = now() - interval '13 days'"), true);
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
    });
  });

  test('repeated failures with different PayFast payment IDs never extend grace; a replay is a duplicate', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '1 day'");
      assert.equal((await s.fail({ pf_payment_id: 'fail-1' })).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "grace_until = now() + interval '6 days'"), true);
      // PayFast retries later charges; a later period end must not move grace either.
      await setSub(ctx, "current_period_end = now() + interval '30 days'");
      assert.equal((await s.fail({ pf_payment_id: 'fail-2' })).outcome, 'payment_failed');
      assert.equal((await s.fail({ pf_payment_id: 'fail-3' })).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "grace_until = now() + interval '6 days'"), true);
      assert.equal((await s.fail({ pf_payment_id: 'fail-1' })).outcome, 'duplicate');
      const n = await ctx.priv(async d => (await d.query(
        "select count(*)::int n from public.billing_events where provider_payment_id in ('fail-1', 'fail-2', 'fail-3')")).rows[0].n);
      assert.equal(n, 3);
    });
  });

  test('exact grace boundary: usable until period end + 7 days, expired at that instant', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '7 days' + interval '1 second'");
      await s.fail();
      assert.equal(await subIs(ctx, "grace_until = now() + interval '1 second'"), true);
      assert.deepEqual(await state(ctx), { effective: 'past_due', entitled: true });
    });
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '7 days'");
      await s.fail();
      assert.equal(await subIs(ctx, 'grace_until = now()'), true);
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
    });
    // Same boundary without any failure notice (missed renewal).
    await inTx(db, async ctx => {
      await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '7 days' + interval '1 second'");
      assert.deepEqual(await state(ctx), { effective: 'renewal_due', entitled: true });
      await setSub(ctx, "current_period_end = now() - interval '7 days'");
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
    });
  });

  test('a successful payment after a failure still restores the plan and clears grace', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "current_period_end = now() - interval '2 days'");
      await s.fail();
      assert.equal((await notify(ctx, { m_payment_id: s.c.checkout_id, token: s.token, amount_cents: 4900 })).outcome, 'renewed');
      assert.equal(await subIs(ctx, "status = 'active' and grace_until is null"), true);
      assert.deepEqual(await state(ctx), { effective: 'active', entitled: true });
    });
  });

  test('a failure on a cancelled plan keeps it cancelled and grants nothing extra', async () => {
    await inTx(db, async ctx => {
      const s = await subscribe(ctx);
      await setSub(ctx, "status = 'cancelled', cancel_at_period_end = true, current_period_end = now() - interval '1 day'");
      assert.equal((await s.fail()).outcome, 'payment_failed');
      assert.equal(await subIs(ctx, "status = 'cancelled'"), true);
      assert.deepEqual(await state(ctx), { effective: 'expired', entitled: false });
    });
  });
});

describe('0014 migration and rollback', () => {
  const STAGING = [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011, MIGRATION_0013, MIGRATION_0012];
  const fnSrc = async d => (await d.query(
    "select prosrc from pg_proc where oid = 'public.billing_apply_payfast_event(jsonb)'::regprocedure")).rows[0].prosrc;
  const lateFailureGrace = async d => inTx(d, async ctx => {
    const s = await subscribe(ctx);
    await setSub(ctx, "current_period_end = now() - interval '4 days'");
    await s.fail();
    return subIs(ctx, "grace_until = now() + interval '3 days'");
  });

  test('on the Staging order: fixes the bug, changes no privilege, only the grace line differs, re-runnable', async () => {
    const d = await buildDb({ migrations: STAGING });
    assert.equal(await lateFailureGrace(d), false, 'the 0012 bug is present before 0014');
    const snap = await privilegeSnapshot(d);
    const src0012 = await fnSrc(d);
    await d.exec(MIGRATION_0014);
    assert.equal(await lateFailureGrace(d), true);
    assert.deepEqual(await privilegeSnapshot(d), snap);
    const diff = (a, b) => a.split('\n').filter(l => !b.split('\n').includes(l)).map(l => l.trim());
    assert.deepEqual(diff(src0012, await fnSrc(d)),
      ['grace_until = coalesce(s.grace_until, greatest(now(), coalesce(s.current_period_end, now())) + make_interval(days => v_grace)),']);
    assert.deepEqual(diff(await fnSrc(d), src0012).filter(l => !l.startsWith('--')),
      ['grace_until = coalesce(s.grace_until, coalesce(s.current_period_end, now()) + make_interval(days => v_grace)),']);
    await d.exec(MIGRATION_0014);  // idempotent
    assert.equal(await lateFailureGrace(d), true);
    const ex = await d.query(`select has_function_privilege('anon', p, 'EXECUTE') a, has_function_privilege('authenticated', p, 'EXECUTE') u,
                                     has_function_privilege('service_role', p, 'EXECUTE') s
                                from (select 'public.billing_apply_payfast_event(jsonb)'::regprocedure p) x`);
    assert.deepEqual(ex.rows[0], { a: false, u: false, s: true });
  });

  test('the Live order gives the same privileges and function as the Staging order', async () => {
    const live = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014] });
    const staging = await buildDb({ migrations: [...STAGING, MIGRATION_0014] });
    assert.deepEqual(await privilegeSnapshot(staging), await privilegeSnapshot(live));
    assert.equal(await fnSrc(staging), await fnSrc(live));
  });

  test('guards: aborts without 0012, and if the function was changed by something else', async () => {
    const bare = await buildDb({ migrations: [...HARDENING, ...RESULTS] });
    assert.match(await expectAbort(bare, MIGRATION_0014), /migration 0012 is not applied/);
    assert.match(await expectAbort(bare, DOWN_0014), /migration 0012 is not applied/);
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0012] });
    const src = await fnSrc(d);
    await d.exec(`create or replace function public.billing_apply_payfast_event(p_event jsonb) returns jsonb
                  language plpgsql security definer set search_path to '' as $f$ begin return '{}'::jsonb; end $f$`);
    assert.match(await expectAbort(d, MIGRATION_0014), /differs from the 0012\/0014 versions/);
    assert.ok(src.length > 1000);
  });

  test('rollback restores 0012 exactly (function and privileges), then 0014 applies again', async () => {
    const d = await buildDb({ migrations: STAGING });
    const snap = await privilegeSnapshot(d);
    const src0012 = await fnSrc(d);
    await d.exec(MIGRATION_0014);
    await d.exec(DOWN_0014);
    assert.equal(await fnSrc(d), src0012);
    assert.deepEqual(await privilegeSnapshot(d), snap);
    assert.equal(await lateFailureGrace(d), false, 'rollback re-introduces the 0012 behaviour (documented)');
    await d.exec(DOWN_0014);  // re-runnable
    await d.exec(MIGRATION_0014);
    assert.equal(await lateFailureGrace(d), true);
  });
});
