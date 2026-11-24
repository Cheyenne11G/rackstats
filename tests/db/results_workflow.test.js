// Match-result workflow (plan v4): submission eligibility, race-to rules, team
// games, per-game stats, responses, withdrawal, review with override (D4),
// participant rule (D5), correction author rule (D11), corrections, reversal
// and the fixture lock. In-memory PGlite only; never touches Supabase.
//
// LIMITATION: PGlite has a single connection, so two truly concurrent
// submissions cannot be run here. Concurrency safety is covered by testing
// the partial unique indexes directly (a second open version is rejected by
// the database itself) and by the FOR UPDATE locks in the functions; real
// parallel transactions are NOT exercised by this suite.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS } from '../helpers/db.js';
import {
  seedIds, addLinkedUser, newChallenge, newMatch, submit1v1, submitTeam, myStats, respond, withdraw,
  review, correct, reverse, archivePlayer, approved1v1, version, playerRow, auditFor, fixtureRow,
  assertInvariant, game
} from '../helpers/results.js';

let db;
before(async () => { db = await buildDb({ migrations: RESULTS }); });

const PART = /You took part in this fixture/;

describe('submission eligibility (requirement 1, D8)', () => {
  test('a 1v1 participant can submit; the version records the opposing side and participants', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      const v = await version(ctx, id);
      assert.equal(v.status, 'pending_confirmation');
      assert.deepEqual(v.required_sides, ['away']);
      assert.equal(v.created_via, 'player');
      assert.deepEqual([...v.participant_user_ids].sort(), [s.u.a, s.u.b].sort());
      assert.deepEqual((await auditFor(ctx, id)).map(r => r.action), ['submitted']);
      await assertInvariant(ctx);
    });
  });

  test('non-participants, outsiders, unlinked accounts and other leagues are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await assert.rejects(submit1v1(ctx, 'organiser', c, 5, 3), /not a player in this 1v1/);
      await assert.rejects(submit1v1(ctx, 'outsider', c, 5, 3), /Fixture not found/);
      await assert.rejects(submit1v1(ctx, 'owner', c, 5, 3), /not linked to this league/);
      const cb = await newChallenge(ctx, { league: s.lb, a: s.p.out01, b: s.p.out02 });
      await assert.rejects(submit1v1(ctx, 'player.a', cb, 5, 3), /Fixture not found/);
    });
  });

  test('finished, cancelled, race-to-less and too-early fixtures are refused; 59 minutes early is allowed', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const mk = opts => newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, ...opts });
      await assert.rejects(submit1v1(ctx, 'player.a', await mk({ status: 'Finished' }), 5, 3), /already finished/);
      await assert.rejects(submit1v1(ctx, 'player.a', await mk({ status: 'cancelled' }), 5, 3), /cancelled/);
      await assert.rejects(submit1v1(ctx, 'player.a', await mk({ raceTo: null }), 5, 3), /Set the race-to value/);
      await assert.rejects(submit1v1(ctx, 'player.a', await mk({ date: new Date(Date.now() + 2 * 3600e3).toISOString() }), 5, 3),
        /one hour before the scheduled start/);
      const soon = await mk({ date: new Date(Date.now() + 59 * 60e3).toISOString() });
      assert.ok(await submit1v1(ctx, 'player.a', soon, 5, 3));
    });
  });

  test('a second submission is refused while one is open or approved; the unique index is a backstop', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(submit1v1(ctx, 'player.b', c, 3, 5), /already awaiting confirmation/);
      await assert.rejects(ctx.priv(d => d.query(
        `insert into public.match_result_submissions (league_id, challenge_id, submitted_by_user_id, submitted_by_player_id,
           home_score, away_score, status, created_via, required_sides)
         values ($1, $2, $3, $4, 5, 1, 'pending_confirmation', 'player', '{home}')`, [s.la, c, s.u.b, s.p.b])),
        /mrs_one_open_per_challenge/);
      await respond(ctx, 'player.b', id, 'confirmed');
      await review(ctx, 'organiser', id, 'approve');
      await assert.rejects(submit1v1(ctx, 'player.b', c, 3, 5), /already finished|already awaiting/);
    });
  });

  test('archived submitters and fixtures with an archived player are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await archivePlayer(ctx, 'organiser', s.p.b);
      await assert.rejects(submit1v1(ctx, 'player.a', c, 5, 3), /archived/);
      await assert.rejects(submit1v1(ctx, 'player.b', c, 3, 5), /Your player profile is archived/);
    });
  });
});

