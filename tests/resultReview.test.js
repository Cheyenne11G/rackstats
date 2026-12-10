// Unit tests for organiser result review (src/resultReview.js) with a mocked
// Supabase client. No database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseMock, ERRORS } from './helpers/supabaseMock.js';
import {
  REVIEW_RPC, REVIEW_REASON_MIN, UNAVAILABLE_REVIEW_ERROR, INVALID_SUBMISSION_ERROR,
  reviewReasonError, buildReviewArgs, approveResult, overrideApproveResult, rejectResult, reviewActions
} from '../src/resultReview.js';
import { RESULT_STATUSES } from '../src/results.js';
import { GENERIC_SUBMIT_ERROR } from '../src/resultSubmission.js';

const S = 'aaaaaaaa-0000-4000-8000-000000000001';
const quiet = { log: () => {} };
const ok = () => ({ data: S, error: null });
const REASON = 'Opponent confirmed by phone';
const OVERRIDE_ERROR = 'An override needs a reason of at least 10 characters.';
const REJECT_ERROR = 'A rejection needs a reason of at least 10 characters.';

// Every action, called with valid input.
const ACTIONS = [
  ['approveResult', approveResult, { submissionId: S }],
  ['overrideApproveResult', overrideApproveResult, { submissionId: S, reason: REASON }],
  ['rejectResult', rejectResult, { submissionId: S, reason: REASON }]
];

describe('the RPC calls', () => {
  test('exact function name and all four arguments for each action', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    for (const [, fn, input] of ACTIONS) assert.deepEqual(await fn(client, input, quiet), { status: 'ok', id: S });
    assert.deepEqual(client.rpcCalls, [
      { name: 'organiser_review_match_result', args: { p_submission_id: S, p_decision: 'approve', p_override: false, p_reason: null } },
      { name: 'organiser_review_match_result', args: { p_submission_id: S, p_decision: 'approve', p_override: true, p_reason: REASON } },
      { name: 'organiser_review_match_result', args: { p_submission_id: S, p_decision: 'reject', p_override: false, p_reason: REASON } }]);
    assert.equal(REVIEW_RPC, 'organiser_review_match_result');
    assert.equal(client.calls.length, 0);
  });

  test('normal approval needs no reason and never sends one', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    await approveResult(client, { submissionId: S }, quiet);
    await approveResult(client, { submissionId: S, reason: 'some reason text here' }, quiet);
    assert.deepEqual(client.rpcCalls.map(c => c.args.p_reason), [null, null]);
    assert.deepEqual(client.rpcCalls.map(c => c.args.p_override), [false, false]);
  });

  test('valid reasons are trimmed before sending', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    await overrideApproveResult(client, { submissionId: S, reason: `  ${REASON}  ` }, quiet);
    await rejectResult(client, { submissionId: S, reason: '\n Wrong fixture entered \t' }, quiet);
    assert.deepEqual(client.rpcCalls.map(c => c.args.p_reason), [REASON, 'Wrong fixture entered']);
  });
});

describe('validation (refused before any database call)', () => {
  test('override and rejection need a reason of at least 10 trimmed characters', async () => {
    assert.equal(REVIEW_REASON_MIN, 10);
    const client = createSupabaseMock(undefined, { rpc: ok });
    for (const reason of [undefined, null, '', '   ', '\n\t', '123456789', '  123456789  ', 42]) {
      assert.deepEqual(await overrideApproveResult(client, { submissionId: S, reason }, quiet),
        { status: 'error', message: OVERRIDE_ERROR }, JSON.stringify(reason));
      assert.deepEqual(await rejectResult(client, { submissionId: S, reason }, quiet),
        { status: 'error', message: REJECT_ERROR }, JSON.stringify(reason));
    }
    assert.equal(client.rpcCalls.length, 0);
    // Exactly 10 characters is enough.
    assert.equal(reviewReasonError(' 1234567890 '), null);
    assert.ok(buildReviewArgs({ submissionId: S, action: 'reject', reason: '1234567890' }).args);
  });

  test('invalid submission ids are refused for every action', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    for (const submissionId of [undefined, null, '', 'oc9f0li', `${S}x`, 42, {}]) {
      for (const [name, fn, input] of ACTIONS) {
        assert.deepEqual(await fn(client, { ...input, submissionId }, quiet),
          { status: 'error', message: INVALID_SUBMISSION_ERROR }, `${name} ${JSON.stringify(submissionId)}`);
      }
    }
    assert.equal(client.rpcCalls.length, 0);
  });

  test('unknown actions are refused', () => {
    for (const action of [undefined, 'approved', 'rejected', 'correct', 'reverse']) {
      assert.match(buildReviewArgs({ submissionId: S, action, reason: REASON }).error, /approve, override or reject/);
    }
  });
});

