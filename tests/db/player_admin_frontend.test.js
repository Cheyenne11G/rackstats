// Player administration from the frontend (implementation step 6):
// src/players.js and src/playerAdmin.js against the real schema and the real
// organiser_set_opening_stats / organiser_archive_player /
// organiser_restore_player, called the way PostgREST calls them (named
// arguments, role authenticated with the user's JWT claims), on the Staging
// shape (0001–0005 + 0007–0011) and the Live shape (0001 only).
// Also proves that the frontend's opening-stat rules give exactly the server's
// answers: every rule is sent to organiser_set_opening_stats itself, without
// the frontend check, and the server's message must equal the frontend's.
// In-memory PGlite; never touches Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS, HARDENING, MIGRATION_0001, MIGRATION_0010, MIGRATION_0011 } from '../helpers/db.js';
import { seedIds, setOpening, approved1v1, newChallenge } from '../helpers/results.js';
import { createPlayerLoader, mapPlayerRow, activePlayers, PLAYER_ARCHIVE_COLUMNS, ARCHIVE_COLUMN_MISSING_ON_STAGING } from '../../src/players.js';
import {
  OPENING_STAT_KEYS, OPENING_STATS_RPC, UNAVAILABLE_OPENING_STATS_ERROR, UNAVAILABLE_ARCHIVE_ERROR,
  buildOpeningStatsArgs, fetchOpeningStats, setOpeningStats, archivePlayer, restorePlayer
} from '../../src/playerAdmin.js';

