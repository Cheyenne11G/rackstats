// Migration 0011 (players archive visibility: SELECT (archived_at) only) and
// its rollback. 0011 requires the Staging shape (0002's archive columns) and
// the exact privilege state left by 0010.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, leagueId, privilegeSnapshot, RESULTS, HARDENING,
  MIGRATION_0001, MIGRATION_0010, MIGRATION_0011, DOWN_0007, DOWN_0008, DOWN_0009, DOWN_0010, DOWN_0011
} from '../helpers/db.js';

const SELECT_0010 = ['id', 'league_id', 'name', 'team_id', 'rank', 'played', 'wins', 'losses', 'frames_won', 'frames_lost',
  'golden_breaks', 'run_out_bnf', 'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken', 'avatar', 'form'];
const SELECT_0011 = [...SELECT_0010, 'archived_at'];
const STATS = ['played', 'wins', 'losses', 'frames_won', 'frames_lost', 'golden_breaks', 'run_out_bnf', 'dry_breaks',
  'successful_breaks', 'pots_made', 'shots_taken'];
const INSERT_COLS = ['league_id', 'team_id', 'name', 'rank'];
const UPDATE_COLS = ['name', 'team_id', 'rank', ...STATS];
const PRIVATE = ['archived_by', 'archive_reason', 'email', 'user_id', 'created_at', 'legacy_id'];
const COLS = SELECT_0011.join(', ');
const sorted = a => [...a].sort();
const denied = /permission denied/;
const REASON = 'Left the league this season';

const STAGING = RESULTS;                                   // 0001–0005
const STAGING_HARDENED = [...RESULTS, ...HARDENING];       // 0001–0005 + 0007–0009 (current Staging)
const SHAPES = [['Staging shape', STAGING], ['Staging shape + hardening 0007–0009', STAGING_HARDENED]];

const effective = async (db, priv, role = 'authenticated') => (await db.query(`select a.attname::text c from pg_attribute a
  where a.attrelid = 'public.players'::regclass and a.attnum > 0 and not a.attisdropped
    and has_column_privilege($2, a.attrelid, a.attnum, $1) order by 1`, [priv, role])).rows.map(r => r.c);
const tablePriv = async (db, priv) => (await db.query(
  "select has_table_privilege('authenticated', 'public.players', $1) as ok", [priv])).rows[0].ok;
const columnAclCount = async db => (await db.query(`select count(*)::int n from pg_attribute a, aclexplode(a.attacl) x
  where a.attrelid = 'public.players'::regclass and a.attnum > 0`)).rows[0].n;
const playerId = async (ctx, tag) => (await ctx.priv(d => d.query('select id from public.players where legacy_id = $1', [tag]))).rows[0].id;

