// Organiser player administration (implementation step 6): opening stats,
// archive and restore. Pure helpers plus RPC wrappers; no React, no UI.
// Calls the existing functions of migration 0003:
//   organiser_set_opening_stats(p_player_id uuid, p_stats jsonb, p_reason text) → uuid
//   organiser_archive_player(p_player_id uuid, p_reason text) → uuid
//   organiser_restore_player(p_player_id uuid, p_reason text) → uuid
//
//  * Opening stats are changed ONLY through organiser_set_opening_stats. There
//    is no fallback to writing player statistics directly: if the function is
//    missing (Live before 0002–0005) the call reports "unavailable".
//  * The database decides who may act (owners and organisers; nobody may
//    change the opening stats of their own linked player). The checks here
//    mirror the server's validation exactly (same rules, order and messages)
//    so invalid input never reaches the database; they add no restrictions.
//  * The archive reason is only ever sent; it is never read back here.
import { callResultRpc } from './resultSubmission.js';
import { isServerId } from './fixtures.js';

export const OPENING_STATS_RPC = 'organiser_set_opening_stats';
export const ARCHIVE_RPC = 'organiser_archive_player';
export const RESTORE_RPC = 'organiser_restore_player';
export const REASON_MIN = 10;
export const MAX_STAT = 100000;

// The 11 editable opening statistics (form is not edited in this step).
export const OPENING_STAT_KEYS = ['played', 'wins', 'losses', 'frames_won', 'frames_lost', 'golden_breaks',
  'run_out_bnf', 'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken'];
export const OPENING_STATS_COLUMNS = `player_id,${OPENING_STAT_KEYS.join(',')},form`;

export const UNAVAILABLE_OPENING_STATS_ERROR = 'Opening stats are not available on this server yet.';
export const UNAVAILABLE_ARCHIVE_ERROR = 'Archiving players is not available on this server yet.';
export const OPENING_STATS_MISSING_ERROR = 'Opening stats are missing for this player.';
export const OPENING_STATS_LOAD_ERROR = 'Could not load opening stats. Please try again.';
export const INVALID_PLAYER_ERROR = 'This player could not be found.';
export const NO_CHANGES = 'No changes to save';

// Mirrors _require_reason(p_reason, 10, p_what). null when valid.
export function reasonError(reason, what) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  return text.length < REASON_MIN ? `${what} needs a reason of at least ${REASON_MIN} characters.` : null;
}
export const openingStatsReasonError = reason => reasonError(reason, 'Changing opening stats');
export const archiveReasonError = reason => reasonError(reason, 'Archiving a player');
export const restoreReasonError = reason => reasonError(reason, 'Restoring a player');

// Mirrors _json_int(p_stats, k, k) for one SENT key. The server only checks
// the keys it is sent. Form values are strings; blank is not a number.
export function statValueError(key, raw) {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  const n = text === '' ? NaN : Number(text);
  if (!Number.isFinite(n)) return `${key} must be a whole number.`;
  if (n !== Math.trunc(n) || n < 0 || n > MAX_STAT) return `${key} must be a whole number of 0 or more.`;
  return null;
}

// Mirrors the checks organiser_set_opening_stats runs on the MERGED values
// (opening row + sent changes), in the server's order and with its messages:
//   2. wins + losses ≤ played
//   then _stats_limit_error(merged, frames_won, frames_won + frames_lost):
//   3. golden_breaks ≤ frames_won
//   4. run_out_bnf ≤ frames_won
//   5. golden_breaks + run_out_bnf ≤ least(frames_won, successful_breaks)
//   6. successful_breaks + dry_breaks ≤ frames_won + frames_lost
//   7. pots_made ≤ shots_taken
// (Rule 1 is statValueError, per sent key.) null when valid.
export function openingStatsLimitError(m) {
  if (m.wins + m.losses > m.played) return 'Wins plus losses cannot exceed matches played.';
  const fw = m.frames_won, fp = m.frames_won + m.frames_lost;
  const g = m.golden_breaks, r = m.run_out_bnf, d = m.dry_breaks, s = m.successful_breaks;
  if (g > fw) return `Golden breaks (${g}) cannot exceed frames won (${fw}).`;
  if (r > fw) return `Break-and-runs (${r}) cannot exceed frames won (${fw}).`;
  if (g + r > Math.min(fw, s)) return `Golden breaks plus break-and-runs (${g + r}) cannot exceed frames won (${fw}) or successful breaks (${s}).`;
  if (s + d > fp) return `Successful plus dry breaks (${s + d}) cannot exceed frames played (${fp}).`;
  if (m.pots_made > m.shots_taken) return `Pots made (${m.pots_made}) cannot exceed shots taken (${m.shots_taken}).`;
  return null;
}