describe('scores and race-to (requirement 5)', () => {
  test('1v1: the winner must reach race-to exactly, no draws, no negatives', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 5 });
      await assert.rejects(submit1v1(ctx, 'player.a', c, 4, 2), /winner must reach the race-to value of 5/);
      await assert.rejects(submit1v1(ctx, 'player.a', c, 6, 5), /winner must reach/);
      await assert.rejects(submit1v1(ctx, 'player.a', c, 5, 5), /draw/);
      await assert.rejects(submit1v1(ctx, 'player.a', c, 5, -1), /negative/);
      await assert.rejects(submit1v1(ctx, 'player.a', c, null, 3), /enter both scores/);
      assert.ok(await submit1v1(ctx, 'player.a', c, 4, 5));
    });
  });

  test('team: valid games are accepted and the team score is games won (D1)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3, gamesCount: 3 });
      const games = [game(1, s.p.a, s.p.b, 3, 1), game(2, s.p.p01, s.p.p02, 1, 3), game(3, s.p.a, s.p.p03, 3, 0)];
      const id = await submitTeam(ctx, 'player.a', m, 2, 1, games);
      const rows = await ctx.priv(d => d.query('select game_no, home_frames, away_frames from public.match_result_games where submission_id = $1 order by game_no', [id]));
      assert.equal(rows.rows.length, 3);
      assert.deepEqual((await version(ctx, id)).required_sides, ['away']);
    });
  });

  test('team: numbering gaps, wrong game count, wrong team, race-to, score mismatch and malformed games are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3, gamesCount: 2 });
      const ok1 = game(1, s.p.a, s.p.b, 3, 1);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 1, 1, [ok1, game(3, s.p.p01, s.p.p02, 1, 3)]), /numbered 1 to 2/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 1, 0, [ok1]), /has 2 games; 1 were entered/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 2, 0, [ok1, game(2, s.p.p04, s.p.p02, 3, 0)]), /not on the home team/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 2, 0, [ok1, game(2, s.p.p01, s.p.out01, 3, 0)]), /not in this league/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 2, 0, [ok1, game(2, s.p.p01, s.p.p02, 4, 0)]), /Game 2: the winner must reach/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 2, 0, [ok1, game(2, s.p.p01, s.p.p02, 1, 3)]), /team score must equal games won \(1 – 1\)/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 2, 0, [ok1, { game_no: 2, home_player_id: s.p.p01 }]), /Each game needs exactly/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 2, 0, [ok1, game(2, 'not-a-uuid', s.p.p02, 3, 0)]), /must be a player id/);
      await assert.rejects(submitTeam(ctx, 'player.a', m, 1, 0, null), /at least one game/);
    });
  });

  test('team: players not on either team cannot submit', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      await assert.rejects(submitTeam(ctx, 'player.c', m, 1, 0, [game(1, s.p.a, s.p.b, 3, 1)]), /not on either team/);
    });
  });
});

describe('stats lines (requirements 6 and 9, D9, D12)', () => {
  test('invalid stats are refused: unknown keys, fractions, negatives, strings, nested objects', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      for (const [bad, re] of [
        [{ golden: 1 }, /Unknown statistic: golden/],
        [{ pots_made: 1.5 }, /whole number/],
        [{ pots_made: -1 }, /whole number of 0 or more/],
        [{ pots_made: '3' }, /whole number/],
        [{ player_a: { pots_made: 3 } }, /Unknown statistic: player_a/],
        [{ pots_made: 4, shots_taken: 3 }, /Pots made \(4\) cannot exceed shots taken \(3\)/]
      ]) {
        await assert.rejects(myStats(ctx, 'player.b', id, null, bad), re, JSON.stringify(bad));
      }
    });
  });

  test('limits are enforced per game at their exact boundaries', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 5 });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3); // A: F=5, P=8
      const L = st => myStats(ctx, 'player.a', id, null, st);
      assert.ok(await L({ golden_breaks: 5, successful_breaks: 5 }));
      await assert.rejects(L({ golden_breaks: 6, successful_breaks: 8 }), /Golden breaks \(6\) cannot exceed frames won \(5\)/);
      await assert.rejects(L({ run_out_bnf: 6, successful_breaks: 8 }), /Break-and-runs \(6\) cannot exceed frames won/);
      assert.ok(await L({ golden_breaks: 2, run_out_bnf: 3, successful_breaks: 5 }));
      await assert.rejects(L({ golden_breaks: 3, run_out_bnf: 3, successful_breaks: 8 }), /plus break-and-runs \(6\)/);
      await assert.rejects(L({ golden_breaks: 2, run_out_bnf: 2, successful_breaks: 3 }), /plus break-and-runs \(4\) cannot exceed frames won \(5\) or successful breaks \(3\)/);
      assert.ok(await L({ successful_breaks: 5, dry_breaks: 3 }));
      await assert.rejects(L({ successful_breaks: 5, dry_breaks: 4 }), /Successful plus dry breaks \(9\) cannot exceed frames played \(8\)/);
      assert.ok(await L({ pots_made: 30, shots_taken: 30 }));
      const B = await myStats(ctx, 'player.b', id, null, { golden_breaks: 3, successful_breaks: 3 }); // B: F=3
      assert.ok(B);
      await assert.rejects(myStats(ctx, 'player.b', id, null, { golden_breaks: 4, successful_breaks: 4 }), /cannot exceed frames won \(3\)/);
    });
  });

  test('team: a player enters one line per game they played; limits use that game only', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 2, 1,
        [game(1, s.p.a, s.p.b, 3, 1), game(2, s.p.p01, s.p.p02, 1, 3), game(3, s.p.a, s.p.p03, 3, 0)]);
      assert.ok(await myStats(ctx, 'player.a', id, 1, { golden_breaks: 3, successful_breaks: 3 }));
      assert.ok(await myStats(ctx, 'player.a', id, 3, { golden_breaks: 1, successful_breaks: 2 }));
      // 4 golden breaks would fit A's fixture total (6 frames won) but not game 1 (3).
      await assert.rejects(myStats(ctx, 'player.a', id, 1, { golden_breaks: 4, successful_breaks: 4 }), /cannot exceed frames won \(3\)/);
      await assert.rejects(myStats(ctx, 'player.a', id, 2, { pots_made: 1, shots_taken: 1 }), /did not play game 2/);
      await assert.rejects(myStats(ctx, 'player.a', id, null, { pots_made: 1, shots_taken: 1 }), /must name the game number/);
      await assert.rejects(myStats(ctx, 'player.a', id, 9, { pots_made: 1, shots_taken: 1 }), /Game 9 does not exist/);
      assert.ok(await myStats(ctx, 'player.b', id, 1, { dry_breaks: 2 }));
      await assert.rejects(myStats(ctx, 'organiser', id, 1, { dry_breaks: 1 }), /did not play game 1/);
      await assert.rejects(myStats(ctx, 'outsider', id, 1, { dry_breaks: 1 }), /Result not found/);
      const lines = await ctx.priv(d => d.query('select player_id, game_no, entered_by_role from public.match_result_player_stats where submission_id = $1 order by game_no, player_id', [id]));
      assert.equal(lines.rows.length, 3);
      assert.ok(lines.rows.every(r => r.entered_by_role === 'player'));
    });
  });

  test('the submitter can include their own stats; replacing a line works; stats lock once approved', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3, [{ pots_made: 20, shots_taken: 30 }]);
      await myStats(ctx, 'player.a', id, null, { pots_made: 22, shots_taken: 30 });
      const line = await ctx.priv(d => d.query('select pots_made from public.match_result_player_stats where submission_id = $1', [id]));
      assert.deepEqual(line.rows, [{ pots_made: 22 }]);
      await respond(ctx, 'player.b', id, 'confirmed');
      assert.ok(await myStats(ctx, 'player.b', id, null, { pots_made: 10, shots_taken: 20 }), 'still open while confirmed');
      await review(ctx, 'organiser', id, 'approve');
      await assert.rejects(myStats(ctx, 'player.b', id, null, { pots_made: 11, shots_taken: 20 }), /only be entered while the result is awaiting/);
    });
  });
});

