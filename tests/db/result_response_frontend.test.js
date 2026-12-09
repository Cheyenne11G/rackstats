// Opponent confirmation, dispute and withdrawal from the frontend
// (implementation step 4): src/resultResponses.js calls the real
// respond_to_match_result / withdraw_match_result the way PostgREST calls an
// RPC (named arguments, role authenticated with the user's JWT claims), on the
// Staging shape (0001–0005 + 0007–0011) and the Live shape (0001 only).
// Results are read back through the Step 2 data layer. In-memory PGlite;
// never touches Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS, HARDENING, MIGRATION_0001, MIGRATION_0010, MIGRATION_0011 } from '../helpers/db.js';
import { seedIds, addLinkedUser, newChallenge, newMatch, submit1v1, submitTeam, approved1v1, correct, game } from '../helpers/results.js';
import { respondToMatchResult, withdrawMatchResult, UNAVAILABLE_RESPONSE_ERROR, waitingSides } from '../../src/resultResponses.js';
import { fetchLeagueResultVersions, fetchResultDetail, groupResultVersions, fixtureResults, resultDetailKey } from '../../src/results.js';

// PostgREST-shaped client (rpc + the read chain of src/results.js), each call
// run as `user`; resolves like supabase-js and never throws. Calls run one at
// a time (PGlite has one connection; ctx.as uses savepoints).
const queues = new WeakMap();
const serial = (ctx, fn) => {
  const next = (queues.get(ctx) || Promise.resolve()).then(fn, fn);
  queues.set(ctx, next.catch(() => {}));
  return next;
};
const settle = p => p.then(r => ({ data: r, error: null }), err => ({ data: null, error: { code: err.code, message: err.message } }));
const RPC_TYPES = { p_submission_id: 'uuid', p_response: 'text', p_reason: 'text' };
function pgClient(ctx, user) {
  return {
    rpc(name, args) {
      const keys = Object.keys(args);
      const sql = `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}::${RPC_TYPES[k]}`).join(', ')}) as r`;
      return settle(serial(ctx, () => ctx.as(user, db => db.query(sql, keys.map(k => args[k])))).then(r => r.rows[0].r));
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
const confirm = (ctx, user, id) => respondToMatchResult(pgClient(ctx, user), { submissionId: id, response: 'confirmed' }, quiet);
const dispute = (ctx, user, id, reason) => respondToMatchResult(pgClient(ctx, user), { submissionId: id, response: 'disputed', reason }, quiet);
const withdraw = (ctx, user, id) => withdrawMatchResult(pgClient(ctx, user), { submissionId: id }, quiet);
const refused = message => ({ status: 'error', message });

// The fixture's results as `user` sees them through the Step 2 data layer.
async function seen(ctx, user, league, type, fixtureId) {
  const r = await fetchLeagueResultVersions(pgClient(ctx, user), league);
  assert.equal(r.status, 'ready', r.error);
  return fixtureResults(groupResultVersions(r.versions), type, fixtureId);
}
const statusOf = async (ctx, user, league, type, fixtureId, id) =>
  (await seen(ctx, user, league, type, fixtureId)).history.find(v => v.id === id)?.status;

describe('Staging shape (0001–0005 + 0007–0011): confirm, dispute and withdraw', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011] }); });

  test('the opposing player confirms; everyone involved sees it; the details key changes although the id does not', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', ch, 5, 2);
      const before = await seen(ctx, 'player.b', s.la, 'challenge', ch);
      assert.deepEqual(waitingSides(before.open, []), ['away']);
      const keyBefore = resultDetailKey('challenge', ch, before.history);

      assert.deepEqual(await confirm(ctx, 'player.b', id), { status: 'ok', id });
      for (const user of ['player.a', 'player.b', 'organiser']) {
        const fr = await seen(ctx, user, s.la, 'challenge', ch);
        assert.deepEqual([fr.open?.id, fr.open?.status, fr.open?.statusLabel], [id, 'confirmed', 'Confirmed, awaiting approval'], user);
      }
      const after = await seen(ctx, 'player.a', s.la, 'challenge', ch);
      assert.deepEqual(after.history.map(v => v.id), before.history.map(v => v.id));
      assert.notEqual(resultDetailKey('challenge', ch, after.history), keyBefore);
      const d = await fetchResultDetail(pgClient(ctx, 'player.a'), { leagueId: s.la, submissionIds: [id] });
      assert.deepEqual(d.bySubmission[id].responses.map(r => [r.side, r.response, r.respondedPlayerId, r.reason]),
        [['away', 'confirmed', s.p.b, null]]);
      // The fixture itself is unchanged until an organiser approves.
      const fixture = (await ctx.priv(x => x.query('select status from public.challenges where id = $1', [ch]))).rows[0];
      assert.equal(fixture.status, 'Upcoming');
    });
  });

  test('a dispute needs a reason (frontend and database); a valid dispute is recorded with its reason', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', ch, 5, 2);
      for (const reason of ['', '  ', 'ab', ' ab ']) {
        assert.deepEqual(await dispute(ctx, 'player.b', id, reason), refused('A dispute needs a reason of at least 3 characters.'));
      }
      // Bypassing the frontend check: the database refuses too.
      const raw = await pgClient(ctx, 'player.b').rpc('respond_to_match_result', { p_submission_id: id, p_response: 'disputed', p_reason: 'ab' });
      assert.equal(raw.error.message, 'A dispute needs a reason of at least 3 characters.');
      assert.equal(await statusOf(ctx, 'player.b', s.la, 'challenge', ch, id), 'pending_confirmation');

      assert.deepEqual(await dispute(ctx, 'player.b', id, '  It was 5-4  '), { status: 'ok', id });
      assert.equal(await statusOf(ctx, 'organiser', s.la, 'challenge', ch, id), 'disputed');
      const d = await fetchResultDetail(pgClient(ctx, 'player.a'), { leagueId: s.la, submissionIds: [id] });
      assert.deepEqual(d.bySubmission[id].responses.map(r => [r.side, r.response, r.reason]), [['away', 'disputed', 'It was 5-4']]);
      // Disputed: nobody can respond any more.
      assert.deepEqual(await confirm(ctx, 'player.b', id), refused('This result is no longer awaiting confirmation.'));
    });
  });

  test('the submitter, an organiser who did not play, a teammate and an outsider are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', ch, 5, 2);
      assert.deepEqual(await confirm(ctx, 'player.a', id), refused('You cannot respond to your own submission.'));
      assert.deepEqual(await dispute(ctx, 'player.a', id, 'Changed my mind'), refused('You cannot respond to your own submission.'));
      assert.deepEqual(await confirm(ctx, 'organiser', id), refused('You are not an eligible opponent for this result.'));
      assert.deepEqual(await confirm(ctx, 'owner', id), refused('You are not an eligible opponent for this result.'));
      assert.deepEqual(await confirm(ctx, 'outsider', id), refused('Result not found.'));
      assert.equal(await statusOf(ctx, 'organiser', s.la, 'challenge', ch, id), 'pending_confirmation');

      // Team: the organiser is on the submitter's (Red) team; any linked Blue player may respond, even one who did not play.
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const tid = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 1)]);
      assert.deepEqual(await confirm(ctx, 'organiser', tid), refused('You are not an eligible opponent for this result.'));
      const e = await addLinkedUser(ctx, 'player.e', { league: s.la, team: s.blue });
      assert.ok(e.pid);
      assert.deepEqual(await confirm(ctx, 'player.e', tid), { status: 'ok', id: tid });
      assert.equal(await statusOf(ctx, 'player.a', s.la, 'team', m, tid), 'confirmed');
    });
  });

  test('duplicate responses are refused; a correction needs both sides, and the second side can respond', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', ch, 5, 2);
      assert.equal((await confirm(ctx, 'player.b', id)).status, 'ok');
      assert.deepEqual(await confirm(ctx, 'player.b', id), refused('This result is no longer awaiting confirmation.'));

      const ch2 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const v = await approved1v1(ctx, ch2, 5, 3);
      const corr = await correct(ctx, 'owner', v, 5, 4);
      let fr = await seen(ctx, 'player.a', s.la, 'challenge', ch2);
      assert.deepEqual([fr.open.id, fr.open.requiredSides, waitingSides(fr.open, [])], [corr, ['home', 'away'], ['home', 'away']]);
      assert.deepEqual(await confirm(ctx, 'player.a', corr), { status: 'ok', id: corr });           // home side
      assert.equal(await statusOf(ctx, 'player.a', s.la, 'challenge', ch2, corr), 'pending_confirmation');
      assert.deepEqual(await confirm(ctx, 'player.a', corr), refused('Your side has already responded to this result.'));
      const d = await fetchResultDetail(pgClient(ctx, 'player.b'), { leagueId: s.la, submissionIds: [corr] });
      fr = await seen(ctx, 'player.b', s.la, 'challenge', ch2);
      assert.deepEqual(waitingSides(fr.open, d.bySubmission[corr].responses), ['away']);
      assert.deepEqual(await confirm(ctx, 'player.b', corr), { status: 'ok', id: corr });           // second side
      assert.equal(await statusOf(ctx, 'organiser', s.la, 'challenge', ch2, corr), 'confirmed');
    });
  });

  test('the submitter withdraws a pending or disputed result; a new result can then be submitted', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', ch, 5, 2);
      assert.deepEqual(await withdraw(ctx, 'player.b', id), refused('Only the person who submitted this result can withdraw it.'));
      assert.deepEqual(await withdraw(ctx, 'organiser', id), refused('Only the person who submitted this result can withdraw it.'));
      assert.deepEqual(await withdraw(ctx, 'outsider', id), refused('Result not found.'));
      assert.deepEqual(await withdraw(ctx, 'player.a', id), { status: 'ok', id });
      let fr = await seen(ctx, 'player.b', s.la, 'challenge', ch);
      assert.deepEqual([fr.open, fr.history.map(v => v.status)], [null, ['withdrawn']]);

      const id2 = await submit1v1(ctx, 'player.b', ch, 2, 5);                                     // resubmission allowed
      assert.equal((await dispute(ctx, 'player.a', id2, 'Wrong score')).status, 'ok');
      assert.deepEqual(await withdraw(ctx, 'player.b', id2), { status: 'ok', id: id2 });           // disputed → withdrawn
      fr = await seen(ctx, 'organiser', s.la, 'challenge', ch);
      assert.deepEqual(fr.history.map(v => v.status), ['withdrawn', 'withdrawn']);
    });
  });

  test('a confirmed result cannot be withdrawn', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', ch, 5, 2);
      assert.equal((await confirm(ctx, 'player.b', id)).status, 'ok');
      assert.deepEqual(await withdraw(ctx, 'player.a', id), refused('Only a result awaiting confirmation or disputed can be withdrawn.'));
      assert.equal(await statusOf(ctx, 'player.a', s.la, 'challenge', ch, id), 'confirmed');
    });
  });
});

describe('Live shape (baseline + 0001, no results workflow)', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [MIGRATION_0001] }); });

  test('respond and withdraw are unavailable: the functions do not exist', async () => {
    await inTx(db, async ctx => {
      const id = 'aaaaaaaa-0000-4000-8000-000000000001';
      const unavailable = { status: 'unavailable', message: UNAVAILABLE_RESPONSE_ERROR };
      assert.deepEqual(await confirm(ctx, 'player.b', id), unavailable);
      assert.deepEqual(await dispute(ctx, 'player.b', id, 'Wrong score'), unavailable);
      assert.deepEqual(await withdraw(ctx, 'player.a', id), unavailable);
    });
  });
});
