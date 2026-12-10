// Unit tests for the results data layer (src/results.js) with a mocked
// Supabase client: queries, mapping, grouping, error classification and
// stale-response handling. Never touches a database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseMock, deferred, ERRORS } from './helpers/supabaseMock.js';
import {
  VERSION_COLUMNS, GAME_COLUMNS, STATS_COLUMNS, RESPONSE_COLUMNS, LINE_COLUMNS, RESULT_STATUSES,
  resultStatusLabel, isOpenResultStatus, classifyResultError, mapResultVersion, groupResultVersions,
  fixtureResults, fixtureResultKey, groupResultDetail, fetchLeagueResultVersions, fetchResultDetail,
  fetchPlayerResultLines, createResultsLoader, awaitingReview, IDLE_RESULTS, IDLE_RESULT_DETAIL
} from '../src/results.js';

const L = '11111111-1111-4111-8111-111111111111';
const L2 = '22222222-2222-4222-8222-222222222222';
const C1 = 'cccccccc-0000-4000-8000-000000000001';
const M1 = 'dddddddd-0000-4000-8000-000000000001';
const P1 = 'eeeeeeee-0000-4000-8000-000000000001';
const P2 = 'eeeeeeee-0000-4000-8000-000000000002';
const V = n => `aaaaaaaa-0000-4000-8000-00000000000${n}`;

const versionRow = (n, over = {}) => ({
  id: V(n), league_id: L, match_id: null, challenge_id: C1, status: 'approved', home_score: 5, away_score: 3,
  created_via: 'player', supersedes_id: null, required_sides: ['away'], submitted_by_player_id: P1,
  created_at: `2026-12-0${n}T10:00:00Z`, updated_at: null, organiser_reviewed_at: null,
  review_reason: null, override_reason: null, reversed_at: null, reversal_reason: null, ...over
});