describe('responses (requirement 2, D3)', () => {
  test('the opponent confirms; the submitter cannot respond; each side responds once', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(respond(ctx, 'player.a', id, 'confirmed'), /your own submission/);
      await assert.rejects(respond(ctx, 'organiser', id, 'confirmed'), /not an eligible opponent/);
      await assert.rejects(respond(ctx, 'outsider', id, 'confirmed'), /Result not found/);
      await assert.rejects(respond(ctx, 'player.b', id, 'maybe'), /confirmed or disputed/);
      await respond(ctx, 'player.b', id, 'confirmed');
      assert.equal((await version(ctx, id)).status, 'confirmed');
      await assert.rejects(respond(ctx, 'player.b', id, 'disputed', 'changed my mind'), /no longer awaiting confirmation/);
    });
  });

  test('a dispute needs a reason and makes the result disputed', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(respond(ctx, 'player.b', id, 'disputed'), /A dispute needs a reason/);
      await respond(ctx, 'player.b', id, 'disputed', 'It was 5-4');
      assert.equal((await version(ctx, id)).status, 'disputed');
      const r = await ctx.priv(d => d.query('select side, response, reason from public.match_result_responses where submission_id = $1', [id]));
      assert.deepEqual(r.rows, [{ side: 'away', response: 'disputed', reason: 'It was 5-4' }]);
    });
  });

  test('team: any linked player on the opposing team can respond; a teammate cannot', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await addLinkedUser(ctx, 'player.e', { league: s.la, team: s.blue });
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 2)]);
      await assert.rejects(respond(ctx, 'organiser', id, 'confirmed'), /not an eligible opponent/); // same team as submitter
      await respond(ctx, 'player.e', id, 'confirmed'); // Blue player who did not play
      assert.equal((await version(ctx, id)).status, 'confirmed');
      await assert.rejects(respond(ctx, 'player.b', id, 'confirmed'), /no longer awaiting/);
    });
  });
});

describe('withdrawal', () => {
  test('only the submitter withdraws a pending or disputed result; the fixture is then free', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(withdraw(ctx, 'player.b', id), /Only the person who submitted/);
      await respond(ctx, 'player.b', id, 'disputed', 'Wrong score');
      await withdraw(ctx, 'player.a', id, 'Entered the wrong score');
      assert.equal((await version(ctx, id)).status, 'withdrawn');
      const id2 = await submit1v1(ctx, 'player.b', c, 4, 5);
      await respond(ctx, 'player.a', id2, 'confirmed');
      await assert.rejects(withdraw(ctx, 'player.b', id2), /Only a result awaiting confirmation or disputed/);
    });
  });
});

