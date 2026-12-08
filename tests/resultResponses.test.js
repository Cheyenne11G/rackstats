// Unit tests for opponent confirmation, dispute and withdrawal
// (src/resultResponses.js) with a mocked Supabase client. No database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseMock, ERRORS } from './helpers/supabaseMock.js';
import {
  RESPOND_RPC, WITHDRAW_RPC, UNAVAILABLE_RESPONSE_ERROR, OPPOSING_SIDE_NOTE, WITHDRAW_NOTE,
  canRespondTo, canWithdraw, waitingSides, disputeReasonError, buildResponseArgs, respondToMatchResult, withdrawMatchResult
} from '../src/resultResponses.js';
import { GENERIC_SUBMIT_ERROR, UNAVAILABLE_SUBMIT_ERROR, submitMatchResult, classifyResultRpcError } from '../src/resultSubmission.js';
import { resultDetailKey, RESULT_STATUSES } from '../src/results.js';

const S = 'aaaaaaaa-0000-4000-8000-000000000001';
const quiet = { log: () => {} };
const ok = () => ({ data: S, error: null });

describe('which actions a version offers', () => {
  test('respond only while pending; withdraw while pending or disputed; nothing otherwise', () => {
    const rows = RESULT_STATUSES.map(status => [status, canRespondTo({ status }), canWithdraw({ status })]);
    assert.deepEqual(rows, [
      ['pending_confirmation', true, true], ['confirmed', false, false], ['disputed', false, true], ['approved', false, false],
      ['rejected', false, false], ['withdrawn', false, false], ['superseded', false, false], ['reversed', false, false]]);
    assert.equal(canRespondTo(null), false);
    assert.equal(canWithdraw(undefined), false);
  });

  test('waiting sides: required sides that have not responded yet', () => {
    const player = { id: S, status: 'pending_confirmation', requiredSides: ['away'] };
    assert.deepEqual(waitingSides(player, []), ['away']);
    assert.deepEqual(waitingSides(player, [{ submissionId: S, side: 'away' }]), []);
    const correction = { id: S, status: 'pending_confirmation', requiredSides: ['home', 'away'] };
    assert.deepEqual(waitingSides(correction, [{ submissionId: S, side: 'home' }]), ['away']);
    // Responses of other versions do not count; non-pending versions wait for nobody.
    assert.deepEqual(waitingSides(correction, [{ submissionId: 'other', side: 'home' }]), ['home', 'away']);
    assert.deepEqual(waitingSides({ ...correction, status: 'disputed' }, []), []);
  });

  test('the explanatory notes', () => {
    assert.equal(OPPOSING_SIDE_NOTE, 'Only a player on the opposing side can respond.');
    assert.equal(WITHDRAW_NOTE, 'Only the player who submitted this result can withdraw it.');
  });
});

describe('arguments and validation', () => {
  test('confirm: exact arguments, no reason is sent even if one is given', () => {
    assert.deepEqual(buildResponseArgs({ submissionId: S, response: 'confirmed' }),
      { args: { p_submission_id: S, p_response: 'confirmed', p_reason: null } });
    assert.deepEqual(buildResponseArgs({ submissionId: S, response: 'confirmed', reason: 'looks right' }).args.p_reason, null);
  });

  test('dispute: the reason is trimmed and must have at least 3 characters', () => {
    assert.deepEqual(buildResponseArgs({ submissionId: S, response: 'disputed', reason: '  It was 5-4  ' }),
      { args: { p_submission_id: S, p_response: 'disputed', p_reason: 'It was 5-4' } });
    assert.ok(buildResponseArgs({ submissionId: S, response: 'disputed', reason: 'abc' }).args);
    for (const reason of [undefined, null, '', '   ', 'ab', '  ab  ', 42]) {
      assert.equal(buildResponseArgs({ submissionId: S, response: 'disputed', reason }).error,
        'A dispute needs a reason of at least 3 characters.', JSON.stringify(reason));
    }
    assert.equal(disputeReasonError(' x y '), null);
  });

  test('anything else is refused', () => {
    assert.match(buildResponseArgs({ submissionId: S, response: 'maybe' }).error, /confirmed or disputed/);
    assert.match(buildResponseArgs({ submissionId: '', response: 'confirmed' }).error, /could not be found/);
  });
});

