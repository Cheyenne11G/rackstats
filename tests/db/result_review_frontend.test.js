// Organiser result review from the frontend (implementation step 5b):
// src/resultReview.js calls the real organiser_review_match_result the way
// PostgREST calls an RPC (named arguments, role authenticated with the user's
// JWT claims), on the Staging shape (0001–0005 + 0007–0011) and the Live shape
// (baseline + 0001, which still has the old five-argument function). Results,
// fixtures and players are read back as a league member, the way the app
// refreshes them. In-memory PGlite; never touches Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS, HARDENING, MIGRATION_0001, MIGRATION_0010, MIGRATION_0011 } from '../helpers/db.js';
import { seedIds, addLinkedUser, newChallenge, submit1v1, respond, approved1v1, correct } from '../helpers/results.js';
import { approveResult, overrideApproveResult, rejectResult, reviewActions, UNAVAILABLE_REVIEW_ERROR } from '../../src/resultReview.js';
import { fetchLeagueResultVersions, groupResultVersions, fixtureResults, resultDetailKey, VERSION_COLUMNS } from '../../src/results.js';

// PostgREST-shaped client (rpc + a read chain), each call run as `user`;
// resolves like supabase-js and never throws. Calls run one at a time.
const queues = new WeakMap();
const serial = (ctx, fn) => {
  const next = (queues.get(ctx) || Promise.resolve()).then(fn, fn);
  queues.set(ctx, next.catch(() => {}));
  return next;
};
const settle = p => p.then(r => ({ data: r, error: null }), err => ({ data: null, error: { code: err.code, message: err.message } }));
const RPC_TYPES = { p_submission_id: 'uuid', p_decision: 'text', p_override: 'boolean', p_reason: 'text' };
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
const approve = (ctx, user, id) => approveResult(pgClient(ctx, user), { submissionId: id }, quiet);
const override = (ctx, user, id, reason) => overrideApproveResult(pgClient(ctx, user), { submissionId: id, reason }, quiet);
const reject = (ctx, user, id, reason) => rejectResult(pgClient(ctx, user), { submissionId: id, reason }, quiet);
const ok = id => ({ status: 'ok', id });
const refused = message => ({ status: 'error', message });

// What a reader sees through the Step 2 data layer.
async function seen(ctx, user, league, fixtureId) {
  const r = await fetchLeagueResultVersions(pgClient(ctx, user), league);
  assert.equal(r.status, 'ready', r.error);
  return fixtureResults(groupResultVersions(r.versions), 'challenge', fixtureId);
}
// The fixture and player rows as a member reads them (app-style explicit columns).
const one = async (ctx, user, table, columns, id) => {
  const r = await pgClient(ctx, user).from(table).select(columns).eq('id', id);
  assert.equal(r.error, null, r.error?.message);
  return r.data[0];
};
const fixture = (ctx, user, id) => one(ctx, user, 'challenges', 'id,status,score_a,score_b', id);
const totals = (ctx, user, id) => one(ctx, user, 'players', 'id,played,wins,losses,frames_won,frames_lost', id);