describe('organiser review (requirements 2, 3, 7, D4)', () => {
  test('approving a confirmed result finishes the fixture and updates totals', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await approved1v1(ctx, c, 5, 3);
      const v = await version(ctx, id);
      assert.equal(v.status, 'approved');
      assert.equal(v.override_reason, null);
      const f = await fixtureRow(ctx, 'challenge', c);
      assert.deepEqual([f.status, f.score_a, f.score_b], ['Finished', 5, 3]);
      assert.equal((await playerRow(ctx, s.p.a)).wins, 1);
      assert.deepEqual((await auditFor(ctx, id)).map(r => r.action), ['submitted', 'confirmed', 'approved']);
      await assertInvariant(ctx);
    });
  });

  test('pending or disputed results need an explicit override with a reason, which is fully audited', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(review(ctx, 'organiser', id, 'approve'), /pending_confirmation; approving it needs an explicit override/);
      await assert.rejects(review(ctx, 'organiser', id, 'approve', { override: true }), /An override needs a reason/);
      await assert.rejects(review(ctx, 'organiser', id, 'approve', { override: true, reason: 'too short' }), /at least 10/);
      await review(ctx, 'organiser', id, 'approve', { override: true, reason: 'Opponent unreachable for a week' });
      const v = await version(ctx, id);
      assert.equal(v.status, 'approved');
      assert.equal(v.override_reason, 'Opponent unreachable for a week');
      const log = (await auditFor(ctx, id)).at(-1);
      assert.equal(log.action, 'approved_override');
      assert.equal(log.reason, 'Opponent unreachable for a week');
      assert.equal(log.details.previous_status, 'pending_confirmation');
      assert.deepEqual(log.details.waiting_sides, ['away']);
    });
  });

  test('approving a disputed result by override records the dispute in the audit details', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await respond(ctx, 'player.b', id, 'disputed', 'It was 5-4');
      await assert.rejects(review(ctx, 'owner', id, 'approve'), /disputed; approving it needs an explicit override/);
      await review(ctx, 'owner', id, 'approve', { override: true, reason: 'Referee confirmed the 5-3 score' });
      const log = (await auditFor(ctx, id)).at(-1);
      assert.equal(log.action, 'approved_override');
      assert.equal(log.details.previous_status, 'disputed');
      assert.deepEqual(log.details.responses, [{ side: 'away', response: 'disputed', reason: 'It was 5-4' }]);
      assert.deepEqual(log.details.waiting_sides, []);
    });
  });

  test('rejection needs a reason; the fixture can then be resubmitted', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(review(ctx, 'organiser', id, 'reject'), /A rejection needs a reason/);
      await review(ctx, 'organiser', id, 'reject', { reason: 'Match was not played on this date' });
      const v = await version(ctx, id);
      assert.equal(v.status, 'rejected');
      assert.equal(v.review_reason, 'Match was not played on this date');
      await assert.rejects(review(ctx, 'organiser', id, 'approve'), /already been finalised/);
      const id2 = await submit1v1(ctx, 'player.a', c, 5, 4);
      assert.notEqual(id2, id);
    });
  });

  test('players cannot review; decisions must be approve or reject', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(review(ctx, 'player.b', id, 'approve'), /Only league owners and organisers/);
      await assert.rejects(review(ctx, 'outsider', id, 'approve'), /Only league owners and organisers/);
      await assert.rejects(review(ctx, 'organiser', id, 'approved'), /approve or reject/);
    });
  });
});

