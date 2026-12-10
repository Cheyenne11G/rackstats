// Migration 0019: competition audit log hardening. service_role may only read
// public.competition_events (0017 left it the inherited ALL), and TRUNCATE is
// blocked like the other audit logs. Nothing else changes.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot, LIVE_SEQUENCE, MIGRATION_0019, DOWN_0019, DOWN_0017,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016,
  MIGRATION_0017, MIGRATION_0018
} from '../helpers/db.js';
import { seedIds } from '../helpers/results.js';
import { generate } from '../../src/competitions.js';

// The database just before 0019 in the approved order: 0017 applied, 0018 not yet (0017 → 0019 → 0018).
const BEFORE = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015,
  MIGRATION_0016, MIGRATION_0017];
const svc = (ctx, sql, params = []) => ctx.asRole('service_role', d => d.query(sql, params));
const refused = (p, re) => assert.rejects(p, e => { assert.match(e.message, re); return true; });
const eventCount = ctx => ctx.priv(async d => (await d.query('select count(*)::int n from public.competition_events')).rows[0].n);
async function logSomething(ctx, s) {
  const d = generate('round_robin', [s.p.a, s.p.b, s.p.organiser]);
  return ctx.as('owner', async q => (await q.query(
    'select public.competition_save_draft($1, null, null, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb) r',
    [s.la, 'Audit Cup', 'round_robin', 'player', JSON.stringify({ raceTo: 5 }), JSON.stringify(d.entries), JSON.stringify(d.matches)])).rows[0].r);
}

describe('0019 before and after', () => {
  test('before 0019 service_role inherited ALL and could TRUNCATE the audit log (the gap)', async () => {
    const db = await buildDb({ migrations: BEFORE });
    const s = await seedIds(db);
    assert.equal((await db.query("select has_table_privilege('service_role', 'public.competition_events', 'INSERT,UPDATE,DELETE,TRUNCATE') r")).rows[0].r, true);
    await inTx(db, async ctx => {
      await logSomething(ctx, s);
      assert.equal(await eventCount(ctx), 1);
      await svc(ctx, 'truncate public.competition_events');
      assert.equal(await eventCount(ctx), 0, 'audit history wiped');
    });
  });
});

describe('0019 competition_events hardening', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('service_role keeps SELECT only: no INSERT, UPDATE, DELETE or TRUNCATE', async () => {
    await inTx(db, async ctx => {
      await logSomething(ctx, s);
      const rows = (await svc(ctx, 'select action from public.competition_events')).rows;
      assert.deepEqual(rows.map(r => r.action), ['draft_saved'], 'SELECT works');
      await refused(svc(ctx, "insert into public.competition_events (league_id, action) values ($1, 'forged')", [s.la]), /permission denied/);
      await refused(svc(ctx, "update public.competition_events set action = 'changed'"), /permission denied/);
      await refused(svc(ctx, 'delete from public.competition_events'), /permission denied/);
      await refused(svc(ctx, 'truncate public.competition_events'), /permission denied/);
      assert.equal(await eventCount(ctx), 1);
      const p = (await ctx.priv(d => d.query(`select
          has_table_privilege('service_role', 'public.competition_events', 'SELECT') sel,
          has_table_privilege('service_role', 'public.competition_events', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') other`))).rows[0];
      assert.deepEqual(p, { sel: true, other: false });
    });
  });

  test('append-only holds even for the table owner: UPDATE, DELETE and TRUNCATE are refused', async () => {
    await inTx(db, async ctx => {
      await logSomething(ctx, s);
      await refused(ctx.priv(d => d.query("update public.competition_events set action = 'x'")), /append-only/);
      await refused(ctx.priv(d => d.query('delete from public.competition_events')), /append-only/);
      await refused(ctx.priv(d => d.query('truncate public.competition_events')), /append-only/);
      assert.equal(await eventCount(ctx), 1);
      const trg = (await ctx.priv(d => d.query(`select tgname, tgtype & 32 > 0 as is_truncate from pg_trigger
          where tgrelid = 'public.competition_events'::regclass and not tgisinternal order by tgname`))).rows;
      assert.deepEqual(trg, [{ tgname: 'competition_events_no_truncate', is_truncate: true }, { tgname: 'competition_events_no_update', is_truncate: false }]);
    });
  });

  test('competition logging and the normal workflow still work', async () => {
    await inTx(db, async ctx => {
      const r = await logSomething(ctx, s);
      const pub = await ctx.as('organiser', async q => (await q.query('select public.competition_publish($1, $2) r', [r.id, r.version])).rows[0].r);
      assert.equal(pub.fixtures_created, 3);
      const history = await ctx.as('owner', async q => (await q.query('select public.competition_history($1) r', [s.la])).rows[0].r);
      assert.deepEqual(history.map(h => h.action), ['published', 'draft_saved']);
      assert.equal(await eventCount(ctx), 2);
      // Members still cannot read the audit log directly.
      await refused(ctx.as('player.a', q => q.query('select * from public.competition_events')), /permission denied/);
    });
  });
});