describe('Staging shape (0001–0005 + 0007–0011): approve, override and reject', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011] }); });

  test('approving a confirmed result: Finished with the score, totals updated, status reloads under the same id', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await respond(ctx, 'player.b', id, 'confirmed');
      const before = await seen(ctx, 'organiser', s.la, c);
      assert.deepEqual(reviewActions(before.open, { canReview: true }), ['approve', 'reject']);
      const playerBefore = await totals(ctx, 'player.b', s.p.a);

      assert.deepEqual(await approve(ctx, 'organiser', id), ok(id));

      const after = await seen(ctx, 'organiser', s.la, c);
      assert.equal(after.approved.id, id);
      assert.equal(after.open, null);
      assert.equal(after.approved.overrideReason, null);
      assert.notEqual(resultDetailKey('challenge', c, after.history), resultDetailKey('challenge', c, before.history));
      assert.deepEqual(reviewActions(after.approved, { canReview: true }), []);
      const f = await fixture(ctx, 'player.b', c);
      assert.deepEqual([f.status, f.score_a, f.score_b], ['Finished', 5, 3]);
      const p = await totals(ctx, 'player.b', s.p.a);
      assert.deepEqual([p.played - playerBefore.played, p.wins - playerBefore.wins, p.frames_won - playerBefore.frames_won], [1, 1, 5]);
      // A second review of the same version is refused by the database.
      assert.deepEqual(await approve(ctx, 'owner', id), refused('This result has already been finalised.'));
    });
  });

  test('a normal approval of a pending result gets the database override message', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      assert.deepEqual(await approve(ctx, 'organiser', id),
        refused('This result is pending_confirmation; approving it needs an explicit override with a reason.'));
      assert.equal((await seen(ctx, 'organiser', s.la, c)).open.status, 'pending_confirmation');
    });
  });

  test('override approval of pending and disputed results; the reason loads for an ordinary member', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c1 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const pending = await submit1v1(ctx, 'player.a', c1, 5, 3);
      assert.deepEqual(reviewActions((await seen(ctx, 'organiser', s.la, c1)).open, { canReview: true }), ['override', 'reject']);
      // Short reasons never reach the database.
      assert.deepEqual(await override(ctx, 'organiser', pending, '  too short '),
        refused('An override needs a reason of at least 10 characters.'));
      assert.deepEqual(await override(ctx, 'organiser', pending, '  Opponent unreachable for a week  '), ok(pending));

      const c2 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const disputed = await submit1v1(ctx, 'player.a', c2, 5, 3);
      await respond(ctx, 'player.b', disputed, 'disputed', 'It was 5-4');
      assert.deepEqual(reviewActions((await seen(ctx, 'owner', s.la, c2)).open, { canReview: true }), ['override', 'reject']);
      assert.deepEqual(await override(ctx, 'owner', disputed, 'Referee confirmed the 5-3 score'), ok(disputed));

      // An ordinary member (outside the fixtures) sees the approved versions with
      // their override reasons; the reviewer's account id is never selected.
      await addLinkedUser(ctx, 'member.plain', { league: s.la });
      const m1 = await seen(ctx, 'member.plain', s.la, c1);
      assert.equal(m1.approved.overrideReason, 'Opponent unreachable for a week');
      assert.equal((await seen(ctx, 'member.plain', s.la, c2)).approved.overrideReason, 'Referee confirmed the 5-3 score');
      assert.ok(!VERSION_COLUMNS.split(',').includes('organiser_reviewed_by'));
      assert.ok(!('organiser_reviewed_by' in m1.approved) && !('organiserReviewedBy' in m1.approved));
      assert.equal((await fixture(ctx, 'player.a', c2)).status, 'Finished');
    });
  });

  test('rejection: reason rules, fixture unchanged, resubmission possible; works for pending, confirmed and disputed', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      for (const state of ['pending_confirmation', 'confirmed', 'disputed']) {
        const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
        const id = await submit1v1(ctx, 'player.a', c, 5, 3);
        if (state === 'confirmed') await respond(ctx, 'player.b', id, 'confirmed');
        if (state === 'disputed') await respond(ctx, 'player.b', id, 'disputed', 'It was 5-4');
        assert.ok(reviewActions((await seen(ctx, 'organiser', s.la, c)).open, { canReview: true }).includes('reject'));
        const fixtureBefore = await fixture(ctx, 'player.a', c);
        const totalsBefore = await totals(ctx, 'player.a', s.p.a);
        assert.deepEqual(await reject(ctx, 'organiser', id, '123456789'), refused('A rejection needs a reason of at least 10 characters.'));
        assert.deepEqual(await reject(ctx, 'organiser', id, ' Match was not played on this date '), ok(id), state);
        const after = await seen(ctx, 'organiser', s.la, c);
        assert.equal(after.open, null);
        const v = after.history.find(x => x.id === id);
        assert.deepEqual([v.status, v.reviewReason], ['rejected', 'Match was not played on this date']);
        assert.deepEqual(await fixture(ctx, 'player.a', c), fixtureBefore);
        assert.deepEqual(await totals(ctx, 'player.a', s.p.a), totalsBefore);
        assert.deepEqual(await reject(ctx, 'owner', id, 'Rejecting the same result twice'), refused('This result has already been finalised.'));
        assert.ok(await submit1v1(ctx, 'player.a', c, 5, 4));
      }
    });
  });

  test('refusals are shown as the database words them: players, participants (D5), correction author (D11)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      // Players cannot review.
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await respond(ctx, 'player.b', id, 'confirmed');
      for (const user of ['player.a', 'player.b']) {
        assert.deepEqual(await approve(ctx, user, id), refused('Only league owners and organisers can review results.'));
        assert.deepEqual(await reject(ctx, user, id, 'I would rather not have this'), refused('Only league owners and organisers can review results.'));
      }
      // An organiser who played in the fixture (D5).
      const own = await newChallenge(ctx, { league: s.la, a: s.p.organiser, b: s.p.b });
      const ownId = await submit1v1(ctx, 'player.b', own, 5, 2);
      const d5 = refused('You took part in this fixture, so another owner or organiser must review it.');
      assert.deepEqual(await override(ctx, 'organiser', ownId, 'Approving my own match result'), d5);
      assert.deepEqual(await reject(ctx, 'organiser', ownId, 'Rejecting my own match result'), d5);
      assert.deepEqual(await override(ctx, 'owner', ownId, 'Organiser confirmed in person'), ok(ownId));
      // The author of a correction cannot override-approve it (D11); another organiser can.
      const c2 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const orig = await approved1v1(ctx, c2, 5, 3);
      const corr = await correct(ctx, 'owner', orig, 5, 4);
      assert.deepEqual(await override(ctx, 'owner', corr, 'Approving my own correction'),
        refused('You proposed this correction, so another owner or organiser must approve it with an override.'));
      assert.deepEqual(await override(ctx, 'organiser', corr, 'Video shows 5-4 was correct'), ok(corr));
      const f = await fixture(ctx, 'player.a', c2);
      assert.deepEqual([f.status, f.score_a, f.score_b], ['Finished', 5, 4]);
    });
  });
});

describe('Live shape (baseline + 0001: only the old five-argument function exists)', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: [MIGRATION_0001] }); });

  test('every review action is unavailable: the four named arguments never match the old function', async () => {
    await inTx(db, async ctx => {
      const id = 'aaaaaaaa-0000-4000-8000-000000000001';
      const unavailable = { status: 'unavailable', message: UNAVAILABLE_REVIEW_ERROR };
      assert.deepEqual(await approve(ctx, 'organiser', id), unavailable);
      assert.deepEqual(await override(ctx, 'organiser', id, 'Opponent unreachable for a week'), unavailable);
      assert.deepEqual(await reject(ctx, 'organiser', id, 'Match was not played on this date'), unavailable);
      // The old function itself is still there on this shape.
      const old = await ctx.priv(db => db.query(
        "select to_regprocedure('public.organiser_review_match_result(uuid, text, integer, integer, text)') is not null as present"));
      assert.equal(old.rows[0].present, true);
    });
  });
});