describe('D5: participants may not review, override, correct or reverse', () => {
  const ACTIONS = [
    ['approve', (ctx, u, id) => review(ctx, u, id, 'approve')],
    ['reject', (ctx, u, id) => review(ctx, u, id, 'reject', { reason: 'Rejecting this result now' })],
    ['override', (ctx, u, id) => review(ctx, u, id, 'approve', { override: true, reason: 'Override for the participant test' })],
    ['correct', (ctx, u, id) => correct(ctx, u, id, 5, 1)],
    ['reverse', (ctx, u, id) => reverse(ctx, u, id)]
  ];
  const expectAllRefused = async (ctx, user, id) => {
    for (const [name, act] of ACTIONS) await assert.rejects(act(ctx, user, id), PART, name);
  };
  // Crafts a version directly (as the owner role) so that exactly one rule applies.
  const craft = (ctx, cols) => ctx.priv(async d => (await d.query(
    `insert into public.match_result_submissions (league_id, challenge_id, match_id, submitted_by_user_id,
       submitted_by_player_id, home_score, away_score, status, created_via, required_sides, participant_user_ids)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'player', '{away}', $9) returning id`,
    [cols.league, cols.challenge ?? null, cols.match ?? null, cols.byUser, cols.byPlayer, cols.home, cols.away,
     cols.status ?? 'pending_confirmation', cols.participants ?? []])).rows[0].id);
  const participant = (ctx, type, fixture, uid) => ctx.priv(async d =>
    (await d.query('select public._is_fixture_participant($1, $2, $3) as p', [type, fixture, uid])).rows[0].p);

  test('(a) linked player is player A or B of the 1v1 — owners included', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const owner = await ctx.priv(async d => (await d.query(
        "insert into public.players (league_id, user_id, name) values ($1, $2, 'Owner Player') returning id", [s.la, s.u.owner])).rows[0].id);
      const c = await newChallenge(ctx, { league: s.la, a: owner, b: s.p.b });
      const id = await craft(ctx, { league: s.la, challenge: c, byUser: s.u.b, byPlayer: s.p.b, home: 5, away: 3 });
      assert.equal(await participant(ctx, 'challenge', c, s.u.owner), true);
      await expectAllRefused(ctx, 'owner', id);
      await review(ctx, 'organiser', id, 'approve', { override: true, reason: 'Non-participant organiser approves' });
    });
  });

  test('(b) linked player is on either team of the team fixture', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.green, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p04, 3, 0)]);
      // Isolate rule (b): clear the roster snapshot (F1) so only the current team matches.
      assert.equal((await version(ctx, id)).participant_user_ids.includes(s.u.organiser), true, 'F1 roster snapshot');
      await ctx.priv(d => d.query("update public.match_result_submissions set participant_user_ids = '{}' where id = $1", [id]));
      await expectAllRefused(ctx, 'organiser', id); // organiser is on Red
      await review(ctx, 'owner', id, 'approve', { override: true, reason: 'Owner is not on either team' });
    });
  });

  test('(c) linked player appears in any game of any version — even only an older rejected one', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.blue, away: s.green, raceTo: 3 });
      const old = await craft(ctx, { league: s.la, match: m, byUser: s.u.b, byPlayer: s.p.b, home: 1, away: 0 });
      await ctx.priv(d => d.query("update public.match_result_submissions set status = 'rejected', review_reason = 'crafted' where id = $1", [old]));
      await ctx.priv(d => d.query(`insert into public.match_result_games (submission_id, league_id, game_no, home_player_id, away_player_id, home_frames, away_frames)
        values ($1, $2, 1, $3, $4, 3, 0)`, [old, s.la, s.p.organiser, s.p.p04]));
      const cur = await craft(ctx, { league: s.la, match: m, byUser: s.u.b, byPlayer: s.p.b, home: 1, away: 0 });
      assert.equal(await participant(ctx, 'match', m, s.u.organiser), true);
      await expectAllRefused(ctx, 'organiser', cur);
    });
  });

  test('(d) linked player is the submitter or a responder of any version', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.blue, away: s.green, raceTo: 3 });
      // submitted_by_player_id = organiser's player, but the user id is someone else's.
      const id = await craft(ctx, { league: s.la, match: m, byUser: s.u.b, byPlayer: s.p.organiser, home: 1, away: 0 });
      assert.equal(await participant(ctx, 'match', m, s.u.organiser), true);
      await expectAllRefused(ctx, 'organiser', id);

      const m2 = await newMatch(ctx, { league: s.la, home: s.blue, away: s.green, raceTo: 3 });
      const id2 = await craft(ctx, { league: s.la, match: m2, byUser: s.u.b, byPlayer: s.p.b, home: 1, away: 0 });
      await ctx.priv(d => d.query(`insert into public.match_result_responses (submission_id, league_id, side, response, responded_by_user_id, responded_player_id)
        values ($1, $2, 'away', 'confirmed', $3, $4)`, [id2, s.la, s.u.b, s.p.organiser]));
      assert.equal(await participant(ctx, 'match', m2, s.u.organiser), true);
      await expectAllRefused(ctx, 'organiser', id2);
    });
  });

  test('(e) the user is in a version snapshot (participant_user_ids) even with no linked player', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.blue, away: s.green, raceTo: 3 });
      const id = await craft(ctx, { league: s.la, match: m, byUser: s.u.b, byPlayer: s.p.b, home: 1, away: 0, participants: [s.u.owner] });
      assert.equal(await participant(ctx, 'match', m, s.u.owner), true);
      await expectAllRefused(ctx, 'owner', id);
      assert.equal(await participant(ctx, 'match', m, s.u.organiser), false);
    });
  });

  test('a team move does not escape D5; unlinking a player with history is blocked; archived players count', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.organiser, s.p.b, 3, 1)]);
      await respond(ctx, 'player.b', id, 'confirmed');
      await review(ctx, 'owner', id, 'approve');
      await ctx.as('organiser', d => d.query('update public.players set team_id = $1 where id = $2', [s.green, s.p.organiser]));
      await assert.rejects(reverse(ctx, 'organiser', id), PART);
      await assert.rejects(ctx.as('organiser', d => d.query('update public.players set user_id = null where id = $1', [s.p.organiser])),
        /linked account cannot be changed/);
      await assert.rejects(ctx.asRole('service_role', d => d.query('update public.players set user_id = null where id = $1', [s.p.organiser])),
        /linked account cannot be changed/);
      await archivePlayer(ctx, 'owner', s.p.organiser);
      await assert.rejects(reverse(ctx, 'organiser', id), PART);
    });
  });

  // --- F1: roster snapshot -------------------------------------------------
  test('F1: a team version snapshots the linked users of BOTH full rosters (not other teams, not the owner)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const org2 = await addLinkedUser(ctx, 'organiser2', { league: s.la, team: s.red, role: 'organiser' });
      const e = await addLinkedUser(ctx, 'player.e', { league: s.la, team: s.blue });
      const c = await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]); // no linked player plays
      const snap = (await version(ctx, id)).participant_user_ids;
      for (const uid of [s.u.organiser, s.u.a, org2.uid, s.u.b, e.uid]) assert.ok(snap.includes(uid), uid);
      for (const uid of [s.u.owner, c.uid, s.u.outsider]) assert.ok(!snap.includes(uid), uid);
      // A correction version snapshots the rosters too.
      const corr = await correct(ctx, 'owner', id, 1, 0, { games: [game(1, s.p.p01, s.p.p02, 3, 1)] });
      assert.ok((await version(ctx, corr)).participant_user_ids.includes(org2.uid));
    });
  });

  test('F1: a team member who did not play stays blocked after moving to another team', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]); // organiser did not play
      await ctx.as('organiser', d => d.query('update public.players set team_id = $1 where id = $2', [s.green, s.p.organiser]));
      await expectAllRefused(ctx, 'organiser', id);
      await review(ctx, 'owner', id, 'approve', { override: true, reason: 'Owner is not on either roster' }); // not over-blocking
    });
  });

  test('F1: a team member who did not play stays blocked after unlinking their own player', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const org2 = await addLinkedUser(ctx, 'organiser2', { league: s.la, team: s.red, role: 'organiser' });
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]);
      // No result history, so unlinking is allowed — and succeeds.
      await ctx.as('organiser2', d => d.query('update public.players set user_id = null where id = $1', [org2.pid]));
      assert.equal((await ctx.priv(d => d.query('select user_id from public.players where id = $1', [org2.pid]))).rows[0].user_id, null);
      await expectAllRefused(ctx, 'organiser2', id);
    });
  });

  test('F1: archived players who are linked to accounts are included in the roster snapshot (submission and correction)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const e = await addLinkedUser(ctx, 'player.e', { league: s.la, team: s.blue });
      const org2 = await addLinkedUser(ctx, 'organiser2', { league: s.la, team: s.red, role: 'organiser' });
      await archivePlayer(ctx, 'owner', e.pid);
      await archivePlayer(ctx, 'owner', org2.pid);
      const archived = (await ctx.priv(d => d.query('select count(*)::int as n from public.players where id = any($1::uuid[]) and archived_at is not null', [[e.pid, org2.pid]]))).rows[0].n;
      assert.equal(archived, 2);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]);
      const snap = (await version(ctx, id)).participant_user_ids;
      assert.ok(snap.includes(e.uid), 'archived away-team player included');
      assert.ok(snap.includes(org2.uid), 'archived home-team organiser included');
      const corr = await correct(ctx, 'owner', id, 1, 0, { games: [game(1, s.p.p01, s.p.p02, 3, 2)] });
      const csnap = (await version(ctx, corr)).participant_user_ids;
      assert.ok(csnap.includes(e.uid) && csnap.includes(org2.uid), 'correction snapshot includes archived roster');
      await expectAllRefused(ctx, 'organiser2', corr); // archived roster organiser is still blocked by D5
    });
  });

  test('participant merges drop NULL entries and never add NULLs', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]);
      // Checked in SQL: the client library does not map NULL array elements to JS null.
      const hasNull = sql => ctx.priv(async d => (await d.query(
        `select exists (select 1 from unnest((${sql})) as u where u is null) as n`, [id])).rows[0].n);
      const versionSql = 'select participant_user_ids from public.match_result_submissions where id = $1';
      const auditSql = "select participant_user_ids from public.result_audit_log where submission_id = $1 and action = 'confirmed'";
      // Only the owner role could ever do this; the merge must clean it up.
      await ctx.priv(d => d.query('update public.match_result_submissions set participant_user_ids = participant_user_ids || array[null::uuid] where id = $1', [id]));
      assert.equal(await hasNull(versionSql), true, 'NULL was injected');
      await respond(ctx, 'player.b', id, 'confirmed');
      assert.equal(await hasNull(versionSql), false, 'merge removed the NULL');
      assert.equal(await hasNull(auditSql), false, 'audit row has no NULL');
      const snap = (await version(ctx, id)).participant_user_ids;
      assert.ok(snap.includes(s.u.a) && snap.includes(s.u.b) && snap.includes(s.u.organiser));
    });
  });

  // --- F2: merge, never replace ----------------------------------------------
  test('F2: responding merges the snapshot — earlier participants are kept after they move teams', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]);
      // A historical id that the current computation would not produce.
      await ctx.priv(d => d.query('update public.match_result_submissions set participant_user_ids = participant_user_ids || $2::uuid where id = $1', [id, c.uid]));
      const before = (await version(ctx, id)).participant_user_ids;
      await ctx.as('organiser', d => d.query('update public.players set team_id = $1 where id = $2', [s.green, s.p.organiser]));
      await respond(ctx, 'player.b', id, 'confirmed');
      const after = (await version(ctx, id)).participant_user_ids;
      for (const uid of before) assert.ok(after.includes(uid), `kept ${uid}`);
      assert.ok(after.includes(s.u.organiser) && after.includes(c.uid));
      const log = (await auditFor(ctx, id)).find(r => r.action === 'confirmed');
      assert.ok(log.participant_user_ids.includes(s.u.organiser), 'audit row keeps the historical participant');
      await assert.rejects(review(ctx, 'organiser', id, 'approve'), PART);
    });
  });

  test('when every owner and organiser took part, the result stays pending', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await ctx.priv(d => d.query("insert into public.players (league_id, user_id, name, team_id) values ($1, $2, 'Owner Player', $3)", [s.la, s.u.owner, s.blue]));
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.a, s.p.b, 3, 0)]);
      await respond(ctx, 'player.b', id, 'confirmed');
      await assert.rejects(review(ctx, 'owner', id, 'approve'), PART);
      await assert.rejects(review(ctx, 'organiser', id, 'approve'), PART);
      assert.equal((await version(ctx, id)).status, 'confirmed');
    });
  });
});

