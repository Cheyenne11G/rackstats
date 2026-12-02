// Migration 0010 (players column privacy, P1) and its rollback, on both the
// Live-shaped players table (baseline + 0001: 22 columns) and the Staging-shaped
// one (baseline + 0001–0005: 25 columns), with and without hardening 0007–0009.
// Replaces the retired, never-applied 0006 draft.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, leagueId, userId, privilegeSnapshot, RESULTS, HARDENING,
  MIGRATION_0001, MIGRATION_0010, DOWN_0010, DOWN_0007, DOWN_0008, DOWN_0009
} from '../helpers/db.js';

// Exactly what the frontend uses (PLAYER_COLUMNS and the add/edit payloads in src/RackStats.jsx).
const SELECT_COLS = ['id', 'league_id', 'name', 'team_id', 'rank', 'played', 'wins', 'losses', 'frames_won', 'frames_lost',
  'golden_breaks', 'run_out_bnf', 'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken', 'avatar', 'form'];
const STATS = ['played', 'wins', 'losses', 'frames_won', 'frames_lost', 'golden_breaks', 'run_out_bnf', 'dry_breaks',
  'successful_breaks', 'pots_made', 'shots_taken'];
const INSERT_COLS = ['league_id', 'team_id', 'name', 'rank'];
const UPDATE_COLS = ['name', 'team_id', 'rank', ...STATS];
const COLS = SELECT_COLS.join(', ');
const sorted = a => [...a].sort();
const denied = /permission denied/;

const SHAPES = [
  ['Live shape (22 columns)', [MIGRATION_0001], 22],
  ['Staging shape (25 columns)', RESULTS, 25],
  ['Live shape + hardening 0007–0009', [MIGRATION_0001, ...HARDENING], 22],
  ['Staging shape + hardening 0007–0009', [...RESULTS, ...HARDENING], 25]
];

const effective = async (db, priv) => (await db.query(`select a.attname::text c from pg_attribute a
  where a.attrelid = 'public.players'::regclass and a.attnum > 0 and not a.attisdropped
    and has_column_privilege('authenticated', a.attrelid, a.attnum, $1) order by 1`, [priv])).rows.map(r => r.c);
const allCols = async db => (await db.query(`select attname::text c from pg_attribute where attrelid = 'public.players'::regclass
  and attnum > 0 and not attisdropped order by attnum`)).rows.map(r => r.c);

