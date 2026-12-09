// Results data layer against the real schema (implementation step 2): the
// exact queries built by src/results.js run the way PostgREST runs them
// (SELECT <columns> FROM <table> WHERE … ORDER BY … as role authenticated with
// the user's JWT claims, under RLS) on the Staging shape (0001–0005 +
// hardening 0007–0011) and on the Live shape (0001 only).
// In-memory PGlite; never touches Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS, HARDENING, MIGRATION_0001, MIGRATION_0010, MIGRATION_0011 } from '../helpers/db.js';
import { seedIds, addLinkedUser, newChallenge, newMatch, submit1v1, submitTeam, respond, review, correct, approved1v1, game } from '../helpers/results.js';
import { fetchLeagueResultVersions, fetchResultDetail, fetchPlayerResultLines, groupResultVersions, fixtureResults } from '../../src/results.js';
import { createPlayerLoader } from '../../src/players.js';

// A PostgREST-shaped client for the read chain used by src/results.js. Each
// awaited query runs as `user` (ctx.as) and resolves like supabase-js:
// { data, error } with the Postgres error code and message, never throwing.
// PGlite has one connection and ctx.as uses savepoints, so concurrent queries
// (Promise.all in the data layer) are run one after another.
const queues = new WeakMap();
const serial = (ctx, fn) => {
  const next = (queues.get(ctx) || Promise.resolve()).then(fn, fn);
  queues.set(ctx, next.catch(() => {}));
  return next;
};
function pgClient(ctx, user) {
  return {
    from(table) {
      const q = { table, columns: '*', where: [], params: [], order: [] };
      const b = {
        select(columns) { q.columns = columns; return b; },
        eq(col, value) { q.params.push(value); q.where.push(`${col} = $${q.params.length}`); return b; },
        in(col, values) { q.params.push(values.map(String)); q.where.push(`${col}::text = any($${q.params.length}::text[])`); return b; },
        order(col, opts = {}) { q.order.push(`${col} ${opts.ascending === false ? 'desc' : 'asc'}`); return b; },
        then(resolve, reject) {
          const sql = `select ${q.columns} from public.${q.table}`
            + (q.where.length ? ` where ${q.where.join(' and ')}` : '')
            + (q.order.length ? ` order by ${q.order.join(', ')}` : '');
          return serial(ctx, () => ctx.as(user, db => db.query(sql, q.params)))
            .then(r => ({ data: r.rows, error: null }), err => ({ data: null, error: { code: err.code, message: err.message } }))
            .then(resolve, reject);
        }
      };
      return b;
    }
  };
}

// The league queries of loadLeagueData in src/RackStats.jsx. Players load
// through the real players loader (src/players.js) for the given environment.
async function loadLeague(client, leagueId, { appEnv = 'live' } = {}) {
  const results = await Promise.all([
    createPlayerLoader({ appEnv }).load(client, leagueId),
    client.from('teams').select('*').eq('league_id', leagueId),
    client.from('venues').select('*').eq('league_id', leagueId),
    client.from('matches').select('*').eq('league_id', leagueId),
    client.from('challenges').select('*').eq('league_id', leagueId)
  ]);
  return results;
}

// v1: approved 1v1 (A vs B); v2: disputed 1v1 (A vs C); v3: pending team (Red vs Green, A vs 04).
async function scenario(ctx) {
  const s = await seedIds(ctx.db);
  const c = await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
  const ch1 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
  const v1 = await submit1v1(ctx, 'player.a', ch1, 5, 3, [{ pots_made: 3, shots_taken: 4 }]);
  await respond(ctx, 'player.b', v1, 'confirmed');
  await review(ctx, 'organiser', v1, 'approve');
  const ch2 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: c.pid });
  const v2 = await submit1v1(ctx, 'player.a', ch2, 5, 1);
  await respond(ctx, 'player.c', v2, 'disputed', 'Wrong score entirely');
  const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.green, raceTo: 3 });
  const v3 = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.a, s.p.p04, 3, 0)]);
  return { s, c, ch1, ch2, m, v1, v2, v3 };
}