describe('corrections (requirement 8, R3, D11)', () => {
  test('a correction of an approved result needs both sides; totals change only when it is approved', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const orig = await approved1v1(ctx, c, 5, 3);
      const before = await playerRow(ctx, s.p.a);
      const corr = await correct(ctx, 'owner', orig, 3, 5);
      const v = await version(ctx, corr);
      assert.deepEqual([v.status, v.created_via, v.supersedes_id, v.submitted_by_player_id], ['pending_confirmation', 'organiser_correction', orig, null]);
      assert.deepEqual(v.required_sides, ['home', 'away']);
      assert.equal((await version(ctx, orig)).status, 'approved');
      assert.deepEqual(await playerRow(ctx, s.p.a), before);
      await respond(ctx, 'player.a', corr, 'confirmed');
      assert.equal((await version(ctx, corr)).status, 'pending_confirmation');
      await assert.rejects(review(ctx, 'organiser', corr, 'approve'), /needs an explicit override/);
      await respond(ctx, 'player.b', corr, 'confirmed');
      assert.equal((await version(ctx, corr)).status, 'confirmed');
      await review(ctx, 'owner', corr, 'approve'); // author may approve once both sides confirmed
      assert.equal((await version(ctx, orig)).status, 'superseded');
      assert.equal((await version(ctx, corr)).status, 'approved');
      const a = await playerRow(ctx, s.p.a);
      assert.deepEqual([a.played, a.wins, a.losses, a.frames_won, a.frames_lost], [1, 0, 1, 3, 5]);
      const f = await fixtureRow(ctx, 'challenge', c);
      assert.deepEqual([f.score_a, f.score_b], [3, 5]);
      await assertInvariant(ctx);
    });
  });

  test('D11: the author cannot override-approve their own correction; another organiser can, and it is audited', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const orig = await approved1v1(ctx, c, 5, 3);
      const corr = await correct(ctx, 'owner', orig, 5, 4);
      await respond(ctx, 'player.b', corr, 'disputed', 'Never agreed to this');
      await assert.rejects(review(ctx, 'owner', corr, 'approve', { override: true, reason: 'Approving my own correction' }),
        /You proposed this correction/);
      await review(ctx, 'organiser', corr, 'approve', { override: true, reason: 'Video shows 5-4 was correct' });
      const log = (await auditFor(ctx, corr)).at(-1);
      assert.equal(log.action, 'approved_override');
      assert.equal(log.details.is_correction, true);
      assert.equal(log.details.replaces_approved, orig);
      assert.deepEqual(log.details.waiting_sides, ['home']);
    });
  });

  test('rejecting a correction leaves the approved result and totals untouched', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const orig = await approved1v1(ctx, c, 5, 3);
      const before = await playerRow(ctx, s.p.b);
      const corr = await correct(ctx, 'owner', orig, 2, 5);
      await review(ctx, 'organiser', corr, 'reject', { reason: 'Correction was not justified' });
      assert.equal((await version(ctx, orig)).status, 'approved');
      assert.equal((await version(ctx, corr)).status, 'rejected');
      assert.deepEqual(await playerRow(ctx, s.p.b), before);
      await assertInvariant(ctx);
    });
  });

  test('correcting an open result supersedes it immediately; a second open correction is refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      const corr = await correct(ctx, 'organiser', id, 5, 2);
      assert.equal((await version(ctx, id)).status, 'superseded');
      assert.equal((await version(ctx, corr)).status, 'pending_confirmation');
      await respond(ctx, 'player.a', corr, 'confirmed');
      await respond(ctx, 'player.b', corr, 'confirmed');
      await review(ctx, 'owner', corr, 'approve');
      const corr2 = await correct(ctx, 'owner', corr, 5, 1);
      await assert.rejects(correct(ctx, 'organiser', corr, 5, 0), /already open/);
      await assert.rejects(correct(ctx, 'organiser', id, 5, 0), /Only an open or approved result/);
      await respond(ctx, 'player.a', corr2, 'confirmed');
      await respond(ctx, 'player.b', corr2, 'confirmed');
      await review(ctx, 'organiser', corr2, 'approve');
      const a = await playerRow(ctx, s.p.a);
      assert.deepEqual([a.played, a.frames_won, a.frames_lost], [1, 5, 1]);
      await assertInvariant(ctx);
    });
  });

  test('corrections need a reason, valid scores and a non-participant organiser', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await assert.rejects(correct(ctx, 'organiser', id, 5, 2, { reason: 'short' }), /A correction needs a reason of at least 10/);
      await assert.rejects(correct(ctx, 'organiser', id, 4, 2), /winner must reach/);
      await assert.rejects(correct(ctx, 'player.b', id, 5, 2), /Only league owners and organisers can correct/);
    });
  });

  test('stats lines carry over when they still fit; organiser-set lines are locked for players', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3, [{ golden_breaks: 4, successful_breaks: 4 }]);
      await myStats(ctx, 'player.b', id, null, { pots_made: 9, shots_taken: 20 });
      // A's 4 golden breaks no longer fit when A only won 3 frames.
      const corr = await correct(ctx, 'organiser', id, 3, 5, { stats: [{ player_id: s.p.b, shots_taken: 25, pots_made: 12 }] });
      const lines = (await ctx.priv(d => d.query(
        'select player_id, pots_made, entered_by_role from public.match_result_player_stats where submission_id = $1', [corr]))).rows;
      assert.deepEqual(lines, [{ player_id: s.p.b, pots_made: 12, entered_by_role: 'organiser' }]);
      const log = (await auditFor(ctx, corr)).find(r => r.action === 'correction_proposed');
      assert.deepEqual(log.details.dropped_stats_lines, [{ player_id: s.p.a, game_no: null }]);
      await assert.rejects(myStats(ctx, 'player.b', corr, null, { pots_made: 1, shots_taken: 1 }), /set by an organiser and is locked/);
      assert.ok(await myStats(ctx, 'player.a', corr, null, { pots_made: 1, shots_taken: 1 }));
    });
  });
});