describe('the RPC calls and their errors', () => {
  test('respond_to_match_result and withdraw_match_result with exact arguments', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    assert.deepEqual(await respondToMatchResult(client, { submissionId: S, response: 'confirmed' }, quiet), { status: 'ok', id: S });
    assert.deepEqual(await respondToMatchResult(client, { submissionId: S, response: 'disputed', reason: ' Wrong score ' }, quiet), { status: 'ok', id: S });
    assert.deepEqual(await withdrawMatchResult(client, { submissionId: S }, quiet), { status: 'ok', id: S });
    assert.deepEqual(client.rpcCalls, [
      { name: 'respond_to_match_result', args: { p_submission_id: S, p_response: 'confirmed', p_reason: null } },
      { name: 'respond_to_match_result', args: { p_submission_id: S, p_response: 'disputed', p_reason: 'Wrong score' } },
      { name: 'withdraw_match_result', args: { p_submission_id: S, p_reason: null } }]);
    assert.deepEqual([RESPOND_RPC, WITHDRAW_RPC], ['respond_to_match_result', 'withdraw_match_result']);
    assert.equal(client.calls.length, 0);
  });

  test('an invalid dispute is refused without calling the database', async () => {
    const client = createSupabaseMock(undefined, { rpc: ok });
    assert.deepEqual(await respondToMatchResult(client, { submissionId: S, response: 'disputed', reason: ' a ' }, quiet),
      { status: 'error', message: 'A dispute needs a reason of at least 3 characters.' });
    assert.equal(client.rpcCalls.length, 0);
  });

  test("the database's own messages are shown as written", async () => {
    for (const message of ['You cannot respond to your own submission.', 'You are not an eligible opponent for this result.',
      'Your side has already responded to this result.', 'This result is no longer awaiting confirmation.',
      'Only the person who submitted this result can withdraw it.', 'Only a result awaiting confirmation or disputed can be withdrawn.']) {
      const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.raised(message) }) });
      assert.deepEqual(await respondToMatchResult(client, { submissionId: S, response: 'confirmed' }, quiet), { status: 'error', message });
      assert.deepEqual(await withdrawMatchResult(client, { submissionId: S }, quiet), { status: 'error', message });
    }
  });

  test('missing functions (Live) are unavailable; other errors are generic; nothing throws', async () => {
    for (const error of [ERRORS.missingFunction, ERRORS.undefinedFunction]) {
      const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error }) });
      assert.deepEqual(await respondToMatchResult(client, { submissionId: S, response: 'confirmed' }, quiet),
        { status: 'unavailable', message: UNAVAILABLE_RESPONSE_ERROR });
      assert.deepEqual(await withdrawMatchResult(client, { submissionId: S }, quiet), { status: 'unavailable', message: UNAVAILABLE_RESPONSE_ERROR });
    }
    for (const rpc of [() => ({ data: null, error: ERRORS.rpcPermission }), () => ({ data: null, error: ERRORS.network }),
      () => ({ data: null, error: ERRORS.jwt }), () => ({ data: null, error: null }), () => { throw new TypeError('Failed to fetch'); },
      () => Promise.reject(new Error('socket hang up'))]) {
      const client = createSupabaseMock(undefined, { rpc });
      assert.deepEqual(await respondToMatchResult(client, { submissionId: S, response: 'confirmed' }, quiet), { status: 'error', message: GENERIC_SUBMIT_ERROR });
      assert.deepEqual(await withdrawMatchResult(client, { submissionId: S }, quiet), { status: 'error', message: GENERIC_SUBMIT_ERROR });
    }
  });

  test('error handling is shared with result submission (same rules, own unavailable message)', async () => {
    assert.deepEqual(classifyResultRpcError(ERRORS.missingFunction, 'X'), { status: 'unavailable', message: 'X' });
    const client = createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.missingFunction }) });
    assert.deepEqual(await submitMatchResult(client, {}, quiet), { status: 'unavailable', message: UNAVAILABLE_SUBMIT_ERROR });
  });
});

describe('details refresh key (status change keeps the version id)', () => {
  const v = (status, updatedAt = '2026-12-08T10:00:00Z') => ({ id: S, status, updatedAt });
  test('changes when a version is added or its status or update time changes', () => {
    const before = resultDetailKey('challenge', 'c1', [v('pending_confirmation')]);
    assert.notEqual(resultDetailKey('challenge', 'c1', [v('confirmed', '2026-12-08T10:05:00Z')]), before);
    assert.notEqual(resultDetailKey('challenge', 'c1', [v('disputed')]), before);                         // status only
    assert.notEqual(resultDetailKey('challenge', 'c1', [v('pending_confirmation', '2026-12-08T10:01:00Z')]), before); // first of two sides
    assert.notEqual(resultDetailKey('challenge', 'c1', [v('pending_confirmation'), { id: 'x', status: 'pending_confirmation' }]), before);
    assert.equal(resultDetailKey('challenge', 'c1', [v('pending_confirmation')]), before);                 // nothing changed
    assert.equal(resultDetailKey('team', 'c1', []), '');
    assert.equal(resultDetailKey('team', 'c1', undefined), '');
    assert.match(resultDetailKey('team', 'm1', [v('approved')]), /^match:m1\|/);
  });
});

describe('Withdraw is not offered in the UI', () => {
  // Withdraw may only be shown to the person who submitted a result, and the
  // app cannot tell who that is without reading private account ids. Until a
  // safe "submitted by me" signal exists, the Match details UI must not offer
  // or call withdraw (the wrapper stays for tests and future work).
  test('src/RackStats.jsx never calls withdrawMatchResult or opens a withdraw dialog', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../src/RackStats.jsx', import.meta.url), 'utf8');
    for (const banned of ['withdrawMatchResult', 'withdraw_match_result', "'withdraw-result'", 'canWithdraw', 'WITHDRAW_NOTE', '> Withdraw<']) {
      assert.ok(!src.includes(banned), `RackStats.jsx still contains ${banned}`);
    }
    assert.ok(src.includes('respondToMatchResult'), 'Confirm / Dispute are still wired');
  });
});