describe('queries: tables, explicit columns, filters and ordering', () => {
  test('no column list is "*", none reads players or account ids', () => {
    const forbidden = ['*', 'user_id', 'email', 'archived_at', 'archived_by', 'archive_reason', 'participant_user_ids',
      'submitted_by_user_id', 'responded_by_user_id', 'entered_by_user_id', 'player_statistics',
      'organiser_reviewed_by', 'reversed_by'];
    for (const cols of [VERSION_COLUMNS, GAME_COLUMNS, STATS_COLUMNS, RESPONSE_COLUMNS, LINE_COLUMNS]) {
      const list = cols.split(',');
      for (const bad of forbidden) assert.ok(!list.includes(bad), `${bad} in ${cols}`);
      assert.ok(list.every(c => /^[a-z_]+$/.test(c)), cols);
    }
    // The override reason is a reason, not an account id: it is read.
    assert.ok(VERSION_COLUMNS.split(',').includes('override_reason'));
  });

  test('fetchLeagueResultVersions: one league-scoped query, oldest first', async () => {
    const client = createSupabaseMock(() => ({ data: [versionRow(1)], error: null }));
    const r = await fetchLeagueResultVersions(client, L);
    assert.equal(r.status, 'ready');
    assert.deepEqual(client.calls, [{ table: 'match_result_submissions', columns: VERSION_COLUMNS,
      filters: [['eq', 'league_id', L]], order: [['created_at', 'asc']] }]);
    assert.equal(r.versions[0].id, V(1));
  });

  test('fetchResultDetail: games, stats and responses for the given versions only, in parallel', async () => {
    const client = createSupabaseMock(() => ({ data: [], error: null }));
    const r = await fetchResultDetail(client, { leagueId: L, submissionIds: [V(1), V(2), V(1), 'not-a-uuid'] });
    assert.equal(r.status, 'ready');
    const ids = [V(1), V(2)];
    assert.deepEqual(client.calls, [
      { table: 'match_result_games', columns: GAME_COLUMNS, filters: [['eq', 'league_id', L], ['in', 'submission_id', ids]], order: [['game_no', 'asc']] },
      { table: 'match_result_player_stats', columns: STATS_COLUMNS, filters: [['eq', 'league_id', L], ['in', 'submission_id', ids]], order: [['entered_at', 'asc']] },
      { table: 'match_result_responses', columns: RESPONSE_COLUMNS, filters: [['eq', 'league_id', L], ['in', 'submission_id', ids]], order: [['responded_at', 'asc']] }
    ]);
    assert.deepEqual(r.bySubmission, { [V(1)]: { games: [], stats: [], responses: [] }, [V(2)]: { games: [], stats: [], responses: [] } });
  });

  test('fetchResultDetail with no versions sends no query and is a legitimate empty result', async () => {
    const client = createSupabaseMock(() => { throw new Error('should not query'); });
    const r = await fetchResultDetail(client, { leagueId: L, submissionIds: [] });
    assert.deepEqual([r.status, r.games, r.stats, r.responses, client.calls.length], ['ready', [], [], [], 0]);
  });

  test('fetchPlayerResultLines: the approved-results view for one player, newest first', async () => {
    const client = createSupabaseMock(() => ({ data: [{ submission_id: V(1), league_id: L, fixture_type: 'challenge',
      fixture_id: C1, fixture_date: '2026-12-01T18:00:00Z', approved_at: '2026-12-02T10:00:00Z', game_no: null,
      player_id: P1, side: 'home', won: true, frames_won: 5, frames_lost: 3, stats_recorded: true,
      golden_breaks: 1, run_out_bnf: 0, dry_breaks: 2, successful_breaks: 3, pots_made: 9, shots_taken: 12 }], error: null }));
    const r = await fetchPlayerResultLines(client, { leagueId: L, playerId: P1 });
    assert.deepEqual(client.calls, [{ table: 'result_player_lines', columns: LINE_COLUMNS,
      filters: [['eq', 'league_id', L], ['eq', 'player_id', P1]], order: [['fixture_date', 'desc'], ['game_no', 'asc']] }]);
    assert.equal(r.status, 'ready');
    assert.deepEqual(r.lines[0], { submissionId: V(1), leagueId: L, fixtureType: 'challenge', fixtureId: C1,
      fixtureDate: '2026-12-01T18:00:00Z', approvedAt: '2026-12-02T10:00:00Z', gameNo: null, playerId: P1, side: 'home',
      won: true, framesWon: 5, framesLost: 3, statsRecorded: true, goldenBreaks: 1, runOutBnF: 0, dryBreaks: 2,
      successfulBreaks: 3, potsMade: 9, shotsTaken: 12 });
  });

  test('invalid league or player ids are refused without a query', async () => {
    const client = createSupabaseMock(() => { throw new Error('should not query'); });
    assert.equal((await fetchLeagueResultVersions(client, 'local-1')).status, 'error');
    assert.equal((await fetchResultDetail(client, { leagueId: '', submissionIds: [V(1)] })).status, 'error');
    assert.equal((await fetchPlayerResultLines(client, { leagueId: L, playerId: 'p1' })).status, 'error');
    assert.equal(client.calls.length, 0);
  });

  test('the data layer never calls an RPC', async () => {
    const client = createSupabaseMock(() => ({ data: [], error: null }));
    await fetchLeagueResultVersions(client, L);
    await fetchResultDetail(client, { leagueId: L, submissionIds: [V(1)] });
    await fetchPlayerResultLines(client, { leagueId: L, playerId: P1 });
    assert.ok(client.calls.every(c => c.columns && !c.columns.includes('*')));
  });
});

