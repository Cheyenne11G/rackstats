// Player result submission from the frontend (implementation step 3): the
// arguments built by src/resultSubmission.js are sent to the real
// public.submit_match_result the way PostgREST calls an RPC (named arguments,
// as role authenticated with the user's JWT claims), on the Staging shape
// (0001–0005 + 0007–0011) and the Live shape (0001 only). Results are read
// back through the Step 2 data layer. In-memory PGlite; never touches Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS, HARDENING, MIGRATION_0001, MIGRATION_0010, MIGRATION_0011 } from '../helpers/db.js';
import { seedIds, newChallenge, newMatch, fixtureRow } from '../helpers/results.js';
import { buildResultSubmission, submitMatchResult, UNAVAILABLE_SUBMIT_ERROR } from '../../src/resultSubmission.js';
import { fetchLeagueResultVersions, fetchResultDetail, groupResultVersions, fixtureResults } from '../../src/results.js';

// PostgREST-shaped client: rpc(name, args) and the read chain used by
// src/results.js, each run as `user`. Resolves like supabase-js
// ({ data, error } with the Postgres error code and message); never throws.
// PGlite has one connection and ctx.as uses savepoints, so calls run one at a time.
const queues = new WeakMap();
const serial = (ctx, fn) => {
  const next = (queues.get(ctx) || Promise.resolve()).then(fn, fn);
  queues.set(ctx, next.catch(() => {}));
  return next;
};
const settle = p => p.then(r => ({ data: r, error: null }), err => ({ data: null, error: { code: err.code, message: err.message } }));
const RPC_TYPES = { p_challenge_id: 'uuid', p_match_id: 'uuid', p_home_score: 'integer', p_away_score: 'integer', p_games: 'jsonb', p_my_stats: 'jsonb' };
function pgClient(ctx, user) {
  return {
    rpc(name, args) {
      const keys = Object.keys(args);
      const params = keys.map(k => (RPC_TYPES[k] === 'jsonb' && args[k] !== null ? JSON.stringify(args[k]) : args[k]));
      const sql = `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}::${RPC_TYPES[k]}`).join(', ')}) as r`;
      return settle(serial(ctx, () => ctx.as(user, db => db.query(sql, params))).then(r => r.rows[0].r));
    },
    from(table) {
      const q = { columns: '*', where: [], params: [], order: [] };
      const b = {
        select(columns) { q.columns = columns; return b; },
        eq(col, value) { q.params.push(value); q.where.push(`${col} = $${q.params.length}`); return b; },
        in(col, values) { q.params.push(values.map(String)); q.where.push(`${col}::text = any($${q.params.length}::text[])`); return b; },
        order(col, opts = {}) { q.order.push(`${col} ${opts.ascending === false ? 'desc' : 'asc'}`); return b; },
        then(resolve, reject) {
          const sql = `select ${q.columns} from public.${table}` + (q.where.length ? ` where ${q.where.join(' and ')}` : '')
            + (q.order.length ? ` order by ${q.order.join(', ')}` : '');
          return settle(serial(ctx, () => ctx.as(user, db => db.query(sql, q.params))).then(r => r.rows)).then(resolve, reject);
        }
      };
      return b;
    }
  };
}

const quiet = { log: () => {} };
const submit = (ctx, user, args) => submitMatchResult(pgClient(ctx, user), args, quiet);

// UI-shaped fixtures and players, as the app holds them.
const uiChallenge = (id, a, b, { raceTo = 5, date = null } = {}) => ({ id, playerAId: a, playerBId: b, raceTo, status: 'Upcoming', date });
const uiMatch = (id, home, away, { raceTo = 3, gamesCount = null } = {}) => ({ id, homeId: home, awayId: away, raceTo, gamesCount, status: 'Upcoming' });
async function uiPlayers(ctx, league) {
  const rows = (await ctx.priv(d => d.query('select id, name, team_id from public.players where league_id = $1', [league]))).rows;
  return rows.map(r => ({ id: r.id, name: r.name, teamId: r.team_id || '' }));
}
const oneVone = (fixture, a, b) => buildResultSubmission({ type: 'challenge', fixture, form: { scoreA: String(a), scoreB: String(b) } }).args;
const game = (homePlayerId, awayPlayerId, homeFrames, awayFrames) => ({ homePlayerId, awayPlayerId, homeFrames: String(homeFrames), awayFrames: String(awayFrames) });

describe('Staging shape (0001–0005 + 0007–0011): player result submission', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011] }); });

  test('1v1: a linked player submits; the pending version is visible to both players and the organiser; the fixture is unchanged', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const r = await submit(ctx, 'player.a', oneVone(uiChallenge(ch, s.p.a, s.p.b), 5, 2));
      assert.equal(r.status, 'ok', r.message);
      for (const user of ['player.a', 'player.b', 'organiser']) {
        const v = await fetchLeagueResultVersions(pgClient(ctx, user), s.la);
        const fr = fixtureResults(groupResultVersions(v.versions), 'challenge', ch);
        assert.deepEqual([fr.open?.id, fr.open?.status, fr.open?.homeScore, fr.open?.awayScore, fr.open?.submittedByPlayerId],
          [r.id, 'pending_confirmation', 5, 2, s.p.a], user);
      }
      const fixture = await fixtureRow(ctx, 'challenge', ch);
      assert.deepEqual([fixture.status, fixture.score_a, fixture.score_b], ['Upcoming', 0, 0]);
      // A second submission (by either side) is refused with the database's message.
      const again = await submit(ctx, 'player.b', oneVone(uiChallenge(ch, s.p.a, s.p.b), 2, 5));
      assert.deepEqual(again, { status: 'error', message: 'A result for this fixture is already awaiting confirmation, under review or approved.' });
    });
  });

  test('ineligible submitters are refused by the database, with its messages', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const args = oneVone(uiChallenge(ch, s.p.a, s.p.b), 5, 2);
      assert.deepEqual(await submit(ctx, 'outsider', args), { status: 'error', message: 'Fixture not found.' });
      assert.deepEqual(await submit(ctx, 'owner', args), { status: 'error', message: 'Your player profile is not linked to this league.' });
      assert.deepEqual(await submit(ctx, 'organiser', args), { status: 'error', message: 'You are not a player in this 1v1 challenge.' });
      const v = await fetchLeagueResultVersions(pgClient(ctx, 'organiser'), s.la);
      assert.equal(fixtureResults(groupResultVersions(v.versions), 'challenge', ch).history.length, 0);
    });
  });

  test('race-to and timing are enforced by the database even if the frontend checks are bypassed', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const noRace = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: null });
      const raw = { p_challenge_id: noRace, p_match_id: null, p_home_score: 5, p_away_score: 2, p_games: null, p_my_stats: null };
      assert.deepEqual(await submit(ctx, 'player.a', raw),
        { status: 'error', message: 'Set the race-to value for this fixture before submitting a result.' });
      const later = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, date: new Date(Date.now() + 2 * 3600e3).toISOString() });
      assert.deepEqual(await submit(ctx, 'player.a', { ...raw, p_challenge_id: later }),
        { status: 'error', message: 'Results can be submitted from one hour before the scheduled start.' });
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      assert.match((await submit(ctx, 'player.a', { ...raw, p_challenge_id: ch, p_home_score: 4 })).message, /must reach the race-to value of 5/);
    });
  });

  test('team: games built from the rosters create a version whose score is the games won', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const players = await uiPlayers(ctx, s.la);
      const built = buildResultSubmission({ type: 'team', fixture: uiMatch(m, s.red, s.blue), players, form: { games: [
        game(s.p.a, s.p.b, 3, 1), game(s.p.p01, s.p.p02, 1, 3), game(s.p.organiser, s.p.p03, 3, 0)] } });
      assert.deepEqual([built.args.p_home_score, built.args.p_away_score], [2, 1]);
      const r = await submit(ctx, 'player.a', built.args);
      assert.equal(r.status, 'ok', r.message);
      const v = await fetchLeagueResultVersions(pgClient(ctx, 'player.b'), s.la);
      const open = fixtureResults(groupResultVersions(v.versions), 'team', m).open;
      assert.deepEqual([open.id, open.homeScore, open.awayScore, open.fixtureType], [r.id, 2, 1, 'match']);
      const d = await fetchResultDetail(pgClient(ctx, 'organiser'), { leagueId: s.la, submissionIds: [r.id] });
      assert.deepEqual(d.bySubmission[r.id].games.map(g => [g.gameNo, g.homePlayerId, g.awayPlayerId, g.homeFrames, g.awayFrames]),
        [[1, s.p.a, s.p.b, 3, 1], [2, s.p.p01, s.p.p02, 1, 3], [3, s.p.organiser, s.p.p03, 3, 0]]);
    });
  });

  test('team: the database refuses wrong rosters, wrong game counts, typed scores and non-members of either team', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3, gamesCount: 2 });
      const base = { p_challenge_id: null, p_match_id: m, p_my_stats: null };
      const g1 = { game_no: 1, home_player_id: s.p.a, away_player_id: s.p.b, home_frames: 3, away_frames: 1 };
      const g2 = { game_no: 2, home_player_id: s.p.p01, away_player_id: s.p.p02, home_frames: 3, away_frames: 0 };
      assert.match((await submit(ctx, 'player.a', { ...base, p_home_score: 1, p_away_score: 0, p_games: [g1] })).message,
        /This fixture has 2 games; 1 were entered/);
      assert.match((await submit(ctx, 'player.a', { ...base, p_home_score: 2, p_away_score: 0,
        p_games: [g1, { ...g2, home_player_id: s.p.p02, away_player_id: s.p.p03 }] })).message, /Game 2: Test Player 02 is not on the home team/);
      assert.match((await submit(ctx, 'player.a', { ...base, p_home_score: 9, p_away_score: 0, p_games: [g1, g2] })).message,
        /The team score must equal games won \(2 – 0\)/);
      // Player C (Green team) is not on either team.
      const green = await newMatch(ctx, { league: s.la, home: s.red, away: s.green, raceTo: 3 });
      assert.equal((await submit(ctx, 'player.b', { ...base, p_match_id: green, p_home_score: 1, p_away_score: 0,
        p_games: [{ ...g1, away_player_id: s.p.p04 }] })).message, 'You are not on either team in this fixture.');
    });
  });

  test('after a submission, starting the match is refused by the database (why Start match is hidden)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      assert.equal((await submit(ctx, 'player.a', oneVone(uiChallenge(ch, s.p.a, s.p.b), 5, 2))).status, 'ok');
      await assert.rejects(ctx.as('organiser', d => d.query("update public.challenges set status = 'In Progress' where id = $1 returning id", [ch])),
        /score and status are set by the result workflow/);
    });
  });
});

describe('Live shape (baseline + 0001, no results workflow)', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [MIGRATION_0001] }); });

  test('submission is unavailable: the function does not exist', async () => {
    await inTx(db, async ctx => {
      const la = (await ctx.priv(d => d.query("select id from public.leagues where legacy_id = 'seed:A:league'"))).rows[0].id;
      const ch = (await ctx.priv(d => d.query('select id from public.challenges where league_id = $1 limit 1', [la]))).rows[0]?.id
        || 'cccccccc-0000-4000-8000-000000000001';
      const r = await submit(ctx, 'player.a', { p_challenge_id: ch, p_match_id: null, p_home_score: 5, p_away_score: 2, p_games: null, p_my_stats: null });
      assert.deepEqual(r, { status: 'unavailable', message: UNAVAILABLE_SUBMIT_ERROR });
    });
  });
});