describe('0019 migration', () => {
  test('changes only service_role on competition_events; other tables and the sequence are untouched', async () => {
    const d = await buildDb({ migrations: BEFORE });
    const before = await privilegeSnapshot(d);
    await d.exec(MIGRATION_0019);
    const after = await privilegeSnapshot(d);
    const removed = before.filter(x => !after.includes(x));
    const added = after.filter(x => !before.includes(x));
    assert.deepEqual(added, []);
    assert.ok(removed.length >= 6, removed.join('\n'));
    for (const r of removed) assert.match(r, /^table public\.competition_events service_role (INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN) /);
    assert.ok(after.includes('table public.competition_events service_role SELECT grantable=false'));
    // The other competition tables keep service_role ALL and members' reads.
    for (const t of ['competitions', 'competition_entries', 'competition_matches']) {
      assert.deepEqual(before.filter(x => x.startsWith(`table public.${t} `)), after.filter(x => x.startsWith(`table public.${t} `)), t);
    }
  });

  test('rollback restores the pre-0019 permissions exactly and removes the trigger; both are re-runnable', async () => {
    const d = await buildDb({ migrations: BEFORE });
    const before = await privilegeSnapshot(d);
    await d.exec(MIGRATION_0019);
    const after = await privilegeSnapshot(d);
    await d.exec(DOWN_0019);
    assert.deepEqual(await privilegeSnapshot(d), before);
    const trg = async () => (await d.query("select count(*)::int n from pg_trigger where tgname = 'competition_events_no_truncate'")).rows[0].n;
    assert.equal(await trg(), 0);
    await d.exec(DOWN_0019);  // re-runnable
    assert.deepEqual(await privilegeSnapshot(d), before);
    await d.exec(MIGRATION_0019);
    assert.deepEqual(await privilegeSnapshot(d), after);
    assert.equal(await trg(), 1);
    // 0017_down still works with 0019 applied (dropping the table removes the trigger).
    await d.exec(DOWN_0019);
    await d.exec('begin; delete from public.competitions; commit;');
    await d.exec(DOWN_0017);
    assert.equal((await d.query("select to_regclass('public.competition_events') r")).rows[0].r, null);
  });

  test('approved order 0017 → 0019 → 0018 is the Live sequence, and 0018 applies cleanly after 0019', async () => {
    const i17 = LIVE_SEQUENCE.indexOf(MIGRATION_0017);
    assert.deepEqual([LIVE_SEQUENCE.indexOf(MIGRATION_0019), LIVE_SEQUENCE.indexOf(MIGRATION_0018)], [i17 + 1, i17 + 2]);
    assert.ok(LIVE_SEQUENCE.indexOf(MIGRATION_0018) < LIVE_SEQUENCE.length - 1 && LIVE_SEQUENCE.at(-1) !== MIGRATION_0019, 'later migrations (0020) follow 0018');
    const d = await buildDb({ migrations: [...BEFORE, MIGRATION_0019, MIGRATION_0018] });
    const p = (await d.query(`select has_table_privilege('service_role', 'public.competition_events', 'SELECT') r,
        has_table_privilege('service_role', 'public.competition_events', 'INSERT,UPDATE,DELETE,TRUNCATE') w,
        to_regclass('public.league_documents') is not null docs`)).rows[0];
    assert.deepEqual(p, { r: true, w: false, docs: true });
  });

  test('safety checks: refuses to run twice, without 0017, or with the append-only trigger missing', async () => {
    const d = await buildDb({ migrations: [...BEFORE, MIGRATION_0019] });
    assert.match(await expectAbort(d, MIGRATION_0019), /already exists/);
    const bare = await buildDb({ migrations: [...HARDENING, ...RESULTS] });
    assert.match(await expectAbort(bare, MIGRATION_0019), /0017 is not applied/);
    assert.match(await expectAbort(bare, DOWN_0019), /not found/);
    const noTrigger = await buildDb({ migrations: BEFORE });
    await noTrigger.exec('drop trigger competition_events_no_update on public.competition_events');
    assert.match(await expectAbort(noTrigger, MIGRATION_0019), /append-only trigger .* is missing/);
  });
});