describe('statuses, mapping and grouping', () => {
  test('every database status has a label; unknown statuses get a safe one', () => {
    assert.deepEqual(RESULT_STATUSES.map(resultStatusLabel), ['Awaiting confirmation', 'Confirmed, awaiting approval',
      'Disputed, awaiting review', 'Approved', 'Rejected', 'Withdrawn', 'Replaced by a correction', 'Reversed']);
    assert.equal(resultStatusLabel('something_new'), 'Unknown status');
    assert.equal(resultStatusLabel(undefined), 'Unknown status');
    assert.deepEqual(RESULT_STATUSES.filter(isOpenResultStatus), ['pending_confirmation', 'confirmed', 'disputed']);
  });

  test('a version row maps to the UI shape (1v1 and team)', () => {
    const v = mapResultVersion(versionRow(1, { status: 'reversed', reversed_at: '2026-12-03T00:00:00Z', reversal_reason: 'Wrong fixture' }));
    assert.deepEqual(v, { id: V(1), leagueId: L, fixtureType: 'challenge', fixtureId: C1, status: 'reversed', statusLabel: 'Reversed',
      homeScore: 5, awayScore: 3, createdVia: 'player', isCorrection: false, isImport: false, supersedesId: null, requiredSides: ['away'],
      submittedByPlayerId: P1, createdAt: '2026-12-01T10:00:00Z', updatedAt: null, reviewedAt: null, reviewReason: null, overrideReason: null,
      reversedAt: '2026-12-03T00:00:00Z', reversalReason: 'Wrong fixture' });
    const t = mapResultVersion(versionRow(2, { challenge_id: null, match_id: M1, created_via: 'organiser_correction',
      submitted_by_player_id: null, required_sides: null }));
    assert.deepEqual([t.fixtureType, t.fixtureId, t.isCorrection, t.submittedByPlayerId, t.requiredSides], ['match', M1, true, null, []]);
    assert.equal(mapResultVersion(versionRow(3, { override_reason: 'Opponent unreachable for a week' })).overrideReason,
      'Opponent unreachable for a week');
  });

  test('each status is grouped correctly: open, approved, or history only', () => {
    for (const status of RESULT_STATUSES) {
      const g = fixtureResults(groupResultVersions([mapResultVersion(versionRow(1, { status }))]), 'challenge', C1);
      assert.equal(g.history.length, 1, status);
      assert.equal(g.open?.id ?? null, isOpenResultStatus(status) ? V(1) : null, status);
      assert.equal(g.approved?.id ?? null, status === 'approved' ? V(1) : null, status);
    }
  });

  test('corrections keep the whole history: approved + pending correction, then the correction approved', () => {
    // Before approval of the correction: the approved result and the open correction coexist.
    let rows = [versionRow(2, { created_via: 'organiser_correction', supersedes_id: V(1), status: 'pending_confirmation', home_score: 5, away_score: 4 }),
      versionRow(1, { status: 'approved' })];
    let g = fixtureResults(groupResultVersions(rows.map(mapResultVersion)), 'challenge', C1);
    assert.deepEqual(g.history.map(v => v.id), [V(1), V(2)]);
    assert.equal(g.approved.id, V(1));
    assert.equal(g.open.id, V(2));
    assert.deepEqual(g.supersededBy, { [V(1)]: V(2) });
    // After approval: the old result is superseded but still in the history.
    rows = [versionRow(1, { status: 'superseded' }), versionRow(2, { created_via: 'organiser_correction', supersedes_id: V(1), status: 'approved' }),
      versionRow(3, { status: 'rejected', review_reason: 'Duplicate' })];
    g = fixtureResults(groupResultVersions(rows.map(mapResultVersion)), 'challenge', C1);
    assert.deepEqual(g.history.map(v => [v.id, v.status]), [[V(1), 'superseded'], [V(2), 'approved'], [V(3), 'rejected']]);
    assert.equal(g.approved.id, V(2));
    assert.equal(g.open, null);
    assert.equal(g.supersededBy[V(1)], V(2));
  });

  test('with equal timestamps a correction still sorts after the version it replaces', () => {
    const at = '2026-12-01T10:00:00Z';
    // V(1) is the correction of V(9); by id alone V(1) would come first.
    const rows = [versionRow(1, { created_at: at, created_via: 'organiser_correction', supersedes_id: V(9) }),
      versionRow(9, { created_at: at, status: 'superseded' })];
    const g = fixtureResults(groupResultVersions(rows.map(mapResultVersion)), 'challenge', C1);
    assert.deepEqual(g.history.map(v => v.id), [V(9), V(1)]);
  });

  test('versions of different fixtures and types are kept apart; a fixture without versions is empty', () => {
    const groups = groupResultVersions([mapResultVersion(versionRow(1)),
      mapResultVersion(versionRow(2, { challenge_id: null, match_id: M1, status: 'disputed' }))]);
    assert.deepEqual(Object.keys(groups).sort(), [fixtureResultKey('challenge', C1), fixtureResultKey('team', M1)].sort());
    assert.equal(fixtureResults(groups, 'team', M1).open.id, V(2));
    assert.equal(fixtureResults(groups, 'match', M1).open.id, V(2));
    const none = fixtureResults(groups, 'team', 'dddddddd-0000-4000-8000-000000000009');
    assert.deepEqual([none.history, none.open, none.approved], [[], null, null]);
  });

  test('detail rows are grouped by version, games in order, home response first', () => {
    const out = groupResultDetail({
      games: [{ submissionId: V(1), gameNo: 2 }, { submissionId: V(1), gameNo: 1 }],
      stats: [{ submissionId: V(2), playerId: P1 }],
      responses: [{ submissionId: V(1), side: 'away' }, { submissionId: V(1), side: 'home' }]
    }, [V(1), V(2), V(3)]);
    assert.deepEqual(out[V(1)].games.map(g => g.gameNo), [1, 2]);
    assert.deepEqual(out[V(1)].responses.map(r => r.side), ['home', 'away']);
    assert.equal(out[V(2)].stats.length, 1);
    assert.deepEqual(out[V(3)], { games: [], stats: [], responses: [] });
  });

  test('detail rows map to the UI shape', async () => {
    const client = createSupabaseMock(({ table }) => ({ error: null, data: {
      match_result_games: [{ id: 'g1', submission_id: V(1), game_no: 1, home_player_id: P1, away_player_id: P2, home_frames: 3, away_frames: 1 }],
      match_result_player_stats: [{ id: 's1', submission_id: V(1), player_id: P1, game_no: 1, golden_breaks: 1, run_out_bnf: 0,
        dry_breaks: 0, successful_breaks: 2, pots_made: 5, shots_taken: 7, entered_by_role: 'player', entered_at: 't' }],
      match_result_responses: [{ id: 'r1', submission_id: V(1), side: 'away', response: 'disputed', responded_player_id: P2,
        reason: 'Wrong score', responded_at: 't' }]
    }[table] }));
    const r = await fetchResultDetail(client, { leagueId: L, submissionIds: [V(1)] });
    assert.deepEqual(r.bySubmission[V(1)].games, [{ id: 'g1', submissionId: V(1), gameNo: 1, homePlayerId: P1, awayPlayerId: P2, homeFrames: 3, awayFrames: 1 }]);
    assert.deepEqual(r.bySubmission[V(1)].stats, [{ id: 's1', submissionId: V(1), playerId: P1, gameNo: 1, goldenBreaks: 1, runOutBnF: 0,
      dryBreaks: 0, successfulBreaks: 2, potsMade: 5, shotsTaken: 7, enteredByRole: 'player', enteredAt: 't' }]);
    assert.deepEqual(r.bySubmission[V(1)].responses, [{ id: 'r1', submissionId: V(1), side: 'away', response: 'disputed',
      respondedPlayerId: P2, reason: 'Wrong score', respondedAt: 't' }]);
  });
});