for (const [shape, migs] of SHAPES) {
  describe(`0011 on ${shape} + 0010`, () => {
    test('adds exactly SELECT (archived_at) for authenticated; 19 SELECT / 4 INSERT / 14 UPDATE; nothing else changes', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010] });
      const before = await privilegeSnapshot(db);
      await db.exec(MIGRATION_0011);
      const after = await privilegeSnapshot(db);
      assert.deepEqual(before.filter(x => !after.includes(x)), []);
      assert.deepEqual(after.filter(x => !before.includes(x)), ['column players.archived_at authenticated SELECT']);
      assert.deepEqual(await effective(db, 'SELECT'), sorted(SELECT_0011));
      assert.equal((await effective(db, 'SELECT')).length, 19);
      assert.deepEqual(await effective(db, 'INSERT'), sorted(INSERT_COLS));
      assert.deepEqual(await effective(db, 'UPDATE'), sorted(UPDATE_COLS));
      for (const p of ['SELECT', 'INSERT', 'UPDATE']) assert.equal(await tablePriv(db, p), false, `table-level ${p}`);
      assert.equal(await columnAclCount(db), 37);
      for (const c of PRIVATE) assert.ok(!(await effective(db, 'SELECT')).includes(c), c);
      assert.deepEqual(await effective(db, 'SELECT', 'anon'), []);
    });

    test('privacy: archived_at readable; archived_by, archive_reason, email, user_id and whole rows refused; no writes', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010, MIGRATION_0011] });
      await inTx(db, async ctx => {
        const la = await leagueId(db, 'seed:A:league');
        const pid = await playerId(ctx, 'seed:A:player:01');
        for (const who of ['owner', 'organiser', 'player.a', 'player.b']) {
          const r = await ctx.as(who, d => d.query(`select ${COLS} from public.players where league_id = $1`, [la]));
          assert.ok(r.rows.length > 0 && r.rows.every(x => 'archived_at' in x && x.archived_at === null), who);
          for (const c of PRIVATE)
            await assert.rejects(ctx.as(who, d => d.query(`select ${c} from public.players where league_id = $1`, [la])), denied, `${who} ${c}`);
          await assert.rejects(ctx.as(who, d => d.query('select * from public.players')), denied);
          await assert.rejects(ctx.as(who, d => d.query('select to_jsonb(p) from public.players p')), denied);
          await assert.rejects(ctx.as(who, d => d.query("select id from public.players where archive_reason like '%'")), denied);
        }
        await assert.rejects(ctx.as('organiser', d => d.query('update public.players set name = name where id = $1 returning *', [pid])), denied);
        // No write privilege on any archive column (archiving stays RPC-only).
        await assert.rejects(ctx.as('organiser', d => d.query('update public.players set archived_at = now() where id = $1', [pid])), denied);
        await assert.rejects(ctx.as('organiser', d => d.query("update public.players set archive_reason = 'x' where id = $1", [pid])), denied);
        await assert.rejects(ctx.as('organiser', d => d.query("insert into public.players (league_id, name, archived_at) values ($1, 'X', now())", [la])), denied);
        await assert.rejects(ctx.asRole('anon', d => d.query('select archived_at from public.players')), denied);
      });
    });

    test('archive / restore through the RPCs is visible to league members via archived_at only', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010, MIGRATION_0011] });
      await inTx(db, async ctx => {
        const pid = await playerId(ctx, 'seed:A:player:01');
        const read = who => ctx.as(who, d => d.query('select archived_at from public.players where id = $1', [pid]));
        await ctx.as('organiser', d => d.query('select public.organiser_archive_player($1, $2)', [pid, REASON]));
        for (const who of ['owner', 'organiser', 'player.a', 'player.b']) {
          const r = await read(who);
          assert.equal(r.rows.length, 1, who);
          assert.notEqual(r.rows[0].archived_at, null, who);
        }
        // The reason is stored, but only reachable through the audit log (organisers + the archived player).
        assert.equal((await ctx.priv(d => d.query('select archive_reason from public.players where id = $1', [pid]))).rows[0].archive_reason, REASON);
        await assert.rejects(ctx.as('owner', d => d.query('select archive_reason from public.players where id = $1', [pid])), denied);
        await ctx.as('owner', d => d.query('select public.organiser_restore_player($1, $2)', [pid, 'Rejoined the league this season']));
        assert.equal((await read('player.a')).rows[0].archived_at, null);
      });
    });

    test('RLS unchanged: outsiders see no League A rows; League A members see no League B rows', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010, MIGRATION_0011] });
      await inTx(db, async ctx => {
        const la = await leagueId(db, 'seed:A:league');
        const lb = await leagueId(db, 'seed:B:league');
        assert.equal((await ctx.as('outsider', d => d.query('select id, archived_at from public.players where league_id = $1', [la]))).rows.length, 0);
        assert.ok((await ctx.as('outsider', d => d.query('select id, archived_at from public.players where league_id = $1', [lb]))).rows.length > 0);
        for (const who of ['owner', 'organiser', 'player.a', 'player.b'])
          assert.equal((await ctx.as(who, d => d.query('select id, archived_at from public.players where league_id = $1', [lb]))).rows.length, 0, who);
      });
    });

    test('existing frontend flows still work: load (with and without archived_at), add, edit, delete', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010, MIGRATION_0011] });
      await inTx(db, async ctx => {
        const la = await leagueId(db, 'seed:A:league');
        const teams = (await ctx.priv(d => d.query('select id from public.teams where league_id = $1 order by id', [la]))).rows.map(r => r.id);
        const old = SELECT_0010.join(', ');
        assert.ok((await ctx.as('player.a', d => d.query(`select ${old} from public.players where league_id = $1`, [la]))).rows.length > 0);
        for (const who of ['owner', 'organiser']) {
          const p = (await ctx.as(who, d => d.query(`insert into public.players (league_id, team_id, name, rank) values ($1, $2, $3, 9) returning ${COLS}`,
            [la, teams[0], `New ${who}`]))).rows[0];
          assert.equal(p.archived_at, null);
          const e = await ctx.as(who, d => d.query(`update public.players set name = $3, team_id = $4, rank = 2 where id = $1 and league_id = $2 returning ${COLS}`,
            [p.id, la, `Edited ${who}`, teams[1]]));
          assert.equal(e.rows[0].name, `Edited ${who}`);
          assert.equal((await ctx.as(who, d => d.query('delete from public.players where id = $1', [p.id]))).affectedRows, 1);
        }
        // The players guard still refuses changed totals.
        const any = await playerId(ctx, 'seed:A:player:01');
        await assert.rejects(ctx.as('organiser', d => d.query('update public.players set wins = wins + 1 where id = $1', [any])), /Official totals/);
      });
    });
  });
}