for (const [shape, migs, ncols] of SHAPES) {
  describe(`0010 on ${shape}`, () => {
    test('exact SELECT/INSERT/UPDATE column sets; only authenticated table-level SELECT/INSERT/UPDATE removed', async () => {
      const db = await buildDb({ migrations: migs });
      assert.equal((await allCols(db)).length, ncols);
      const before = await privilegeSnapshot(db);
      await db.exec(MIGRATION_0010);
      assert.deepEqual(await effective(db, 'SELECT'), sorted(SELECT_COLS));
      assert.deepEqual(await effective(db, 'INSERT'), sorted(INSERT_COLS));
      assert.deepEqual(await effective(db, 'UPDATE'), sorted(UPDATE_COLS));
      const after = await privilegeSnapshot(db);
      const removed = before.filter(x => !after.includes(x)), added = after.filter(x => !before.includes(x));
      assert.deepEqual(sorted(removed), sorted(['SELECT', 'INSERT', 'UPDATE'].map(p => `table public.players authenticated ${p} grantable=false`)));
      assert.deepEqual(sorted(added), sorted([
        ...SELECT_COLS.map(c => `column players.${c} authenticated SELECT`),
        ...INSERT_COLS.map(c => `column players.${c} authenticated INSERT`),
        ...UPDATE_COLS.map(c => `column players.${c} authenticated UPDATE`)]));
      assert.ok(after.includes('table public.players authenticated DELETE grantable=false'));
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'])
        assert.ok(after.includes(`table public.players service_role ${p} grantable=false`), `service_role ${p}`);
      const unapproved = (await allCols(db)).filter(c => !SELECT_COLS.includes(c));
      assert.deepEqual(sorted(unapproved), sorted(ncols === 22 ? ['created_at', 'legacy_id', 'email', 'user_id']
        : ['created_at', 'legacy_id', 'email', 'user_id', 'archived_at', 'archived_by', 'archive_reason']));
    });

    test('negative: no email/user_id/unused-column reads, no email writes, no select * / returning * / whole-row; anon refused', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010] });
      const unapproved = (await allCols(db)).filter(c => !SELECT_COLS.includes(c));
      await inTx(db, async ctx => {
        const la = await leagueId(db, 'seed:A:league');
        for (const who of ['owner', 'organiser', 'player.a']) {
          for (const c of unapproved)
            await assert.rejects(ctx.as(who, d => d.query(`select ${c} from public.players where league_id = $1`, [la])), denied, `${who} ${c}`);
          await assert.rejects(ctx.as(who, d => d.query('select * from public.players')), denied);
          await assert.rejects(ctx.as(who, d => d.query('select to_jsonb(p) from public.players p')), denied);
          await assert.rejects(ctx.as(who, d => d.query("select id from public.players where email like '%@%'")), denied);
        }
        const pid = (await ctx.priv(d => d.query('select id from public.players where league_id = $1 limit 1', [la]))).rows[0].id;
        await assert.rejects(ctx.as('organiser', d => d.query("update public.players set email = 'x@example.test' where id = $1", [pid])), denied);
        await assert.rejects(ctx.as('organiser', d => d.query('update public.players set user_id = null where id = $1', [pid])), denied);
        await assert.rejects(ctx.as('organiser', d => d.query("insert into public.players (league_id, name, email) values ($1, 'E', 'x@example.test')", [la])), denied);
        const outsiderId = await userId(db, 'outsider');
        await assert.rejects(ctx.as('organiser', d => d.query("insert into public.players (league_id, name, user_id) values ($1, 'U', $2)", [la, outsiderId])), denied);
        await assert.rejects(ctx.as('organiser', d => d.query('update public.players set name = name where id = $1 returning *', [pid])), denied);
        await assert.rejects(ctx.asRole('anon', d => d.query('select id from public.players')), denied);
      });
    });

    test('current frontend flows: load, add, edit (stats re-sent), move team, delete; RLS unchanged', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010] });
      await inTx(db, async ctx => {
        const la = await leagueId(db, 'seed:A:league');
        const teams = (await ctx.priv(d => d.query('select id from public.teams where league_id = $1 order by id', [la]))).rows.map(r => r.id);
        for (const who of ['owner', 'organiser', 'player.a', 'player.b']) {
          const r = await ctx.as(who, d => d.query(`select ${COLS} from public.players where league_id = $1`, [la]));
          assert.ok(r.rows.length > 0 && r.rows.every(x => !('email' in x)), who);
        }
        assert.equal((await ctx.as('outsider', d => d.query(`select ${COLS} from public.players where league_id = $1`, [la]))).rows.length, 0);
        for (const who of ['owner', 'organiser']) {
          // Add: supabase-js insert({league_id, team_id, name, rank}).select(PLAYER_COLUMNS).single()
          const p = (await ctx.as(who, d => d.query(`insert into public.players (league_id, team_id, name, rank) values ($1, $2, $3, 9) returning ${COLS}`,
            [la, teams[0], `New ${who}`]))).rows[0];
          assert.equal(p.played, 0);
          // Edit: update(playerPayload).eq('id').eq('league_id').select(PLAYER_COLUMNS), stats re-sent unchanged
          const e = await ctx.as(who, d => d.query(`update public.players set name = $3, team_id = $4, rank = 2, ${STATS.map((c, i) => `${c} = $${i + 5}`).join(', ')}
            where id = $1 and league_id = $2 returning ${COLS}`, [p.id, la, `Edited ${who}`, teams[1], ...STATS.map(c => p[c])]));
          assert.equal(e.rows.length, 1); assert.equal(e.rows[0].name, `Edited ${who}`); assert.equal(e.rows[0].team_id, teams[1]);
          // Move between teams
          const m = await ctx.as(who, d => d.query(`update public.players set team_id = $2 where id = $1 and league_id = $3 returning ${COLS}`, [p.id, teams[0], la]));
          assert.equal(m.rows[0].team_id, teams[0]);
          // Delete: .delete().eq('id', id)
          assert.equal((await ctx.as(who, d => d.query('delete from public.players where id = $1', [p.id]))).affectedRows, 1);
        }
        // A plain player is still stopped by RLS (0 rows), not by privileges.
        const any = (await ctx.priv(d => d.query('select id from public.players where league_id = $1 limit 1', [la]))).rows[0].id;
        assert.equal((await ctx.as('player.b', d => d.query(`update public.players set name = 'x' where id = $1 returning ${COLS}`, [any]))).rows.length, 0);
        if (ncols === 25) {
          // Staging: the players guard trigger still refuses changed totals.
          await assert.rejects(ctx.as('organiser', d => d.query('update public.players set wins = wins + 1 where id = $1', [any])), /Official totals/);
          assert.ok((await ctx.as('player.a', d => d.query('select count(*)::int n from public.player_opening_stats'))).rows[0].n > 0);
        }
      });
    });

    test('invite codes: create_league, join_league_by_code still stores email; the joiner reads only approved columns', async () => {
      const db = await buildDb({ migrations: [...migs, MIGRATION_0010] });
      await inTx(db, async ctx => {
        const created = (await ctx.as('outsider', d => d.query("select * from public.create_league('P1 league', '2026 Season')"))).rows[0];
        assert.match(created.invite_code, /^[0-9A-F]{8}$/);
        await ctx.as('player.a', d => d.query('select public.join_league_by_code($1)', [created.invite_code]));
        const uid = await userId(db, 'player.a');
        const stored = await ctx.priv(d => d.query('select email from public.players where league_id = $1 and user_id = $2', [created.id, uid]));
        assert.equal(stored.rows[0].email, 'player.a@rackstats.test');
        assert.equal((await ctx.as('player.a', d => d.query(`select ${COLS} from public.players where league_id = $1`, [created.id]))).rows.length, 1);
        await assert.rejects(ctx.as('player.a', d => d.query('select email from public.players where league_id = $1', [created.id])), denied);
        const members = await ctx.as('outsider', d => d.query('select user_id, role from public.league_members where league_id = $1', [created.id]));
        assert.equal(members.rows.length, 2, 'owner sees both members');
      });
    });

    test('re-run aborts; rollback restores the exact previous privileges; rollback re-run aborts', async () => {
      const db = await buildDb({ migrations: migs });
      const before = await privilegeSnapshot(db);
      await db.exec(MIGRATION_0010);
      const after = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, MIGRATION_0010), /already has column-level privileges/);
      assert.deepEqual(await privilegeSnapshot(db), after);
      await db.exec(DOWN_0010);
      assert.deepEqual(await privilegeSnapshot(db), before);
      assert.match(await expectAbort(db, DOWN_0010), /0010 is not applied/);
      assert.deepEqual(await privilegeSnapshot(db), before);
      await inTx(db, async ctx => {
        assert.ok((await ctx.as('player.a', d => d.query('select email from public.players limit 1'))).rows.length === 1, 'email readable again after rollback (baseline behaviour)');
      });
    });
  });
}