describe('Staging shape (0001–0005 + 0007–0011): results read by the frontend', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011] }); });

  test('each reader gets exactly the versions RLS allows; outsiders get a legitimate empty result', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const all = [sc.v1, sc.v2, sc.v3].sort();
      const expected = {
        owner: all, organiser: all,
        'player.a': all,            // participant in all three
        'player.c': all,            // v1 approved; v2 opponent; v3 on the Green team
        'player.b': [sc.v1],        // other player: approved results only
        outsider: []                // not a member of the league
      };
      for (const [user, ids] of Object.entries(expected)) {
        const r = await fetchLeagueResultVersions(pgClient(ctx, user), sc.s.la);
        assert.equal(r.status, 'ready', `${user}: ${r.error}`);
        assert.deepEqual(r.versions.map(v => v.id).sort(), [...ids].sort(), user);
      }
      const org = await fetchLeagueResultVersions(pgClient(ctx, 'organiser'), sc.s.la);
      const groups = groupResultVersions(org.versions);
      assert.equal(fixtureResults(groups, 'challenge', sc.ch1).approved.id, sc.v1);
      const disputed = fixtureResults(groups, 'challenge', sc.ch2).open;
      assert.deepEqual([disputed.id, disputed.status, disputed.statusLabel, disputed.homeScore, disputed.awayScore],
        [sc.v2, 'disputed', 'Disputed, awaiting review', 5, 1]);
      const pending = fixtureResults(groups, 'team', sc.m).open;
      assert.deepEqual([pending.id, pending.fixtureType, pending.status, pending.homeScore, pending.awayScore],
        [sc.v3, 'match', 'pending_confirmation', 1, 0]);
    });
  });

  test('games, stats lines and responses are visible exactly with their version', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const org = await fetchResultDetail(pgClient(ctx, 'organiser'), { leagueId: sc.s.la, submissionIds: [sc.v3] });
      assert.equal(org.status, 'ready');
      assert.deepEqual(org.bySubmission[sc.v3].games.map(g => [g.gameNo, g.homePlayerId, g.awayPlayerId, g.homeFrames, g.awayFrames]),
        [[1, sc.s.p.a, sc.s.p.p04, 3, 0]]);

      const v1 = await fetchResultDetail(pgClient(ctx, 'player.b'), { leagueId: sc.s.la, submissionIds: [sc.v1] });
      assert.equal(v1.status, 'ready');
      assert.deepEqual(v1.bySubmission[sc.v1].responses.map(r => [r.side, r.response, r.respondedPlayerId]), [['away', 'confirmed', sc.s.p.b]]);
      assert.deepEqual(v1.bySubmission[sc.v1].stats.map(s => [s.playerId, s.potsMade, s.shotsTaken]), [[sc.s.p.a, 3, 4]]);

      // Player B may not see v2 or v3: their games, stats and responses are absent, not an error.
      const hidden = await fetchResultDetail(pgClient(ctx, 'player.b'), { leagueId: sc.s.la, submissionIds: [sc.v2, sc.v3] });
      assert.equal(hidden.status, 'ready');
      assert.deepEqual([hidden.games, hidden.stats, hidden.responses], [[], [], []]);
      const outsider = await fetchResultDetail(pgClient(ctx, 'outsider'), { leagueId: sc.s.la, submissionIds: [sc.v1, sc.v2, sc.v3] });
      assert.deepEqual([outsider.status, outsider.games.length + outsider.stats.length + outsider.responses.length], ['ready', 0]);
    });
  });

  test('the approved-results view: approved lines only, with won/frames/stats', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const a = await fetchPlayerResultLines(pgClient(ctx, 'player.b'), { leagueId: sc.s.la, playerId: sc.s.p.a });
      assert.equal(a.status, 'ready');
      assert.deepEqual(a.lines.map(l => [l.submissionId, l.fixtureType, l.side, l.won, l.framesWon, l.framesLost, l.statsRecorded, l.potsMade]),
        [[sc.v1, 'challenge', 'home', true, 5, 3, true, 3]]);       // v2 (disputed) and v3 (pending) are not lines
      const b = await fetchPlayerResultLines(pgClient(ctx, 'organiser'), { leagueId: sc.s.la, playerId: sc.s.p.b });
      assert.deepEqual(b.lines.map(l => [l.side, l.won, l.framesWon, l.framesLost, l.statsRecorded]), [['away', false, 3, 5, false]]);
      const p04 = await fetchPlayerResultLines(pgClient(ctx, 'organiser'), { leagueId: sc.s.la, playerId: sc.s.p.p04 });
      assert.deepEqual([p04.status, p04.lines], ['ready', []]);
      const out = await fetchPlayerResultLines(pgClient(ctx, 'outsider'), { leagueId: sc.s.la, playerId: sc.s.p.a });
      assert.deepEqual([out.status, out.lines], ['ready', []]);
    });
  });

  test('a correction keeps the history: approved + open correction, then superseded + approved', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const v = await approved1v1(ctx, ch, 5, 3);
      const corr = await correct(ctx, 'owner', v, 5, 4);
      let g = fixtureResults(groupResultVersions((await fetchLeagueResultVersions(pgClient(ctx, 'organiser'), s.la)).versions), 'challenge', ch);
      assert.deepEqual([g.approved.id, g.open.id, g.open.isCorrection, g.open.supersedesId, g.supersededBy[v]], [v, corr, true, v, corr]);
      await review(ctx, 'organiser', corr, 'approve', { override: true, reason: 'Approving the owner correction' });
      g = fixtureResults(groupResultVersions((await fetchLeagueResultVersions(pgClient(ctx, 'organiser'), s.la)).versions), 'challenge', ch);
      assert.deepEqual(g.history.map(x => [x.id, x.status]), [[v, 'superseded'], [corr, 'approved']]);
      assert.deepEqual([g.approved.id, g.approved.homeScore, g.approved.awayScore, g.open], [corr, 5, 4, null]);
      // Another member sees only the approved correction.
      const b = await fetchLeagueResultVersions(pgClient(ctx, 'outsider'), s.la);
      assert.deepEqual(b.versions, []);
    });
  });

  test('the explicit column lists work under the 0010 players column privacy (no players columns read)', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      for (const user of ['owner', 'player.a', 'player.b']) {
        assert.equal((await fetchLeagueResultVersions(pgClient(ctx, user), sc.s.la)).status, 'ready', user);
        assert.equal((await fetchResultDetail(pgClient(ctx, user), { leagueId: sc.s.la, submissionIds: [sc.v1, sc.v2, sc.v3] })).status, 'ready', user);
        assert.equal((await fetchPlayerResultLines(pgClient(ctx, user), { leagueId: sc.s.la, playerId: sc.s.p.a })).status, 'ready', user);
      }
      // Sanity: 0010 is in force (a players query asking for user_id is refused).
      const r = await pgClient(ctx, 'player.a').from('players').select('id,user_id').eq('league_id', sc.s.la);
      assert.equal(r.error?.code, '42501');
    });
  });
});