describe('reversal (requirement 8)', () => {
  test('reversal restores the fixture and opening totals; the fixture can take a new result', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const before = await fixtureRow(ctx, 'challenge', c);
      const totalsBefore = await playerRow(ctx, s.p.a);
      const id = await approved1v1(ctx, c, 5, 3);
      await assert.rejects(reverse(ctx, 'organiser', id, 'short'), /A reversal needs a reason/);
      await reverse(ctx, 'organiser', id);
      const v = await version(ctx, id);
      assert.equal(v.status, 'reversed');
      assert.equal(v.reversal_reason, 'Result entered against the wrong fixture');
      const after = await fixtureRow(ctx, 'challenge', c);
      assert.deepEqual([after.status, after.score_a, after.score_b], [before.status, before.score_a, before.score_b]);
      assert.deepEqual(await playerRow(ctx, s.p.a), totalsBefore);
      await assert.rejects(reverse(ctx, 'organiser', id), /Only an approved result/);
      const id2 = await approved1v1(ctx, c, 4, 5);
      assert.equal((await playerRow(ctx, s.p.b)).wins, totalsBefore.wins + 1);
      assert.ok(id2);
      await assertInvariant(ctx);
    });
  });

  test('reversal is refused while a correction is open', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await approved1v1(ctx, c, 5, 3);
      const corr = await correct(ctx, 'owner', id, 5, 4);
      await assert.rejects(reverse(ctx, 'organiser', id), /Reject or withdraw the open correction/);
      await withdraw(ctx, 'owner', corr, 'Not needed after all');
      await reverse(ctx, 'organiser', id);
      await assertInvariant(ctx);
    });
  });
});