// PostgREST-shaped client (rpc + a read/update chain), each call run as
// `user`; resolves like supabase-js and never throws. Calls run one at a time.
const queues = new WeakMap();
const serial = (ctx, fn) => {
  const next = (queues.get(ctx) || Promise.resolve()).then(fn, fn);
  queues.set(ctx, next.catch(() => {}));
  return next;
};
const settle = p => p.then(r => ({ data: r, error: null }), err => ({ data: null, error: { code: err.code, message: err.message } }));
const RPC_TYPES = { p_player_id: 'uuid', p_stats: 'jsonb', p_reason: 'text' };
function pgClient(ctx, user) {
  return {
    rpc(name, args) {
      const keys = Object.keys(args);
      const sql = `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}::${RPC_TYPES[k]}`).join(', ')}) as r`;
      const params = keys.map(k => (RPC_TYPES[k] === 'jsonb' ? JSON.stringify(args[k]) : args[k]));
      return settle(serial(ctx, () => ctx.as(user, db => db.query(sql, params))).then(r => r.rows[0].r));
    },
    from(table) {
      const q = { columns: '*', where: [], params: [], set: null };
      const b = {
        select(columns) { q.columns = columns; return b; },
        update(values) { q.set = values; return b; },
        eq(col, value) { q.params.push(value); q.where.push(`${col} = $${q.params.length}`); return b; },
        then(resolve, reject) {
          let sql;
          if (q.set) {
            const cols = Object.keys(q.set);
            const base = q.params.length;
            sql = `update public.${table} set ${cols.map((c, i) => `${c} = $${base + i + 1}`).join(', ')}`
              + (q.where.length ? ` where ${q.where.join(' and ')}` : '') + ` returning ${q.columns}`;
            q.params.push(...cols.map(c => q.set[c]));
          } else {
            sql = `select ${q.columns} from public.${table}` + (q.where.length ? ` where ${q.where.join(' and ')}` : '');
          }
          return settle(serial(ctx, () => ctx.as(user, db => db.query(sql, q.params))).then(r => r.rows)).then(resolve, reject);
        }
      };
      return b;
    }
  };
}
const quiet = { log: () => {} };
const REASON = 'Imported from last season records';
const OPENING = { played: 10, wins: 6, losses: 4, frames_won: 40, frames_lost: 30, golden_breaks: 2, run_out_bnf: 3,
  dry_breaks: 5, successful_breaks: 20, pots_made: 100, shots_taken: 150 };
const form = (over = {}) => Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, String(k in over ? over[k] : OPENING[k])]));
const STAGING = [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011];
const loadPlayers = async (ctx, user, league, appEnv = 'staging') => {
  const loader = createPlayerLoader({ appEnv });
  const r = await loader.load(pgClient(ctx, user), league);
  assert.equal(r.error, null, r.error?.message);
  return { loader, players: r.data.map(mapPlayerRow) };
};
const byId = (players, id) => players.find(p => p.id === id);

describe('Staging shape (0001–0005 + 0007–0011): player administration', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: STAGING }); });

  test('players load with archived_at for every member; archive support is detected', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      for (const user of ['owner', 'organiser', 'player.a', 'player.b']) {
        const { loader, players } = await loadPlayers(ctx, user, s.la);
        assert.ok(players.length > 0 && players.every(p => p.archivedAt === null), user);
        assert.equal(loader.archiveSupported(), true);
        assert.equal(loader.columns(), PLAYER_ARCHIVE_COLUMNS);
      }
      const outsider = await loadPlayers(ctx, 'outsider', s.la);
      assert.equal(outsider.players.length, 0);
    });
  });

  test('Adjust opening stats: read, change through the RPC, totals recalculated (opening + approved results)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3); // player A: one approved win, 5–3 frames
      const read = await fetchOpeningStats(pgClient(ctx, 'organiser'), s.p.a, quiet);
      assert.equal(read.status, 'ready');
      assert.deepEqual(read.opening, Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, 0])));
      const r = await setOpeningStats(pgClient(ctx, 'organiser'),
        { playerId: s.p.a, opening: read.opening, form: { ...Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, '0'])), played: '10', wins: '6', losses: '4', frames_won: '40', frames_lost: '30' }, reason: REASON }, quiet);
      assert.deepEqual(r, { status: 'ok', id: s.p.a });
      const again = await fetchOpeningStats(pgClient(ctx, 'player.b'), s.p.a, quiet);
      assert.deepEqual([again.opening.played, again.opening.wins, again.opening.frames_won], [10, 6, 40]);
      // The quiet refresh (same loader query) shows the recalculated totals.
      const a = byId((await loadPlayers(ctx, 'player.b', s.la)).players, s.p.a);
      assert.deepEqual([a.played, a.wins, a.losses, a.framesWon, a.framesLost], [11, 7, 4, 45, 33]);
      const audit = (await ctx.priv(d => d.query("select reason, details->'after'->>'wins' as wins from public.result_audit_log where action = 'opening_stats_changed'"))).rows;
      assert.deepEqual(audit, [{ reason: REASON, wins: '6' }]);
    });
  });

  test('every opening-stat rule: the server itself gives exactly the frontend message (rules 1–7)', async () => {
    // [changes, frontend + server message]; each runs against OPENING without the frontend check.
    const cases = [
      [{ wins: -1 }, 'wins must be a whole number of 0 or more.'],
      [{ wins: 1.5 }, 'wins must be a whole number of 0 or more.'],
      [{ shots_taken: 100001 }, 'shots_taken must be a whole number of 0 or more.'],
      [{ frames_won: -1, played: -1, wins: -1 }, 'wins must be a whole number of 0 or more.'],
      [{ wins: 7 }, 'Wins plus losses cannot exceed matches played.'],
      [{ golden_breaks: 18, run_out_bnf: 0, successful_breaks: 40, frames_won: 17 }, 'Golden breaks (18) cannot exceed frames won (17).'],
      [{ run_out_bnf: 18, golden_breaks: 0, successful_breaks: 40, frames_won: 17 }, 'Break-and-runs (18) cannot exceed frames won (17).'],
      [{ golden_breaks: 10, run_out_bnf: 11, successful_breaks: 20, frames_won: 25 },
        'Golden breaks plus break-and-runs (21) cannot exceed frames won (25) or successful breaks (20).'],
      [{ golden_breaks: 10, run_out_bnf: 11, successful_breaks: 30, frames_won: 20 },
        'Golden breaks plus break-and-runs (21) cannot exceed frames won (20) or successful breaks (30).'],
      [{ successful_breaks: 60, dry_breaks: 11, frames_won: 40, frames_lost: 30 }, 'Successful plus dry breaks (71) cannot exceed frames played (70).'],
      [{ pots_made: 151 }, 'Pots made (151) cannot exceed shots taken (150).'],
      // Merged values: one change against the stored row.
      [{ losses: 5 }, 'Wins plus losses cannot exceed matches played.'],
      [{ frames_won: 1 }, 'Golden breaks (2) cannot exceed frames won (1).']
    ];
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await setOpening(ctx, 'owner', s.p.a, OPENING);
      for (const [changes, message] of cases) {
        assert.deepEqual(buildOpeningStatsArgs({ playerId: s.p.a, opening: OPENING, form: form(changes), reason: REASON }), { error: message }, `frontend ${message}`);
        const server = await pgClient(ctx, 'organiser').rpc(OPENING_STATS_RPC, { p_player_id: s.p.a, p_stats: changes, p_reason: REASON });
        assert.equal(server.error?.code, 'P0001', JSON.stringify(changes));
        assert.equal(server.error.message, message, JSON.stringify(changes));
      }
      // Reason: the same message on both sides.
      assert.equal(buildOpeningStatsArgs({ playerId: s.p.a, opening: OPENING, form: form({ wins: 5 }), reason: 'short' }).error,
        'Changing opening stats needs a reason of at least 10 characters.');
      const shortReason = await pgClient(ctx, 'organiser').rpc(OPENING_STATS_RPC, { p_player_id: s.p.a, p_stats: { wins: 5 }, p_reason: 'short' });
      assert.equal(shortReason.error.message, 'Changing opening stats needs a reason of at least 10 characters.');
    });
  });

  test('every rule at its limit: accepted by the frontend and by the server', async () => {
    const atLimit = [
      { wins: 5, losses: 5, played: 10 },
      { golden_breaks: 17, run_out_bnf: 0, successful_breaks: 40, frames_won: 17 },
      { run_out_bnf: 17, golden_breaks: 0, successful_breaks: 40, frames_won: 17 },
      { golden_breaks: 10, run_out_bnf: 10, successful_breaks: 20, frames_won: 25 },
      { successful_breaks: 60, dry_breaks: 10, frames_won: 40, frames_lost: 30 },
      { pots_made: 150, shots_taken: 150 },
      { shots_taken: 100000 }
    ];
    for (const changes of atLimit) {
      await inTx(db, async ctx => {
        const s = await seedIds(ctx.db);
        await setOpening(ctx, 'owner', s.p.a, OPENING);
        const r = await setOpeningStats(pgClient(ctx, 'organiser'), { playerId: s.p.a, opening: OPENING, form: form(changes), reason: REASON }, quiet);
        assert.deepEqual(r, { status: 'ok', id: s.p.a }, JSON.stringify(changes));
      });
    }
  });

  test('who may change opening stats: players refused; nobody may change their own linked player (S1)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const input = playerId => ({ playerId, opening: Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, 0])),
        form: { ...Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, '0'])), played: '1', wins: '1' }, reason: REASON });
      assert.deepEqual(await setOpeningStats(pgClient(ctx, 'player.b'), input(s.p.a), quiet),
        { status: 'error', message: 'Only league owners and organisers can change opening stats.' });
      assert.deepEqual(await setOpeningStats(pgClient(ctx, 'organiser'), input(s.p.organiser), quiet),
        { status: 'error', message: 'You cannot change the opening stats of your own player profile. Another owner or organiser must do it.' });
      assert.deepEqual(await setOpeningStats(pgClient(ctx, 'owner'), input(s.p.organiser), quiet), { status: 'ok', id: s.p.organiser });
    });
  });

  test('archive and restore through the RPCs; members see archived_at only; history kept', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      const before = byId((await loadPlayers(ctx, 'player.a', s.la)).players, s.p.b);
      assert.deepEqual(await archivePlayer(pgClient(ctx, 'player.a'), { playerId: s.p.b, reason: REASON }, quiet),
        { status: 'error', message: 'Only league owners and organisers can archive players.' });
      assert.deepEqual(await archivePlayer(pgClient(ctx, 'organiser'), { playerId: s.p.b, reason: REASON }, quiet), { status: 'ok', id: s.p.b });
      assert.deepEqual(await archivePlayer(pgClient(ctx, 'organiser'), { playerId: s.p.b, reason: REASON }, quiet),
        { status: 'error', message: 'This player is already archived.' });
      const { players } = await loadPlayers(ctx, 'player.a', s.la);
      const b = byId(players, s.p.b);
      assert.notEqual(b.archivedAt, null);
      assert.ok(!activePlayers(players).some(p => p.id === s.p.b));
      // History kept: same totals, still in the league data.
      assert.deepEqual([b.played, b.wins, b.losses, b.framesWon, b.framesLost], [before.played, before.wins, before.losses, before.framesWon, before.framesLost]);
      // A 1v1 with the archived player cannot receive a new result (same message as the frontend).
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await assert.rejects(ctx.as('player.a', d => d.query('select public.submit_match_result(p_challenge_id => $1, p_home_score => 5, p_away_score => 1)', [ch])),
        /A player in this challenge is archived\./);
      assert.deepEqual(await restorePlayer(pgClient(ctx, 'owner'), { playerId: s.p.b, reason: 'Rejoined the league this season' }, quiet), { status: 'ok', id: s.p.b });
      assert.equal(byId((await loadPlayers(ctx, 'player.a', s.la)).players, s.p.b).archivedAt, null);
    });
  });

  test('Edit player (name, team, rank only) works under 0010 + 0011 and returns the archive columns', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const { loader } = await loadPlayers(ctx, 'organiser', s.la);
      const r = await pgClient(ctx, 'organiser').from('players')
        .update({ name: 'Renamed B', team_id: s.green, rank: 4 }).eq('id', s.p.b).eq('league_id', s.la).select(loader.columns());
      assert.equal(r.error, null, r.error?.message);
      const p = mapPlayerRow(r.data[0]);
      assert.deepEqual([p.name, p.teamId, p.rank, p.archivedAt], ['Renamed B', s.green, 4, null]);
    });
  });
});

describe('Live shape (baseline + 0001): no archive column, no organiser functions', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [MIGRATION_0001] }); });

  test('Live: archived_at missing → falls back to the base columns once; Staging setting: setup error', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const live = createPlayerLoader({ appEnv: 'live' });
      const r = await live.load(pgClient(ctx, 'organiser'), s.la);
      assert.equal(r.error, null, r.error?.message);
      assert.ok(r.data.length > 0 && r.data.every(row => !('archived_at' in row)));
      assert.equal(live.archiveSupported(), false);
      assert.ok(activePlayers(r.data.map(mapPlayerRow)).length === r.data.length, 'everyone is active');
      const staging = createPlayerLoader({ appEnv: 'staging' });
      assert.deepEqual(await staging.load(pgClient(ctx, 'organiser'), s.la),
        { data: null, error: { code: '42703', message: ARCHIVE_COLUMN_MISSING_ON_STAGING } });
    });
  });

  test('opening stats, archive and restore are "unavailable"; nothing is written', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const before = (await ctx.priv(d => d.query('select played, wins from public.players where id = $1', [s.p.a]))).rows[0];
      const client = pgClient(ctx, 'organiser');
      assert.deepEqual(await fetchOpeningStats(client, s.p.a, quiet), { status: 'unavailable', message: UNAVAILABLE_OPENING_STATS_ERROR });
      const zero = Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, 0]));
      assert.deepEqual(await setOpeningStats(client, { playerId: s.p.a, opening: zero,
        form: { ...Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, '0'])), played: '3', wins: '3' }, reason: REASON }, quiet),
        { status: 'unavailable', message: UNAVAILABLE_OPENING_STATS_ERROR });
      assert.deepEqual(await archivePlayer(client, { playerId: s.p.a, reason: REASON }, quiet), { status: 'unavailable', message: UNAVAILABLE_ARCHIVE_ERROR });
      assert.deepEqual(await restorePlayer(client, { playerId: s.p.a, reason: REASON }, quiet), { status: 'unavailable', message: UNAVAILABLE_ARCHIVE_ERROR });
      assert.deepEqual((await ctx.priv(d => d.query('select played, wins from public.players where id = $1', [s.p.a]))).rows[0], before);
    });
  });
});
