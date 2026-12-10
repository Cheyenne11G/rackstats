// PROPOSED migration 0021: import history outlives its league, fixture or
// account (no foreign keys that would change or delete append-only rows).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, expectAbort, privilegeSnapshot, LIVE_SEQUENCE, MIGRATION_0021, DOWN_0021 } from '../helpers/db.js';
import { seedIds, newChallenge, addLinkedUser } from '../helpers/results.js';

const refused = (p, re) => assert.rejects(p, e => { assert.match(e.message, re); return true; });
const priv = async (ctx, sql, params = []) => (await ctx.priv(d => d.query(sql, params))).rows;
const AB = { home: 'Test Player A', away: 'Test Player B', date: '2026-01-15', home_score: 3, away_score: 1 };
const importAs = (ctx, who, league, kind, rows) => ctx.as(who, async d =>
  (await d.query('select public.import_apply($1, $2, $3, null, $4::jsonb, null) r', [league, kind, 'csv', JSON.stringify(rows)])).rows[0].r);
const history = async (ctx, league) => ({
  imports: (await priv(ctx, 'select count(*)::int n from public.league_imports where league_id = $1', [league]))[0].n,
  results: (await priv(ctx, 'select count(*)::int n from public.league_import_results where league_id = $1', [league]))[0].n,
  actions: (await priv(ctx, 'select count(*)::int n from public.league_import_result_actions where league_id = $1', [league]))[0].n
});

async function seeded(withRetention) {
  const db = await buildDb({ migrations: withRetention ? [...LIVE_SEQUENCE, MIGRATION_0021] : LIVE_SEQUENCE });
  return { db, s: await seedIds(db) };
}

describe('0021 import history retention (proposed)', () => {
  test('without 0021: a league with import history, or a matched fixture, cannot be deleted (the existing failure)', async () => {
    const { db, s } = await seeded(false);
    await inTx(db, async ctx => {
      await importAs(ctx, 'owner', s.la, 'teams', [{ name: 'History FC' }]);
      await refused(ctx.priv(d => d.query('delete from public.leagues where id = $1', [s.la])), /Import history is append-only/);
    });
    await inTx(db, async ctx => {
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-01-15T19:00:00Z' });
      await importAs(ctx, 'owner', s.la, 'results', [AB]);
      await refused(ctx.priv(d => d.query('delete from public.challenges where id = $1', [ch])), /append-only/);
    });
  });

  test('with 0021: the league is deleted; its import history and decisions stay unchanged and append-only, hidden from app users', async () => {
    const { db, s } = await seeded(true);
    await inTx(db, async ctx => {
      await importAs(ctx, 'owner', s.la, 'teams', [{ name: 'History FC' }]);
      await importAs(ctx, 'owner', s.la, 'results', [AB]);
      const id = (await priv(ctx, 'select id from public.league_import_results where league_id = $1', [s.la]))[0].id;
      await ctx.as('organiser', d => d.query("select public.organiser_dismiss_imported_result($1, 'Duplicate of an entered result')", [id]));
      const before = await history(ctx, s.la);
      const rows = await priv(ctx, 'select * from public.league_import_results where league_id = $1 order by id', [s.la]);
      await ctx.priv(d => d.query('delete from public.leagues where id = $1', [s.la]));
      assert.equal((await priv(ctx, 'select count(*)::int n from public.leagues where id = $1', [s.la]))[0].n, 0, 'league deleted');
      assert.deepEqual(await history(ctx, s.la), before, 'nothing deleted');
      assert.deepEqual(before, { imports: 2, results: 1, actions: 1 });
      assert.deepEqual(await priv(ctx, 'select * from public.league_import_results where league_id = $1 order by id', [s.la]), rows, 'nothing changed');
      assert.equal((await priv(ctx, "select count(*)::int n from public.result_audit_log where league_id = $1 and action = 'league_deleted'", [s.la]))[0].n, 1);
      for (const who of ['owner', 'organiser']) {
        assert.equal((await ctx.as(who, d => d.query('select id from public.league_import_results where league_id = $1', [s.la]))).rows.length, 0, who);
        assert.equal((await ctx.as(who, d => d.query('select id from public.league_imports where league_id = $1', [s.la]))).rows.length, 0, who);
      }
      await refused(ctx.priv(d => d.query('delete from public.league_imports where league_id = $1', [s.la])), /append-only/);
      await refused(ctx.priv(d => d.query('update public.league_import_results set home_score = 0')), /append-only/);
      await refused(ctx.priv(d => d.query('delete from public.league_import_result_actions')), /append-only/);
    });
  });

  test('with 0021: a matched fixture and an importing account can be deleted; the imported row keeps its values', async () => {
    const { db, s } = await seeded(true);
    await inTx(db, async ctx => {
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-01-15T19:00:00Z' });
      const { uid } = await addLinkedUser(ctx, 'imp.organiser', { league: s.la, role: 'organiser' });
      const r = await ctx.priv(async d => {
        await d.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
        await d.exec('set local role authenticated');
        return (await d.query("select public.import_apply($1, 'results', 'csv', null, $2::jsonb, null) r", [s.la, JSON.stringify([AB])])).rows[0].r;
      });
      const row = (await priv(ctx, 'select challenge_id from public.league_import_results where import_id = $1', [r.import_id]))[0];
      assert.equal(row.challenge_id, ch);
      await ctx.priv(d => d.query('delete from public.challenges where id = $1', [ch]));
      assert.equal((await priv(ctx, 'select challenge_id from public.league_import_results where import_id = $1', [r.import_id]))[0].challenge_id, ch, 'kept as recorded');
      await ctx.priv(d => d.query('delete from public.players where user_id = $1', [uid]));
      await ctx.priv(d => d.query('delete from auth.users where id = $1', [uid]));
      assert.equal((await priv(ctx, 'select created_by from public.league_imports where id = $1', [r.import_id]))[0].created_by, uid, 'kept as recorded');
    });
  });

  test('changes only the six foreign keys; rollback restores them exactly, refuses with orphaned history, and is re-runnable', async () => {
    const d = await buildDb({ migrations: LIVE_SEQUENCE });
    const fks = async () => (await d.query(`select string_agg(conname || ':' || pg_get_constraintdef(oid), ' | ' order by conname) c from pg_constraint
      where conrelid in ('public.league_imports'::regclass, 'public.league_import_results'::regclass)`)).rows[0].c;
    const snap = await privilegeSnapshot(d);
    const fk0 = await fks();
    await d.exec(MIGRATION_0021);
    assert.deepEqual(await privilegeSnapshot(d), snap, 'no privilege changes');
    assert.doesNotMatch(await fks(), /league_id_fkey|document_id_fkey|created_by_fkey|challenge_id_fkey|match_id_fkey/);
    assert.match(await fks(), /league_import_results_import_id_fkey/);
    assert.match(await expectAbort(d, MIGRATION_0021), /already removed/);
    await d.exec(DOWN_0021);
    assert.equal(await fks(), fk0, 'restored exactly');
    await d.exec(DOWN_0021);
    assert.equal(await fks(), fk0, 're-runnable');
    await d.exec(MIGRATION_0021);
    const s = await seedIds(d);
    await d.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: s.u.owner, role: 'authenticated' })]);
    await d.exec('set role authenticated');
    await d.query("select public.import_apply($1, 'teams', 'csv', null, '[{\"name\":\"X FC\"}]'::jsonb, null)", [s.la]);
    await d.exec('reset role');
    await d.query('delete from public.leagues where id = $1', [s.la]);
    assert.match(await expectAbort(d, DOWN_0021), /import history of a deleted league exists/);
  });
});
