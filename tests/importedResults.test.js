// Imported historical results in the Import Center (0020 client side).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  importedResultActions, importedStateLabel, candidateFixtures, dismissReasonError, raceToError,
  listImportedResults, submitImportedResult, linkImportedResult, dismissImportedResult, VERIFY_UNAVAILABLE, DISMISS_WARNING,
  DRAW_NOTE, isDrawResult, submitNeedsRaceTo, loadMyImportSubmissions
} from '../src/importedResults.js';
import { mapResultVersion } from '../src/results.js';

const row = (extra = {}) => ({ id: 'r1', fixture_type: 'challenge', home_name: 'Test Player A', away_name: 'Test Player B', played_on: '2026-12-01', home_score: 3, away_score: 1, state: 'unverified', challenge_id: null, ...extra });
const players = [{ id: 'a', name: 'Test Player A' }, { id: 'b', name: ' test player b ' }, { id: 'c', name: 'Other' }, { id: 'old', name: 'Test Player A', archivedAt: '2026-01-01' }];
const NOW = Date.parse('2026-12-10T12:00:00Z');

test('actions: only unverified, linked or returned 1v1 rows; team rows read-only; none without the server route', () => {
  for (const s of ['unverified', 'linked', 'returned']) assert.deepEqual(importedResultActions(row({ state: s })), { link: true, submit: true, dismiss: true, note: null });
  for (const s of ['awaiting_confirmation', 'confirmed', 'disputed', 'in_review', 'verified', 'dismissed']) {
    const a = importedResultActions(row({ state: s }));
    assert.deepEqual([a.link, a.submit, a.dismiss], [false, false, false], s);
  }
  assert.match(importedResultActions(row({ fixture_type: 'match' })).note, /read-only/);
  assert.equal(importedResultActions(row(), { verification: false }).note, VERIFY_UNAVAILABLE);
  assert.equal(importedStateLabel('awaiting_confirmation'), 'Awaiting both players');
  assert.equal(importedStateLabel(undefined), 'Unverified');
});

test('candidate fixtures: the same two active players, open and not in the future; same day first', () => {
  const ch = [
    { id: 'x1', playerAId: 'a', playerBId: 'b', status: 'Upcoming', date: '2026-11-20T19:00:00Z' },
    { id: 'x2', playerAId: 'b', playerBId: 'a', status: 'Upcoming', date: '2026-12-01T19:00:00Z' },
    { id: 'x3', playerAId: 'a', playerBId: 'b', status: 'Finished', date: '2026-12-01T19:00:00Z' },
    { id: 'x4', playerAId: 'a', playerBId: 'b', status: 'Cancelled', date: '2026-12-01T19:00:00Z' },
    { id: 'x5', playerAId: 'a', playerBId: 'b', status: 'Upcoming', date: '2027-01-01T19:00:00Z' },
    { id: 'x6', playerAId: 'a', playerBId: 'c', status: 'Upcoming', date: '2026-12-01T19:00:00Z' }
  ];
  assert.deepEqual(candidateFixtures(row(), ch, players, NOW).map(c => [c.id, c.sameDay]), [['x2', true], ['x1', false]]);
  assert.deepEqual(candidateFixtures(row({ home_name: 'Nobody' }), ch, players, NOW), []);
  assert.deepEqual(candidateFixtures(row(), ch, [...players, { id: 'a2', name: 'TEST PLAYER A' }], NOW), [], 'ambiguous name: no suggestion');
});

test('the dismissal confirmation says it is final and cannot be undone, and the UI shows it before the button', async () => {
  assert.match(DISMISS_WARNING, /final and cannot be undone/);
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../src/ImportCenter.jsx', import.meta.url), 'utf8');
  const i = src.indexOf("form.mode === 'dismiss' && <p role=\"note\"><strong>{DISMISS_WARNING}</strong></p>");
  assert.ok(i > 0 && i < src.indexOf('Dismiss permanently</button>'));
});