describe('0011 order and guards (abort, nothing changed)', () => {
  const aborts = async (migs, setup, sql, msg) => {
    const db = await buildDb({ migrations: migs });
    if (setup) await db.exec(setup);
    const before = await privilegeSnapshot(db);
    assert.match(await expectAbort(db, sql), msg);
    assert.deepEqual(await privilegeSnapshot(db), before);
    return db;
  };

  test('before 0010: aborts, and 0010 can still be applied afterwards', async () => {
    const db = await aborts(STAGING_HARDENED, null, MIGRATION_0011, /Migration 0010 must be applied first/);
    await db.exec(MIGRATION_0010);
    await db.exec(MIGRATION_0011);
    assert.deepEqual(await effective(db, 'SELECT'), sorted(SELECT_0011));
  });

  test('Live shape (no archive columns), with or without 0010: aborts', async () => {
    await aborts([MIGRATION_0001, MIGRATION_0010], null, MIGRATION_0011, /lacks archive_reason, archived_at, archived_by\. Migration 0002 is required/);
    await aborts([MIGRATION_0001, ...HARDENING, MIGRATION_0010], null, MIGRATION_0011, /Migration 0002 is required/);
    await aborts([MIGRATION_0001], null, MIGRATION_0011, /Migration 0002 is required/);
  });

  test('re-run aborts', async () => {
    await aborts([...STAGING_HARDENED, MIGRATION_0010, MIGRATION_0011], null, MIGRATION_0011, /not exactly those created by 0010/);
  });

  test('column privileges changed after 0010: aborts', async () => {
    const base = [...STAGING_HARDENED, MIGRATION_0010];
    for (const [setup, msg] of [
      ['grant select (email) on public.players to authenticated', /not exactly those created by 0010/],
      ['revoke select (avatar) on public.players from authenticated', /not exactly those created by 0010/],
      ['grant select (archive_reason) on public.players to authenticated', /not exactly those created by 0010/],
      ['grant select (name) on public.players to anon', /other than authenticated, or grantable/],
      ['grant select (name) on public.players to authenticated with grant option', /other than authenticated, or grantable/]]) {
      await aborts(base, setup, MIGRATION_0011, msg);
    }
  });

  test('table-level access restored after 0010: aborts', async () => {
    await aborts([...STAGING_HARDENED, MIGRATION_0010], 'grant select on public.players to authenticated', MIGRATION_0011,
      /Migration 0010 must be applied first/);
  });
});

describe('0011 rollback', () => {
  test('0010_down refuses while 0011 is applied; 0011_down restores the exact 0010 state; then 0010_down works', async () => {
    const db = await buildDb({ migrations: [...STAGING_HARDENED, MIGRATION_0010] });
    const state0010 = await privilegeSnapshot(db);
    await db.exec(MIGRATION_0011);
    const state0011 = await privilegeSnapshot(db);
    assert.match(await expectAbort(db, DOWN_0010), /not exactly those created by 0010/);
    assert.deepEqual(await privilegeSnapshot(db), state0011);
    await db.exec(DOWN_0011);
    assert.deepEqual(await privilegeSnapshot(db), state0010);
    assert.equal(await columnAclCount(db), 36);
    assert.deepEqual(await effective(db, 'SELECT'), sorted(SELECT_0010));
    await inTx(db, async ctx => {
      await assert.rejects(ctx.as('player.a', d => d.query('select archived_at from public.players limit 1')), denied);
    });
    assert.match(await expectAbort(db, DOWN_0011), /not exactly those created by 0010 \+ 0011/);
    assert.deepEqual(await privilegeSnapshot(db), state0010);
    await db.exec(DOWN_0010);
    assert.equal(await tablePriv(db, 'SELECT'), true);
  });

  test('0011_down aborts when 0011 is not applied (0010 only / before 0010 / altered)', async () => {
    for (const [migs, setup, msg] of [
      [[...STAGING_HARDENED, MIGRATION_0010], null, /not exactly those created by 0010 \+ 0011/],
      [STAGING_HARDENED, null, /0010\/0011 are not applied/],
      [[...STAGING_HARDENED, MIGRATION_0010, MIGRATION_0011], 'grant select (email) on public.players to authenticated', /not exactly those created by 0010 \+ 0011/],
      [[...STAGING_HARDENED, MIGRATION_0010, MIGRATION_0011], 'grant select (name) on public.players to anon', /other than authenticated, or grantable/]]) {
      const db = await buildDb({ migrations: migs });
      if (setup) await db.exec(setup);
      const before = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, DOWN_0011), msg);
      assert.deepEqual(await privilegeSnapshot(db), before);
    }
  });

  test('full chain on the Staging shape: 0007–0011 applied, then 0011_down … 0007_down restore the exact starting privileges', async () => {
    const db = await buildDb({ migrations: STAGING });
    const before = await privilegeSnapshot(db);
    for (const m of [...HARDENING, MIGRATION_0010, MIGRATION_0011]) await db.exec(m);
    for (const d of [DOWN_0011, DOWN_0010, DOWN_0009, DOWN_0008, DOWN_0007]) await db.exec(d);
    assert.deepEqual(await privilegeSnapshot(db), before);
  });
});