describe('errors (shared helper rules)', () => {
  test("the database's own messages are shown as written", async () => {
    for (const message of ['Only league owners and organisers can review results.',
      'You took part in this fixture, so another owner or organiser must review it.',
      'This result has already been finalised.',
      'This result is disputed; approving it needs an explicit override with a reason.',
      'You proposed this correction, so another owner or organiser must approve it with an override.']) {
      const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.raised(message) }) });
      for (const [, fn, input] of ACTIONS) assert.deepEqual(await fn(client, input, quiet), { status: 'error', message });
    }
  });

  test('missing function (Live) is unavailable; anything else is generic; nothing throws', async () => {
    for (const error of [ERRORS.missingFunction, ERRORS.undefinedFunction]) {
      const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error }) });
      for (const [, fn, input] of ACTIONS) {
        assert.deepEqual(await fn(client, input, quiet), { status: 'unavailable', message: UNAVAILABLE_REVIEW_ERROR });
      }
    }
    for (const rpc of [() => ({ data: null, error: ERRORS.rpcPermission }), () => ({ data: null, error: ERRORS.network }),
      () => ({ data: null, error: ERRORS.jwt }), () => ({ data: null, error: null }), () => { throw new TypeError('Failed to fetch'); },
      () => Promise.reject(new Error('socket hang up'))]) {
      const client = createSupabaseMock(undefined, { rpc });
      for (const [, fn, input] of ACTIONS) assert.deepEqual(await fn(client, input, quiet), { status: 'error', message: GENERIC_SUBMIT_ERROR });
    }
  });

  test('unexpected errors are logged; database messages are not', async () => {
    const logged = [];
    const log = (...a) => logged.push(a);
    await approveResult(createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.rpcPermission }) }), { submissionId: S }, { log });
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /organiser_review_match_result failed/);
    await approveResult(createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.raised('This result has already been finalised.') }) }), { submissionId: S }, { log });
    assert.equal(logged.length, 1);
  });
});

describe('regression: never matches the old Live function', () => {
  // Live's baseline organiser_review_match_result(p_submission_id, p_decision,
  // p_corrected_score_a, p_corrected_score_b, p_notes) approves unconfirmed
  // results and edits totals in place. A call with only p_submission_id and
  // p_decision could resolve to it; with p_override and p_reason it cannot.
  test('every call supplies exactly the four named arguments, none undefined, no old names or values', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    for (const [, fn, input] of ACTIONS) await fn(client, input, quiet);
    assert.equal(client.rpcCalls.length, 3);
    for (const { args } of client.rpcCalls) {
      assert.deepEqual(Object.keys(args).sort(), ['p_decision', 'p_override', 'p_reason', 'p_submission_id']);
      for (const value of Object.values(args)) assert.notEqual(value, undefined);
      assert.equal(typeof args.p_override, 'boolean');
      assert.ok(['approve', 'reject'].includes(args.p_decision));
      for (const old of ['p_corrected_score_a', 'p_corrected_score_b', 'p_notes']) assert.ok(!(old in args));
    }
  });

  test('the source never uses the old signature or decision values', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../src/resultReview.js', import.meta.url), 'utf8');
    const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    for (const banned of ['p_corrected_score', 'p_notes', "'approved'", "'rejected'"]) {
      assert.ok(!code.includes(banned), `resultReview.js code contains ${banned}`);
    }
  });
});