describe('errors: unavailable vs error vs empty', () => {
  test('classification', () => {
    assert.equal(classifyResultError(null), null);
    assert.equal(classifyResultError(ERRORS.missingTable), 'unavailable');
    assert.equal(classifyResultError(ERRORS.missingRelation), 'unavailable');
    assert.equal(classifyResultError(ERRORS.missingColumn), 'unavailable');
    assert.equal(classifyResultError({ message: 'relation "public.match_result_games" does not exist' }), 'unavailable');
    assert.equal(classifyResultError(ERRORS.permission), 'error');
    assert.equal(classifyResultError(ERRORS.network), 'error');
    assert.equal(classifyResultError(ERRORS.jwt), 'error');
    // A coded error is never reclassified by its wording.
    assert.equal(classifyResultError({ code: '42501', message: 'column x does not exist' }), 'error');
  });

  test('missing tables or columns (Live) are unavailable, never an empty result', async () => {
    for (const err of [ERRORS.missingTable, ERRORS.missingColumn]) {
      const r = await fetchLeagueResultVersions(createSupabaseMock(() => ({ data: null, error: err })), L);
      assert.deepEqual([r.status, r.versions], ['unavailable', []]);
      assert.notEqual(r.status, 'ready');
    }
    const d = await fetchResultDetail(createSupabaseMock(({ table }) => (table === 'match_result_games'
      ? { data: null, error: ERRORS.missingTable } : { data: [], error: null })), { leagueId: L, submissionIds: [V(1)] });
    assert.equal(d.status, 'unavailable');
    const p = await fetchPlayerResultLines(createSupabaseMock(() => ({ data: null, error: ERRORS.missingRelation })), { leagueId: L, playerId: P1 });
    assert.equal(p.status, 'unavailable');
  });

  test('permission, network and thrown errors are errors with a message', async () => {
    const cases = [
      () => ({ data: null, error: ERRORS.permission }),
      () => ({ data: null, error: ERRORS.network }),
      () => { throw new TypeError('Failed to fetch'); },
      () => Promise.reject(new Error('socket hang up'))
    ];
    for (const respond of cases) {
      const r = await fetchLeagueResultVersions(createSupabaseMock(respond), L);
      assert.equal(r.status, 'error');
      assert.ok(r.error.length > 0);
      assert.deepEqual(r.versions, []);
    }
    const d = await fetchResultDetail(createSupabaseMock(({ table }) => (table === 'match_result_responses'
      ? { data: null, error: ERRORS.permission } : { data: [], error: null })), { leagueId: L, submissionIds: [V(1)] });
    assert.equal(d.status, 'error');
    assert.match(d.error, /permission denied/);
  });

  test('no rows (or data: null without an error) is a legitimate empty result', async () => {
    for (const data of [[], null]) {
      const r = await fetchLeagueResultVersions(createSupabaseMock(() => ({ data, error: null })), L);
      assert.deepEqual([r.status, r.versions], ['ready', []]);
    }
  });
});

