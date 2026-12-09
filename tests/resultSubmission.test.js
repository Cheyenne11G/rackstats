// Unit tests for player result submission (src/resultSubmission.js) with a
// mocked Supabase client. Never touches a database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseMock, ERRORS } from './helpers/supabaseMock.js';
import {
  SUBMIT_RPC, raceError, submissionAvailability, teamRoster, teamScore, buildResultSubmission,
  classifySubmissionError, submitMatchResult, GENERIC_SUBMIT_ERROR, UNAVAILABLE_SUBMIT_ERROR
} from '../src/resultSubmission.js';

const C = 'cccccccc-0000-4000-8000-000000000001';
const M = 'dddddddd-0000-4000-8000-000000000001';
const HOME = 'aaaaaaaa-0000-4000-8000-000000000001';
const AWAY = 'aaaaaaaa-0000-4000-8000-000000000002';
const pl = (id, teamId) => ({ id, name: id, teamId });
const players = [pl('h1', HOME), pl('h2', HOME), pl('h3', HOME), pl('a1', AWAY), pl('a2', AWAY), pl('x1', null)];

const now = Date.parse('2026-12-07T18:00:00Z');
const challenge = (over = {}) => ({ id: C, playerAId: 'h1', playerBId: 'a1', raceTo: 5, status: 'In Progress', date: '2026-12-07T18:00:00Z', ...over });
const match = (over = {}) => ({ id: M, homeId: HOME, awayId: AWAY, raceTo: 3, gamesCount: null, status: 'In Progress', date: '2026-12-07T18:00:00Z', ...over });
const g = (homePlayerId, awayPlayerId, homeFrames, awayFrames) => ({ homePlayerId, awayPlayerId, homeFrames: String(homeFrames), awayFrames: String(awayFrames) });

describe('availability of the Submit result action (decision 5)', () => {
  const avail = (fixture, over = {}) => submissionAvailability({ fixture, type: fixture.playerAId !== undefined ? 'challenge' : 'team',
    resultsStatus: 'ready', current: { open: null, approved: null }, now, ...over });

  test('shown and enabled for an eligible-looking fixture', () => {
    assert.deepEqual(avail(challenge()), { show: true, disabled: false, reason: null });
    assert.deepEqual(avail(match()), { show: true, disabled: false, reason: null });
    // From exactly one hour before the start.
    assert.equal(avail(challenge({ date: new Date(now + 3600e3).toISOString() })).disabled, false);
    // No date: the database allows it.
    assert.equal(avail(challenge({ date: null })).disabled, false);
  });

  test('hidden while results are not loaded, for finished fixtures, and when an open or approved version is visible', () => {
    for (const resultsStatus of ['idle', 'loading', 'unavailable', 'error']) {
      assert.equal(avail(challenge(), { resultsStatus }).show, false, resultsStatus);
    }
    assert.equal(avail(challenge({ status: 'Finished' })).show, false);
    assert.equal(avail(challenge(), { current: { open: { id: 'v' }, approved: null } }).show, false);
    assert.equal(avail(challenge(), { current: { open: null, approved: { id: 'v' } } }).show, false);
    assert.equal(submissionAvailability({ fixture: null, type: 'team', resultsStatus: 'ready', current: null, now }).show, false);
  });

  test('shown but disabled, with the reason, when race-to is unset, a side is missing, or it is too early', () => {
    assert.deepEqual(avail(challenge({ raceTo: null })),
      { show: true, disabled: true, reason: 'An organiser must set the race-to value before a result can be submitted.' });
    assert.match(avail(match({ awayId: '' })).reason, /two different teams/);
    assert.match(avail(challenge({ playerBId: 'h1' })).reason, /two different players/);
    assert.deepEqual(avail(challenge({ date: new Date(now + 3600e3 + 60e3).toISOString() })),
      { show: true, disabled: true, reason: 'Results can be submitted from one hour before the scheduled start.' });
  });

  test('a 1v1 with an archived player is disabled with the database message (step 6); team fixtures and the default are unchanged', () => {
    const archived = 'A player in this challenge is archived.';
    assert.deepEqual(avail(challenge(), { archivedPlayerIds: ['a1'] }), { show: true, disabled: true, reason: archived });
    assert.deepEqual(avail(challenge(), { archivedPlayerIds: ['h1'] }), { show: true, disabled: true, reason: archived });
    assert.deepEqual(avail(challenge(), { archivedPlayerIds: ['other'] }), { show: true, disabled: false, reason: null });
    assert.deepEqual(avail(challenge()), { show: true, disabled: false, reason: null });
    // Team rosters are filtered in the form instead; the action itself stays available.
    assert.deepEqual(avail(match(), { archivedPlayerIds: ['h1', 'a1'] }), { show: true, disabled: false, reason: null });
    // Hidden states still win.
    assert.equal(avail(challenge({ status: 'Finished' }), { archivedPlayerIds: ['a1'] }).show, false);
  });
});