describe('which review actions a version offers (step 5b)', () => {
  test('confirmed: approve + reject; pending or disputed: override + reject; final statuses: none', () => {
    const rows = RESULT_STATUSES.map(status => [status, reviewActions({ status }, { canReview: true })]);
    assert.deepEqual(rows, [
      ['pending_confirmation', ['override', 'reject']], ['confirmed', ['approve', 'reject']], ['disputed', ['override', 'reject']],
      ['approved', []], ['rejected', []], ['withdrawn', []], ['superseded', []], ['reversed', []]]);
  });

  test('nothing without review permission, or without a version; override is never offered for a confirmed result', () => {
    for (const status of RESULT_STATUSES) {
      assert.deepEqual(reviewActions({ status }, { canReview: false }), []);
      assert.deepEqual(reviewActions({ status }), []);
    }
    assert.deepEqual(reviewActions(null, { canReview: true }), []);
    assert.deepEqual(reviewActions(undefined, { canReview: true }), []);
    assert.ok(!reviewActions({ status: 'confirmed' }, { canReview: true }).includes('override'));
  });

  test('an imported result the reader submitted: no override (the database refuses it); reject and normal approval stay', () => {
    assert.deepEqual(reviewActions({ status: 'disputed' }, { canReview: true, ownImport: true }), ['reject']);
    assert.deepEqual(reviewActions({ status: 'pending_confirmation' }, { canReview: true, ownImport: true }), ['reject']);
    assert.deepEqual(reviewActions({ status: 'confirmed' }, { canReview: true, ownImport: true }), ['approve', 'reject']);
    assert.deepEqual(reviewActions({ status: 'disputed' }, { canReview: true, ownImport: false }), ['override', 'reject']);
    assert.deepEqual(reviewActions({ status: 'disputed' }, { canReview: false, ownImport: true }), []);
  });
});

describe('Match details review controls (src/RackStats.jsx source guard)', () => {
  const read = async () => (await import('node:fs/promises')).readFile(new URL('../src/RackStats.jsx', import.meta.url), 'utf8');

  test('review actions are gated by the owner/organiser check and wired to the three wrappers', async () => {
    const src = await read();
    assert.ok(src.includes('reviewActions(v,{canReview:canManageFixtures(currentRole),ownImport})'));
    assert.ok(src.includes('const ownImport=v.isImport&&myImportSubs.has(v.id);'));
    assert.ok(src.includes('{ownImport&&v.status!==\'confirmed\'&&<small>{OWN_IMPORT_OVERRIDE_NOTE}</small>}'));
    assert.ok(src.includes('loadMyImportSubmissions(supabase,activeLeague)'), 'own import versions come from the 0020 function, not account ids');
    for (const needed of ["'approve-result'", "'override-result'", "'reject-result'", 'approveResult(supabase',
      'overrideApproveResult(supabase', 'rejectResult(supabase', 'reviewReasonError(', 'reviewingRef.current',
      'refreshLeagueQuietly(leagueId,leagueRequest)', 'resultsLoader.loadLeague(leagueId,{quiet:true})']) {
      assert.ok(src.includes(needed), `RackStats.jsx is missing ${needed}`);
    }
    // No direct RPC call by name from the screen.
    assert.ok(!src.includes("'organiser_review_match_result'"));
  });

  test('no reviewer or reverser account ids; Step 4 stays as it was (no Withdraw)', async () => {
    const src = await read();
    for (const banned of ['organiser_reviewed_by', 'reversed_by', 'withdrawMatchResult', "'withdraw-result'"]) {
      assert.ok(!src.includes(banned), `RackStats.jsx contains ${banned}`);
    }
    assert.ok(src.includes('respondToMatchResult(supabase'));
  });

  test('popup wording: effects, override warning and the rejection outcome', async () => {
    const src = await read();
    for (const text of ['The fixture will be marked Finished with this score and player totals will be updated.',
      'An approved result cannot simply be undone; it can only be changed later by an organiser correction or reversal.',
      'Approving it now bypasses the normal confirmation process.',
      'Reason for the override (at least 10 characters)', 'Reason for rejecting (at least 10 characters)',
      'The fixture stays open and a new result can be submitted.', 'Approved by override: ',
      'Your confirmation has been recorded.']) {
      assert.ok(src.includes(text), `missing: ${text}`);
    }
  });
});