describe('loader: separate state, stale responses ignored, never rejects', () => {
  const recorder = () => {
    const results = [], detail = [];
    return { results, detail, onResults: s => results.push(s), onDetail: s => detail.push(s) };
  };

  test('loading → ready with grouped versions', async () => {
    const rec = recorder();
    const loader = createResultsLoader(createSupabaseMock(() => ({ data: [versionRow(1)], error: null })), rec);
    const state = await loader.loadLeague(L);
    assert.deepEqual(rec.results.map(s => s.status), ['loading', 'ready']);
    assert.equal(state.leagueId, L);
    assert.equal(fixtureResults(state.groups, 'challenge', C1).approved.id, V(1));
  });

  test('a slow response for the previous league is ignored after switching league', async () => {
    const pending = { [L]: deferred(), [L2]: deferred() };
    const client = createSupabaseMock(call => pending[call.filters[0][2]].promise);
    const rec = recorder();
    const loader = createResultsLoader(client, rec);
    const first = loader.loadLeague(L);
    const second = loader.loadLeague(L2);
    pending[L2].resolve({ data: [versionRow(1, { league_id: L2 })], error: null });
    assert.equal((await second).leagueId, L2);
    pending[L].resolve({ data: [versionRow(2)], error: null });
    assert.equal(await first, null);
    const last = rec.results.at(-1);
    assert.deepEqual([last.status, last.leagueId, last.versions.map(v => v.id)], ['ready', L2, [V(1)]]);
  });

  test('reset (league switch / sign-out) discards in-flight league and detail responses', async () => {
    const d1 = deferred(), d2 = deferred();
    const client = createSupabaseMock(call => (call.table === 'match_result_submissions' ? d1.promise : d2.promise));
    const rec = recorder();
    const loader = createResultsLoader(client, rec);
    const league = loader.loadLeague(L);
    const detail = loader.loadDetail({ leagueId: L, key: 'challenge:' + C1, submissionIds: [V(1)] });
    loader.reset();
    d1.resolve({ data: [versionRow(1)], error: null });
    d2.resolve({ data: [], error: null });
    assert.equal(await league, null);
    assert.equal(await detail, null);
    assert.deepEqual(rec.results.at(-1), IDLE_RESULTS);
    assert.deepEqual(rec.detail.at(-1), IDLE_RESULT_DETAIL);
  });

  test('quiet reload (after a submission): no loading state, details kept, still protected from stale responses', async () => {
    const rows = [versionRow(1)];
    const d = deferred();
    const client = createSupabaseMock(call => (call.table === 'match_result_submissions' ? { data: rows, error: null } : d.promise));
    const rec = recorder();
    const loader = createResultsLoader(client, rec);
    await loader.loadLeague(L);
    const detail = loader.loadDetail({ leagueId: L, key: 'k', submissionIds: [V(1)] });
    const before = { results: rec.results.length, detail: rec.detail.length };
    rows.push(versionRow(2, { status: 'pending_confirmation' }));
    const state = await loader.loadLeague(L, { quiet: true });
    assert.deepEqual(rec.results.slice(before.results).map(s => s.status), ['ready']);   // no 'loading'
    assert.equal(rec.detail.length, before.detail);                                       // details untouched
    assert.deepEqual(state.versions.map(v => v.id), [V(1), V(2)]);
    d.resolve({ data: [], error: null });
    assert.equal((await detail).key, 'k');                                                // in-flight details still apply
    // A league switch still makes a quiet reload stale.
    const slow = deferred();
    const client2 = createSupabaseMock(() => slow.promise);
    const rec2 = recorder();
    const loader2 = createResultsLoader(client2, rec2);
    const quiet = loader2.loadLeague(L, { quiet: true });
    loader2.reset();
    slow.resolve({ data: rows, error: null });
    assert.equal(await quiet, null);
    assert.deepEqual(rec2.results.at(-1), IDLE_RESULTS);
  });

  test('a slow detail response for another fixture is ignored', async () => {
    const pending = { [V(1)]: deferred(), [V(2)]: deferred() };
    const client = createSupabaseMock(call => pending[call.filters[1][2][0]].promise);
    const rec = recorder();
    const loader = createResultsLoader(client, rec);
    const a = loader.loadDetail({ leagueId: L, key: 'a', submissionIds: [V(1)] });
    const b = loader.loadDetail({ leagueId: L, key: 'b', submissionIds: [V(2)] });
    pending[V(2)].resolve({ data: [], error: null });
    assert.equal((await b).key, 'b');
    pending[V(1)].resolve({ data: [], error: null });
    assert.equal(await a, null);
    assert.equal(rec.detail.at(-1).key, 'b');
  });

  test('unavailable and error states reach the UI; the loader never rejects, even if the client throws', async () => {
    let rec = recorder();
    await createResultsLoader(createSupabaseMock(() => ({ data: null, error: ERRORS.missingColumn })), rec).loadLeague(L);
    assert.equal(rec.results.at(-1).status, 'unavailable');
    rec = recorder();
    const broken = { from() { throw new Error('client exploded'); } };
    const loader = createResultsLoader(broken, rec);
    const state = await loader.loadLeague(L);
    assert.deepEqual([state.status, state.error], ['error', 'client exploded']);
    const detail = await loader.loadDetail({ leagueId: L, key: 'k', submissionIds: [V(1)] });
    assert.equal(detail.status, 'error');
  });
});