describe('race-to rule (mirrors _check_race)', () => {
  test('valid and invalid scores', () => {
    assert.equal(raceError(5, 3, 5, 'Result'), null);
    assert.equal(raceError(0, 5, 5, 'Result'), null);
    assert.match(raceError(null, 3, 5, 'Result'), /enter both scores/);
    assert.match(raceError(4, 4, 5, 'Result'), /draw/);
    assert.match(raceError(6, 3, 5, 'Result'), /must reach the race-to value of 5 \(got 6–3\)/);
    assert.match(raceError(4, 3, 5, 'Game 2'), /^Game 2: the winner must reach/);
    assert.match(raceError(5, 3, null, 'Result'), /race-to value/);
  });
});

describe('building the submit_match_result arguments', () => {
  test('1v1: exact arguments; home = player A; stats are never sent', () => {
    const r = buildResultSubmission({ type: 'challenge', fixture: challenge(), form: { scoreA: '3', scoreB: '5' } });
    assert.deepEqual(r, { args: { p_challenge_id: C, p_match_id: null, p_home_score: 3, p_away_score: 5, p_games: null, p_my_stats: null } });
  });

  test('1v1: invalid input is refused before any call', () => {
    const build = (form, over) => buildResultSubmission({ type: 'challenge', fixture: challenge(over), form }).error;
    assert.match(build({ scoreA: '', scoreB: '5' }), /enter both scores/);
    assert.match(build({ scoreA: '-1', scoreB: '5' }), /enter both scores/);
    assert.match(build({ scoreA: '2.5', scoreB: '5' }), /enter both scores/);
    assert.match(build({ scoreA: '5', scoreB: '5' }), /draw/);
    assert.match(build({ scoreA: '4', scoreB: '3' }), /must reach/);
    assert.match(build({ scoreA: '5', scoreB: '3' }, { raceTo: null }), /race-to value/);
    assert.match(build({ scoreA: '5', scoreB: '3' }, { playerBId: '' }), /two different players/);
  });

  test('team: games numbered from 1, the team score derived from games won', () => {
    const games = [g('h1', 'a1', 3, 1), g('h2', 'a2', 0, 3), g('h3', 'a1', 3, 2)];
    const r = buildResultSubmission({ type: 'team', fixture: match(), form: { games }, players });
    assert.deepEqual(r.args, { p_challenge_id: null, p_match_id: M, p_home_score: 2, p_away_score: 1, p_my_stats: null, p_games: [
      { game_no: 1, home_player_id: 'h1', away_player_id: 'a1', home_frames: 3, away_frames: 1 },
      { game_no: 2, home_player_id: 'h2', away_player_id: 'a2', home_frames: 0, away_frames: 3 },
      { game_no: 3, home_player_id: 'h3', away_player_id: 'a1', home_frames: 3, away_frames: 2 }] });
    assert.deepEqual(teamScore(games), { home: 2, away: 1 });
    // Any typed team score in the form is ignored: there is no such field.
    const typed = buildResultSubmission({ type: 'team', fixture: match(), form: { games, homeScore: '9', awayScore: '9' }, players });
    assert.deepEqual([typed.args.p_home_score, typed.args.p_away_score], [2, 1]);
  });

  test('team: games count — at least one game, exactly games_count when it is set', () => {
    const one = [g('h1', 'a1', 3, 0)];
    assert.match(buildResultSubmission({ type: 'team', fixture: match(), form: { games: [] }, players }).error, /at least one game/);
    assert.ok(buildResultSubmission({ type: 'team', fixture: match(), form: { games: one }, players }).args);
    assert.match(buildResultSubmission({ type: 'team', fixture: match({ gamesCount: 2 }), form: { games: one }, players }).error,
      /This fixture has 2 games; 1 were entered/);
    assert.ok(buildResultSubmission({ type: 'team', fixture: match({ gamesCount: 1 }), form: { games: one }, players }).args);
  });

  test('team: rosters, missing players, frames and players on both sides are checked', () => {
    const build = (games, over) => buildResultSubmission({ type: 'team', fixture: match(over), form: { games }, players }).error;
    assert.match(build([g('', 'a1', 3, 0)]), /Game 1: choose a home and an away player/);
    assert.match(build([g('a1', 'a2', 3, 0)]), /Game 1: the home player must be on the home team/);
    assert.match(build([g('h1', 'x1', 3, 0)]), /Game 1: the away player must be on the away team/);
    assert.match(build([g('h1', 'a1', 3, 0), g('h2', 'a2', 2, 2)]), /^Game 2: a game cannot end in a draw/);
    assert.match(build([g('h1', 'a1', 4, 0)]), /must reach the race-to value of 3/);
    assert.match(build([g('h1', 'a1', 3, 0)], { awayId: HOME }), /two different teams/);
    assert.match(build([g('h1', 'a1', 3, 0)], { raceTo: null }), /race-to value/);
    // A player listed on both rosters (stale data) can neither play themselves nor appear on both sides.
    const both = [pl('h1', HOME), pl('h2', HOME), pl('h1', AWAY), pl('a1', AWAY)];
    const buildBoth = games => buildResultSubmission({ type: 'team', fixture: match(), form: { games }, players: both }).error;
    assert.match(buildBoth([g('h1', 'h1', 3, 0)]), /Game 1: a player cannot play against themselves/);
    assert.match(buildBoth([g('h1', 'a1', 3, 0), g('h2', 'h1', 3, 0)]), /A player cannot appear on both sides of a team fixture/);
  });

  test('rosters use current team membership', () => {
    assert.deepEqual(teamRoster(players, HOME).map(p => p.id), ['h1', 'h2', 'h3']);
    assert.deepEqual(teamRoster(players, ''), []);
  });
});