// The server checks sent keys in jsonb key order (shorter keys first, then
// byte order); the first invalid one is reported.
const jsonbKeyOrder = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

// RPC arguments for one opening-stats change. Returns { args }, { unchanged }
// or { error }. opening: the player's current opening row (numbers, keyed by
// OPENING_STAT_KEYS); form: raw form values keyed the same way.
// Order (as the server): reason, then each changed key, then rules 2–7.
export function buildOpeningStatsArgs({ playerId, opening, form = {}, reason }) {
  if (!isServerId(playerId)) return { error: INVALID_PLAYER_ERROR };
  if (!opening) return { error: OPENING_STATS_MISSING_ERROR };
  const reasonErr = openingStatsReasonError(reason);
  if (reasonErr) return { error: reasonErr };
  const changed = OPENING_STAT_KEYS.filter(k => {
    const raw = form[k];
    if (raw === undefined) return false;
    const text = String(raw).trim();
    return !(text !== '' && Number(text) === Number(opening[k]));
  });
  if (!changed.length) return { unchanged: true };
  for (const k of [...changed].sort(jsonbKeyOrder)) {
    const err = statValueError(k, form[k]);
    if (err) return { error: err };
  }
  const stats = Object.fromEntries(changed.map(k => [k, Number(String(form[k]).trim())]));
  const merged = { ...Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, Number(opening[k]) || 0])), ...stats };
  const limitErr = openingStatsLimitError(merged);
  if (limitErr) return { error: limitErr };
  return { args: { p_player_id: playerId, p_stats: stats, p_reason: reason.trim() } };
}

// Reads one player's opening row (explicit columns). Resolves (never rejects)
// to { status: 'ready', opening } | { status: 'unavailable' | 'error', message }.
export async function fetchOpeningStats(client, playerId, { log = console.error } = {}) {
  if (!isServerId(playerId)) return { status: 'error', message: INVALID_PLAYER_ERROR };
  try {
    const { data, error } = await client.from('player_opening_stats').select(OPENING_STATS_COLUMNS).eq('player_id', playerId);
    if (error) {
      const code = String(error.code || '');
      if (code === 'PGRST205' || code === '42P01') return { status: 'unavailable', message: UNAVAILABLE_OPENING_STATS_ERROR };
      log('player_opening_stats failed:', error);
      return { status: 'error', message: OPENING_STATS_LOAD_ERROR };
    }
    const row = Array.isArray(data) ? data[0] : null;
    if (!row) return { status: 'error', message: OPENING_STATS_MISSING_ERROR };
    return { status: 'ready', opening: Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, Number(row[k]) || 0])) };
  } catch (err) {
    log('player_opening_stats failed:', err);
    return { status: 'error', message: OPENING_STATS_LOAD_ERROR };
  }
}

// Changes opening stats through the RPC only. Resolves (never rejects) to
// { status: 'ok', id } | { status: 'error' | 'unavailable', message } |
// { status: 'unchanged' }. Invalid input is refused without calling the database.
export async function setOpeningStats(client, input, { log = console.error } = {}) {
  const built = buildOpeningStatsArgs(input);
  if (built.error) return { status: 'error', message: built.error };
  if (built.unchanged) return { status: 'unchanged', message: NO_CHANGES };
  return callResultRpc(client, OPENING_STATS_RPC, built.args, { log, unavailableMessage: UNAVAILABLE_OPENING_STATS_ERROR });
}

async function archiveCall(client, rpc, check, { playerId, reason }, { log = console.error } = {}) {
  if (!isServerId(playerId)) return { status: 'error', message: INVALID_PLAYER_ERROR };
  const err = check(reason);
  if (err) return { status: 'error', message: err };
  return callResultRpc(client, rpc, { p_player_id: playerId, p_reason: reason.trim() },
    { log, unavailableMessage: UNAVAILABLE_ARCHIVE_ERROR });
}
export const archivePlayer = (client, input, opts) => archiveCall(client, ARCHIVE_RPC, archiveReasonError, input, opts);
export const restorePlayer = (client, input, opts) => archiveCall(client, RESTORE_RPC, restoreReasonError, input, opts);
