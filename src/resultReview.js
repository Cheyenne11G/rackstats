// Organiser result review (implementation steps 5a/5b). Pure helpers plus RPC
// wrappers; no React, no UI. Calls the existing function of migration 0003:
//   organiser_review_match_result(p_submission_id uuid, p_decision text,
//                                 p_override boolean, p_reason text) → uuid
//
//  * Every call sends ALL FOUR named arguments. Live still has the old
//    baseline function organiser_review_match_result(p_submission_id,
//    p_decision, p_corrected_score_a, p_corrected_score_b, p_notes); sending
//    p_override and p_reason means a call can never resolve to it, so on Live
//    the call fails as "function not found" and is reported as unavailable.
//  * Decisions are 'approve' / 'reject' (the old function's 'approved' /
//    'rejected' are never used).
//  * The database decides who may review (owners and organisers who did not
//    take part in the fixture; a correction's author may not override-approve
//    it) and which statuses can be reviewed. The checks here only mirror the
//    reason rules so invalid input never reaches the database.
//  * Errors are handled exactly like submission and responses (shared helper).
import { callResultRpc } from './resultSubmission.js';
import { isServerId } from './fixtures.js';

export const REVIEW_RPC = 'organiser_review_match_result';
export const REVIEW_REASON_MIN = 10;
export const UNAVAILABLE_REVIEW_ERROR = 'Result review is not available on this server yet.';
export const INVALID_SUBMISSION_ERROR = 'This result could not be found.';

// Reason check (mirrors _require_reason(p_reason, 10, ...)). null when valid.
export function reviewReasonError(reason, what = 'A reason') {
  const text = typeof reason === 'string' ? reason.trim() : '';
  return text.length < REVIEW_REASON_MIN
    ? `${what} needs a reason of at least ${REVIEW_REASON_MIN} characters.`
    : null;
}

// RPC arguments for one review action. Returns { args } or { error }.
// action: 'approve' | 'override' | 'reject'.
export function buildReviewArgs({ submissionId, action, reason }) {
  if (!isServerId(submissionId)) return { error: INVALID_SUBMISSION_ERROR };
  if (action === 'approve') {
    return { args: { p_submission_id: submissionId, p_decision: 'approve', p_override: false, p_reason: null } };
  }
  if (action === 'override' || action === 'reject') {
    const err = reviewReasonError(reason, action === 'override' ? 'An override' : 'A rejection');
    if (err) return { error: err };
    return { args: { p_submission_id: submissionId, p_decision: action === 'override' ? 'approve' : 'reject',
      p_override: action === 'override', p_reason: reason.trim() } };
  }
  return { error: 'Review action must be approve, override or reject.' };
}

// Which review actions a version offers to someone who may review (owner or
// organiser in the UI). The database still decides: participants (D5) and a
// correction's author (D11) are refused there. Override is never offered for
// a confirmed result (a normal approval covers it), nor for an imported result
// the reader submitted (ownImport): the database refuses that override (0020).
export function reviewActions(version, { canReview = false, ownImport = false } = {}) {
  if (!canReview || !version) return [];
  if (version.status === 'confirmed') return ['approve', 'reject'];
  if (version.status === 'pending_confirmation' || version.status === 'disputed') return ownImport ? ['reject'] : ['override', 'reject'];
  return [];
}
export const OWN_IMPORT_OVERRIDE_NOTE = 'You submitted this imported result, so another owner or organiser must approve it with an override.';

export const REVIEW_PARTICIPANT_NOTE = 'You cannot review a fixture you took part in; the server checks this.';

// Resolves (never rejects) to
//   { status: 'ok', id } | { status: 'error' | 'unavailable', message }.
// Invalid input is refused without calling the database.
async function review(client, input, { log = console.error } = {}) {
  const built = buildReviewArgs(input);
  if (built.error) return { status: 'error', message: built.error };
  return callResultRpc(client, REVIEW_RPC, built.args, { log, unavailableMessage: UNAVAILABLE_REVIEW_ERROR });
}

// Approves a confirmed result. No reason.
export const approveResult = (client, { submissionId }, opts) =>
  review(client, { submissionId, action: 'approve' }, opts);

// Approves a pending or disputed result by explicit override (reason ≥ 10).
export const overrideApproveResult = (client, { submissionId, reason }, opts) =>
  review(client, { submissionId, action: 'override', reason }, opts);

// Rejects an open result (reason ≥ 10).
export const rejectResult = (client, { submissionId, reason }, opts) =>
  review(client, { submissionId, action: 'reject', reason }, opts);