describe('Live shape (baseline + 0001, no results workflow)', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [MIGRATION_0001] }); });

  test('results are unavailable (not empty, not an error) and league loading is unaffected', async () => {
    await inTx(db, async ctx => {
      const la = (await ctx.priv(d => d.query("select id from public.leagues where legacy_id = 'seed:A:league'"))).rows[0].id;
      for (const user of ['owner', 'organiser', 'player.a']) {
        const client = pgClient(ctx, user);
        const versions = await fetchLeagueResultVersions(client, la);
        assert.equal(versions.status, 'unavailable', `${user}: ${versions.error}`);
        assert.deepEqual(versions.versions, []);
        const detail = await fetchResultDetail(client, { leagueId: la, submissionIds: ['aaaaaaaa-0000-4000-8000-000000000001'] });
        assert.equal(detail.status, 'unavailable', `${user}: ${detail.error}`);
        const lines = await fetchPlayerResultLines(client, { leagueId: la, playerId: 'aaaaaaaa-0000-4000-8000-000000000002' });
        assert.equal(lines.status, 'unavailable', `${user}: ${lines.error}`);

        // After every results query failed, the league queries still succeed (Live: the players
        // loader falls back to the base columns because archived_at does not exist).
        const league = await loadLeague(client, la);
        assert.deepEqual(league.map(r => r.error), [null, null, null, null, null], user);
        const [players, teams, , matches] = league;
        assert.ok(players.data.length > 0 && teams.data.length > 0 && matches.data.length > 0, user);
      }
    });
  });
});