test('validation: dismissal reason and race-to for a new fixture', () => {
  assert.match(dismissReasonError('short'), /at least 10/);
  assert.equal(dismissReasonError('Duplicate of an entered result'), '');
  assert.match(raceToError('', row()), /1 to 99/);
  assert.match(raceToError('5', row()), /winner's score \(3\)/);
  assert.equal(raceToError('3', row()), '');
});

function client({ rpc = {}, table = null } = {}) {
  const calls = [];
  return {
    calls,
    rpc: async (name, args) => { calls.push([name, args]); return rpc[name] ?? { data: null, error: null }; },
    from: name => {
      calls.push(['from', name]);
      const q = { select: () => q, eq: () => q, order: () => q, limit: async () => table };
      return q;
    }
  };
}

test('list: uses the server route; without 0020 shows the rows read-only; other errors are shown, not hidden', async () => {
  const ok = await listImportedResults(client({ rpc: { league_imported_results: { data: [row()], error: null } } }), 'L');
  assert.deepEqual([ok.ok, ok.verification, ok.results.length], [true, true, 1]);
  const old = await listImportedResults(client({ rpc: { league_imported_results: { data: null, error: { code: 'PGRST202' } } }, table: { data: [row({ state: undefined, challenge_id: 'x' })], error: null } }), 'L');
  assert.deepEqual([old.ok, old.verification, old.results[0].state, old.results[0].imported_challenge_id], [true, false, 'unverified', 'x']);
  const denied = await listImportedResults(client({ rpc: { league_imported_results: { data: null, error: { code: 'P0001', message: 'Only league owners and organisers can view imported results.' } } } }), 'L');
  assert.deepEqual(denied, { ok: false, error: 'Only league owners and organisers can view imported results.' });
});

test('actions call the 0020 functions with exact arguments and pass server errors through', async () => {
  const c = client({ rpc: { organiser_submit_imported_result: { data: 'v1', error: null } } });
  assert.deepEqual(await submitImportedResult(c, { resultId: 'r1', raceTo: '3', note: 'From the paper sheet' }), { ok: true, submissionId: 'v1' });
  assert.deepEqual(c.calls[0], ['organiser_submit_imported_result', { p_result_id: 'r1', p_challenge_id: null, p_race_to: 3, p_note: 'From the paper sheet' }]);
  await submitImportedResult(c, { resultId: 'r1' });
  assert.equal(c.calls[1][1].p_race_to, null);
  const l = client({ rpc: { organiser_link_imported_result: { data: null, error: { code: 'P0001', message: 'That fixture is between different players.' } } } });
  assert.deepEqual(await linkImportedResult(l, { resultId: 'r1', challengeId: 'x' }), { ok: false, error: 'That fixture is between different players.' });
  const d = client({ rpc: { organiser_dismiss_imported_result: { data: null, error: { code: '42883' } } } });
  assert.deepEqual(await dismissImportedResult(d, { resultId: 'r1', reason: 'Duplicate result' }), { ok: false, error: VERIFY_UNAVAILABLE });
});

test('result versions from an import are labelled', () => {
  assert.equal(mapResultVersion({ id: 'v', challenge_id: 'c', created_via: 'organiser_import', status: 'pending_confirmation' }).isImport, true);
  assert.equal(mapResultVersion({ id: 'v', challenge_id: 'c', created_via: 'player', status: 'approved' }).isImport, false);
});

test('no-draw rule: an imported draw offers Dismiss only, with an explanation; race-to never makes a draw valid', () => {
  const draw = row({ home_score: 2, away_score: 2 });
  assert.equal(isDrawResult(draw), true);
  assert.equal(isDrawResult(row()), false);
  assert.deepEqual(importedResultActions(draw), { link: false, submit: false, dismiss: true, note: DRAW_NOTE });
  assert.deepEqual(importedResultActions({ ...draw, state: 'dismissed' }), { link: false, submit: false, dismiss: false, note: null });
  assert.equal(raceToError('2', draw), DRAW_NOTE);
  assert.match(DRAW_NOTE, /cannot be verified/);
});

test('race-to is asked when a fixture will be created or the linked fixture has none; never otherwise', () => {
  const ch = [{ id: 'x1', raceTo: 5 }, { id: 'x2', raceTo: null }];
  assert.deepEqual(submitNeedsRaceTo(row({ challenge_id: null }), ch), { needed: true, createsFixture: true });
  assert.deepEqual(submitNeedsRaceTo(row({ challenge_id: 'x2' }), ch), { needed: true, createsFixture: false });
  assert.deepEqual(submitNeedsRaceTo(row({ challenge_id: 'x1' }), ch), { needed: false, createsFixture: false });
  assert.deepEqual(submitNeedsRaceTo(row({ challenge_id: 'unknown' }), ch), { needed: false, createsFixture: false }, 'unknown fixture: the server decides');
});

test('the Import Center sends race-to exactly when it asked for it', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../src/ImportCenter.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes("const askRace = form?.id === r.id && form.mode === 'submit' && race.needed;"));
  assert.ok(src.includes('raceTo: askRace ? form.raceTo : null'));
  assert.ok(src.includes('const e = askRace ? raceToError(form.raceTo, r) : \'\';'));
});

test('own import submissions: the 0020 function, never account ids; any error leaves the set empty (the server still refuses)', async () => {
  const ok = client({ rpc: { my_import_submissions: { data: ['v1', 'v2'], error: null } } });
  assert.deepEqual([...await loadMyImportSubmissions(ok, 'L')], ['v1', 'v2']);
  assert.deepEqual(ok.calls[0], ['my_import_submissions', { p_league_id: 'L' }]);
  assert.equal((await loadMyImportSubmissions(client({ rpc: { my_import_submissions: { data: null, error: { code: 'PGRST202' } } } }), 'L')).size, 0);
  const thrower = { rpc: async () => { throw new Error('network'); } };
  assert.equal((await loadMyImportSubmissions(thrower, 'L')).size, 0);
});

test('after an Import Center action the result versions reload in place, so Awaiting review shows the new submission', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../src/RackStats.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes('onImported={async () => { await organiserRefresh(); if (activeLeague) await resultsLoader.loadLeague(activeLeague, { quiet: true }); }}'));
  const ic = await readFile(new URL('../src/ImportCenter.jsx', import.meta.url), 'utf8');
  assert.ok(ic.includes('setToast(ok); setForm(null); await load(); onImported?.();'), 'every successful link / submit / dismiss calls onImported');
});