describe('Admin "Awaiting review" list (step 5c)', () => {
  const M2 = 'dddddddd-0000-4000-8000-000000000002';
  const C2 = 'cccccccc-0000-4000-8000-000000000002';
  const matches = [{ id: M1, leagueId: L }, { id: M2, leagueId: L }];
  const challenges = [{ id: C1, leagueId: L }, { id: C2, leagueId: L }];
  const ready = rows => ({ status: 'ready', leagueId: L, error: null, versions: rows, groups: groupResultVersions(rows.map(mapResultVersion)) });
  const ids = list => list.map(e => e.version.id);

  test('only open versions (pending, confirmed, disputed); closed versions never appear', () => {
    for (const status of RESULT_STATUSES) {
      const list = awaitingReview(ready([versionRow(1, { status })]), { leagueId: L, matches, challenges });
      assert.equal(list.length, isOpenResultStatus(status) ? 1 : 0, status);
    }
    // An approved result with a pending correction: only the correction is listed.
    const rows = [versionRow(1, { status: 'approved' }),
      versionRow(2, { status: 'pending_confirmation', created_via: 'organiser_correction', supersedes_id: V(1) })];
    const list = awaitingReview(ready(rows), { leagueId: L, matches, challenges });
    assert.deepEqual(ids(list), [V(2)]);
    assert.equal(list[0].version.isCorrection, true);
  });

  test('entry shape: fixture, UI type and the open version', () => {
    const [team] = awaitingReview(ready([versionRow(1, { status: 'confirmed', challenge_id: null, match_id: M1 })]), { leagueId: L, matches, challenges });
    assert.equal(team.type, 'team');
    assert.equal(team.fixture, matches[0]);
    assert.equal(team.key, `match:${M1}`);
    const [ch] = awaitingReview(ready([versionRow(1, { status: 'disputed' })]), { leagueId: L, matches, challenges });
    assert.equal(ch.type, 'challenge');
    assert.equal(ch.fixture, challenges[0]);
  });

  test('order: disputed, then confirmed, then pending; oldest first within a status', () => {
    const rows = [
      versionRow(1, { status: 'pending_confirmation', challenge_id: C1 }),
      versionRow(2, { status: 'confirmed', challenge_id: C2 }),
      versionRow(3, { status: 'disputed', challenge_id: null, match_id: M2 }),
      versionRow(4, { status: 'confirmed', challenge_id: null, match_id: M1 }),
      versionRow(5, { status: 'disputed', challenge_id: null, match_id: 'dddddddd-0000-4000-8000-000000000003' })];
    assert.deepEqual(ids(awaitingReview(ready(rows), { leagueId: L, matches, challenges })), [V(3), V(5), V(2), V(4), V(1)]);
  });

  test('empty unless the loaded results are ready and belong to this league', () => {
    const rows = [versionRow(1, { status: 'confirmed' })];
    for (const state of [null, undefined, IDLE_RESULTS, { ...ready(rows), status: 'loading' }, { ...ready(rows), status: 'error' },
      { ...ready(rows), status: 'unavailable' }, { ...ready(rows), leagueId: L2 }]) {
      assert.deepEqual(awaitingReview(state, { leagueId: L, matches, challenges }), []);
    }
    assert.deepEqual(awaitingReview(ready(rows), { leagueId: '', matches, challenges }), []);
    assert.deepEqual(awaitingReview(ready(rows)), []);
  });

  test('an open version whose fixture is not loaded is kept with fixture: null', () => {
    const rows = [versionRow(1, { status: 'confirmed' })];
    for (const opts of [{ matches, challenges: [] }, { matches, challenges: [{ id: C1, leagueId: L2 }] },
      // A team match id never matches a challenge with the same id.
      { matches: [{ id: C1, leagueId: L }], challenges: [] }]) {
      const list = awaitingReview(ready(rows), { leagueId: L, ...opts });
      assert.equal(list.length, 1);
      assert.equal(list[0].fixture, null);
      assert.equal(list[0].type, 'challenge');
      assert.equal(list[0].key, `challenge:${C1}`);
      assert.equal(list[0].version.id, V(1));
    }
    const [team] = awaitingReview(ready([versionRow(1, { status: 'disputed', challenge_id: null, match_id: M1 })]), { leagueId: L });
    assert.equal(team.fixture, null);
    assert.equal(team.type, 'team');
    // Closed versions are still never listed, loaded fixture or not.
    assert.deepEqual(awaitingReview(ready([versionRow(1, { status: 'approved' })]), { leagueId: L }), []);
  });

  test('versions from another league are skipped', () => {
    assert.deepEqual(awaitingReview(ready([versionRow(1, { status: 'confirmed', league_id: L2 })]), { leagueId: L, matches, challenges }), []);
  });

  test('a member who sees approved versions only gets an empty list', () => {
    const rows = [versionRow(1, { status: 'approved' }), versionRow(2, { status: 'approved', challenge_id: C2 })];
    assert.deepEqual(awaitingReview(ready(rows), { leagueId: L, matches, challenges }), []);
  });
});