describe('0010 guards and rollback chain', () => {
  test('aborts, nothing changed: missing table grants / existing column grant / missing required column', async () => {
    for (const [setup, msg] of [
      ['revoke update on public.players from authenticated', /does not hold table-level SELECT, INSERT and UPDATE/],
      ['grant select (name) on public.players to anon', /already has column-level privileges/],
      ['alter table public.players drop column avatar', /lacks required columns: avatar/]]) {
      const db = await buildDb({ migrations: [MIGRATION_0001] });
      await db.exec(setup);
      const before = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, MIGRATION_0010), msg);
      assert.deepEqual(await privilegeSnapshot(db), before);
    }
  });

  test('rollback aborts if column grants were changed after 0010', async () => {
    const db = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0010] });
    await db.exec('grant select (email) on public.players to service_role');
    const before = await privilegeSnapshot(db);
    assert.match(await expectAbort(db, DOWN_0010), /not exactly those created by 0010/);
    assert.deepEqual(await privilegeSnapshot(db), before);
  });

  test('Staging shape: 0007–0010 applied, then 0010_down, 0009_down, 0008_down, 0007_down restore the exact starting privileges', async () => {
    const db = await buildDb({ migrations: RESULTS });
    const before = await privilegeSnapshot(db);
    for (const m of [...HARDENING, MIGRATION_0010]) await db.exec(m);
    for (const d of [DOWN_0010, DOWN_0009, DOWN_0008, DOWN_0007]) await db.exec(d);
    assert.deepEqual(await privilegeSnapshot(db), before);
  });
});
