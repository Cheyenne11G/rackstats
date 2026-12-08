// Opponent confirmation, dispute and withdrawal (implementation step 4).
// Pure helpers plus two RPC wrappers; no React. Calls the existing functions
// of migration 0003:
//   respond_to_match_result(p_submission_id uuid, p_response text, p_reason text) → uuid
//   withdraw_match_result(p_submission_id uuid, p_reason text) → uuid
//
//  * The database decides who may act (option b). The frontend cannot tell
//    who the viewer's player is (players.user_id is private, 0010), so it
//    offers the actions to everyone who can see the version and reports the
//    database's answer:
//      - respond: a linked player on a side that still has to respond
//        (never the person who submitted a player result);
//      - withdraw: only the person who submitted the version.
//  * Confirming needs no reason; disputing needs one (≥ 3 characters after
//    trimming, as the database requires).
//  * Errors are handled exactly like result submission (shared helper).
import { callResultRpc } from './resultSubmission.js';

export const RESPOND_RPC = 'respond_to_match_result';
export const WITHDRAW_RPC = 'withdraw_match_result';
export const DISPUTE_REASON_MIN = 3;
export const UNAVAILABLE_RESPONSE_ERROR = 'Result confirmation is not available on this server yet.';

export const OPPOSING_SIDE_NOTE = 'Only a player on the opposing side can respond.';
export const WITHDRAW_NOTE = 'Only the player who submitted this result can withdraw it.';

// Which actions a version offers (the database still decides who may use them).
export const canRespondTo = version => version?.status === 'pending_confirmation';
export const canWithdraw = version => version?.status === 'pending_confirmation' || version?.status === 'disputed';

// Sides ('home' / 'away') that still have to respond to a pending version.
export function waitingSides(version, responses = []) {
  if (!canRespondTo(version)) return [];
  const answered = new Set(responses.filter(r => r.submissionId === version.id).map(r => r.side));
  return (version.requiredSides || []).filter(side => !answered.has(side));
}

// Dispute reason check (mirrors _require_reason(p_reason, 3, 'A dispute')).
export function disputeReasonError(reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  return text.length < DISPUTE_REASON_MIN
    ? `A dispute needs a reason of at least ${DISPUTE_REASON_MIN} characters.`
    : null;
}

// RPC arguments for a response. Returns { args } or { error }.
export function buildResponseArgs({ submissionId, response, reason }) {
  if (!submissionId) return { error: 'This result could not be found.' };
  if (response === 'confirmed') {
    return { args: { p_submission_id: submissionId, p_response: 'confirmed', p_reason: null } };
  }
  if (response === 'disputed') {
    const err = disputeReasonError(reason);
    if (err) return { error: err };
    return { args: { p_submission_id: submissionId, p_response: 'disputed', p_reason: reason.trim() } };
  }
  return { error: 'Response must be confirmed or disputed.' };
}

// Confirms or disputes a version. Resolves (never rejects) to
//   { status: 'ok', id } | { status: 'error' | 'unavailable', message }.
// Invalid input is refused without calling the database.
export async function respondToMatchResult(client, { submissionId, response, reason }, { log = console.error } = {}) {
  const built = buildResponseArgs({ submissionId, response, reason });
  if (built.error) return { status: 'error', message: built.error };
  return callResultRpc(client, RESPOND_RPC, built.args, { log, unavailableMessage: UNAVAILABLE_RESPONSE_ERROR });
}

// Withdraws a version (submitter only; pending or disputed). No reason is collected.
export async function withdrawMatchResult(client, { submissionId }, { log = console.error } = {}) {
  if (!submissionId) return { status: 'error', message: 'This result could not be found.' };
  return callResultRpc(client, WITHDRAW_RPC, { p_submission_id: submissionId, p_reason: null },
    { log, unavailableMessage: UNAVAILABLE_RESPONSE_ERROR });
}