describe('Admin "Awaiting review" panel (src/RackStats.jsx source guard)', () => {
  const read = async () => (await import('node:fs/promises')).readFile(new URL('../src/RackStats.jsx', import.meta.url), 'utf8');
  const queueSource = src => {
    const start = src.indexOf('function AdminReviewQueue(');
    const end = src.indexOf('function AdminMatches(', start);
    assert.ok(start > 0 && end > start, 'AdminReviewQueue not found before AdminMatches');
    return src.slice(start, end);
  };

  test('first Admin tab with a live count; Matches stays the default tab', async () => {
    const src = await read();
    assert.ok(src.includes("const tabs=['Awaiting review','Matches',"));
    assert.ok(src.includes("useState('Matches')"));
    assert.ok(src.includes('awaitingReview(resultsState,{leagueId:activeLeague,matches:leagueMatches,challenges:leagueChallenges})'));
    assert.ok(src.includes('`Awaiting review (${reviewQueue.length})`'));
    assert.ok(src.includes("{adminTab==='Awaiting review'&&<AdminReviewQueue items={reviewQueue}/>}"));
  });

  test('the list makes no queries and offers no review actions', async () => {
    const q = queueSource(await read());
    for (const banned of ['supabase', '.rpc(', '.from(', 'approveResult', 'overrideApproveResult', 'rejectResult',
      'respondToMatchResult', 'setModal', "'approve-result'", "'override-result'", "'reject-result'", 'reviewActions',
      'submitted_by_user_id', 'organiser_reviewed_by', 'reversed_by']) {
      assert.ok(!q.includes(banned), `AdminReviewQueue contains ${banned}`);
    }
    assert.ok(q.includes("openMatch(m,type,'review')"));
  });

  test('a row without a loaded fixture shows "Fixture not loaded" and cannot open Match details', async () => {
    const q = queueSource(await read());
    assert.ok(q.includes("{!m?'Fixture not loaded':"));
    assert.ok(q.includes("disabled={!m} onClick={()=>{if(m)openMatch(m,type,'review')}}"));
    assert.ok(q.includes("{m?` · ${fmtFull(m.date)}`:''}"));
  });

  test('Match details returns to Awaiting review when opened from the list', async () => {
    const src = await read();
    assert.ok(src.includes("const openMatch = (m,type,returnTo=null)=>{setSelectedMatch({...m,_type:type||m.type||'team'});setDetailReturn(returnTo);setPage('match-detail')};"));
    assert.ok(src.includes("detailReturn==='review'?<button className=\"back-link\" onClick={()=>{setAdminTab('Awaiting review');setPage('admin')}}>"));
    assert.ok(src.includes("onClick={()=>setPage('matches')}><ChevronLeft size={16}/> Back to matches</button>"));
  });
});