describe('fixture lock', () => {
  test('before any result: fully editable; finished cannot be set directly', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await ctx.as('organiser', d => d.query('update public.challenges set race_to = 7, player_b_id = $2 where id = $1', [c, s.p.p01]));
      await assert.rejects(ctx.as('organiser', d => d.query("update public.challenges set status = 'Finished' where id = $1", [c])),
        /marked finished only when its result is approved/);
      await assert.rejects(ctx.as('organiser', d => d.query(
        "insert into public.challenges (league_id, player_a_id, player_b_id, race_to, status) values ($1, $2, $3, 5, 'completed')", [s.la, s.p.a, s.p.b])),
        /marked finished only/);
    });
  });

  test('with a result: participants, race-to, score and status are frozen; date and venue stay editable', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      const upd = sql => ctx.as('organiser', d => d.query(sql, [c]));
      await assert.rejects(upd('update public.challenges set race_to = 7 where id = $1'), /result history/);
      await assert.rejects(upd('update public.challenges set score_a = 1 where id = $1'), /awaiting review or approved/);
      await assert.rejects(upd("update public.challenges set status = 'cancelled' where id = $1"), /awaiting review or approved/);
      await upd("update public.challenges set match_date = now() - interval '2 hours', table_number = '4' where id = $1");
      await review(ctx, 'organiser', id, 'reject', { reason: 'Rejected so the fixture can be cancelled' });
      await assert.rejects(upd('update public.challenges set player_a_id = player_b_id where id = $1'), /result history/);
      await upd("update public.challenges set status = 'cancelled' where id = $1");
      await assert.rejects(submit1v1(ctx, 'player.a', c, 5, 3), /cancelled/);
    });
  });

  test('team fixture: teams, race-to and games count are frozen once a result exists', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.a, s.p.b, 3, 1)]);
      for (const sql of ['update public.matches set games_count = 2 where id = $1',
                         'update public.matches set away_team_id = (select id from public.teams where legacy_id = \'seed:A:team:green\') where id = $1',
                         'update public.matches set home_score = 9 where id = $1']) {
        await assert.rejects(ctx.as('organiser', d => d.query(sql, [m])), /result history|awaiting review/);
      }
    });
  });
});