describe('the submit_match_result call and its errors', () => {
  const args = buildResultSubmission({ type: 'challenge', fixture: challenge(), form: { scoreA: '5', scoreB: '2' } }).args;

  test('calls exactly submit_match_result with the built arguments and returns the version id', async () => {
    const client = createSupabaseMock(undefined, { rpc: () => ({ data: 'version-id', error: null }) });
    const r = await submitMatchResult(client, args);
    assert.deepEqual(r, { status: 'ok', id: 'version-id' });
    assert.deepEqual(client.rpcCalls, [{ name: SUBMIT_RPC, args }]);
    assert.equal(SUBMIT_RPC, 'submit_match_result');
    assert.equal(client.calls.length, 0);
  });

  test("the database's own messages (P0001) are shown as they are", async () => {
    for (const message of ['Your player profile is not linked to this league.', 'You are not on either team in this fixture.',
      'A result for this fixture is already awaiting confirmation, under review or approved.',
      'Results can be submitted from one hour before the scheduled start.', 'Game 1: Test Player 01 is archived.']) {
      const logs = [];
      const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.raised(message) }) });
      assert.deepEqual(await submitMatchResult(client, args, { log: (...a) => logs.push(a) }), { status: 'error', message });
      assert.equal(logs.length, 0);
    }
  });

  test('a missing function (Live) is unavailable; permission, network, session and unknown errors are generic', async () => {
    for (const error of [ERRORS.missingFunction, ERRORS.undefinedFunction]) {
      assert.deepEqual(classifySubmissionError(error), { status: 'unavailable', message: UNAVAILABLE_SUBMIT_ERROR });
    }
    for (const error of [ERRORS.rpcPermission, ERRORS.network, ERRORS.jwt, { code: '23505', message: 'duplicate key value violates unique constraint "mrs_one_open_per_challenge"' },
      { code: 'P0001' }, null]) {
      const out = classifySubmissionError(error);
      assert.deepEqual(out, { status: 'error', message: GENERIC_SUBMIT_ERROR }, JSON.stringify(error));
    }
    // The raw details are logged, never returned.
    const logs = [];
    const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.rpcPermission }) });
    const r = await submitMatchResult(client, args, { log: (...a) => logs.push(a) });
    assert.equal(r.message, GENERIC_SUBMIT_ERROR);
    assert.ok(!r.message.includes('permission'));
    assert.equal(logs.length, 1);
  });

  test('never rejects: a thrown or rejected call, or a missing id, is a generic error', async () => {
    const quiet = { log: () => {} };
    for (const rpc of [() => { throw new TypeError('Failed to fetch'); }, () => Promise.reject(new Error('socket hang up')),
      () => ({ data: null, error: null })]) {
      const r = await submitMatchResult(createSupabaseMock(undefined, { rpc }), args, quiet);
      assert.deepEqual(r, { status: 'error', message: GENERIC_SUBMIT_ERROR });
    }
    const broken = { rpc() { throw new Error('client exploded'); } };
    assert.deepEqual(await submitMatchResult(broken, args, quiet), { status: 'error', message: GENERIC_SUBMIT_ERROR });
  });

  test('the read-only mock still refuses RPCs unless opted in', () => {
    assert.throws(() => createSupabaseMock().rpc('submit_match_result', {}), /read-only/);
  });
});

describe('result form keeps what the user entered', () => {
  // Regression: Modal was defined inside RackStats, so every re-render (for
  // example the live team-score update on each change) created a new
  // component type and React rebuilt the dialog, resetting its uncontrolled
  // fields ("Choose player" after picking a player). Modal must be defined at
  // module level, outside the RackStats component.
  test('Modal is a module-level component, not defined inside RackStats', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../src/RackStats.jsx', import.meta.url), 'utf8');
    const modal = src.match(/^function Modal\(/m);
    const app = src.indexOf('export default function RackStats(');
    assert.ok(modal, 'function Modal( must start at column 0 (module level)');
    assert.ok(app > 0 && modal.index < app, 'Modal must be defined before RackStats');
    assert.equal((src.match(/function Modal\(/g) || []).length, 1, 'exactly one Modal definition');
  });
});
