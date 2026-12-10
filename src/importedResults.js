// Imported historical results (0018) and their verification route (0020).
// An imported row never changes. An organiser links it to a fixture, submits
// it into the normal result workflow (both players confirm, an organiser
// approves, a dispute needs the existing override with a reason) or dismisses
// it. Only an approved result is official.

const UNAVAILABLE = new Set(['PGRST202', '42883', '42P01', 'PGRST205']);
export const VERIFY_UNAVAILABLE = 'Verifying imported results is not available on this server yet.';
export const DISMISS_REASON_MIN = 10;
export const DISMISS_WARNING = 'Dismissing is final and cannot be undone. The imported record is kept and marked as dismissed with your reason; it can never be linked or submitted for verification again.';

export const IMPORTED_STATE_LABELS = {
  unverified: 'Unverified',
  linked: 'Linked to a fixture',
  awaiting_confirmation: 'Awaiting both players',
  confirmed: 'Confirmed · awaiting approval',
  disputed: 'Disputed',
  in_review: 'Correction under review',
  verified: 'Verified',
  returned: 'Returned (rejected or withdrawn)',
  dismissed: 'Dismissed'
};
export const importedStateLabel = state => IMPORTED_STATE_LABELS[state] || 'Unverified';

const ACTIONABLE = new Set(['unverified', 'linked', 'returned']);
export const DRAW_NOTE = 'A draw cannot be verified: a 1v1 needs a winner who reaches the race-to. Dismiss it instead.';
export const isDrawResult = row => row != null && Number(row.home_score) === Number(row.away_score);
// What the organiser may do with a row (the server checks again). A draw can
// never become a result (the database refuses draws), so it is dismiss-only.
export function importedResultActions(row, { verification = true } = {}) {
  if (!verification) return { link: false, submit: false, dismiss: false, note: VERIFY_UNAVAILABLE };
  if (row?.fixture_type !== 'challenge') return { link: false, submit: false, dismiss: false, note: 'Team historical results are read-only for now.' };
  const open = ACTIONABLE.has(row.state ?? 'unverified');
  if (isDrawResult(row)) return { link: false, submit: false, dismiss: open, note: open ? DRAW_NOTE : null };
  return { link: open, submit: open, dismiss: open, note: null };
}

const norm = s => String(s ?? '').trim().toLowerCase();
const FINISHED = new Set(['finished', 'completed', 'cancelled', 'canceled']);
// Fixtures between the two imported players that could take the result:
// same league (the caller passes the league's challenges), not finished or
// cancelled, not in the future. The imported date's fixtures come first.
export function candidateFixtures(row, challenges, players, now = Date.now()) {
  const named = n => (players || []).filter(p => !p.archivedAt && norm(p.name) === norm(n)).map(p => p.id);
  const [home, away] = [named(row?.home_name), named(row?.away_name)];
  if (home.length !== 1 || away.length !== 1) return [];
  const pair = new Set([home[0], away[0]]);
  const day = row.played_on || '';
  return (challenges || [])
    .filter(c => pair.has(c.playerAId) && pair.has(c.playerBId) && c.playerAId !== c.playerBId)
    .filter(c => !FINISHED.has(norm(c.status)) && !(c.date && new Date(c.date).getTime() > now + 3600e3))
    .map(c => ({ ...c, sameDay: !!day && String(c.date || '').slice(0, 10) === day }))
    .sort((a, b) => Number(b.sameDay) - Number(a.sameDay) || String(b.date || '').localeCompare(String(a.date || '')));
}

// The fixture a submission would use when the organiser picks none.
export const knownFixtureId = row => row?.challenge_id || null;

// Does submitting need a race-to from the organiser? Yes when a new fixture
// will be created, or when the linked fixture has no race-to yet (the server
// then sets ONLY that fixture's race_to, and only if it has no result history).
export function submitNeedsRaceTo(row, challenges = []) {
  const id = knownFixtureId(row);
  if (!id) return { needed: true, createsFixture: true };
  const fixture = challenges.find(c => c.id === id);
  return { needed: !!fixture && !(Number(fixture.raceTo) > 0), createsFixture: false };
}

export function dismissReasonError(reason) {
  return String(reason ?? '').trim().length < DISMISS_REASON_MIN ? `Give a reason of at least ${DISMISS_REASON_MIN} characters.` : '';
}
export function raceToError(raceTo, row) {
  if (isDrawResult(row)) return DRAW_NOTE;
  const n = Number(raceTo);
  if (!Number.isInteger(n) || n < 1 || n > 99) return 'Race-to must be a whole number from 1 to 99.';
  if (row && Math.max(row.home_score, row.away_score) !== n) return `The winner's score (${Math.max(row.home_score, row.away_score)}) must equal the race-to.`;
  return '';
}

const message = (error, fallback) => (UNAVAILABLE.has(String(error?.code || '')) ? VERIFY_UNAVAILABLE : (error?.message || fallback));

// { ok, verification, results } — verification false when 0020 is not on the
// server: the rows are then read straight from the table, without actions.
export async function listImportedResults(client, leagueId) {
  const r = await client.rpc('league_imported_results', { p_league_id: leagueId });
  if (!r.error) return { ok: true, verification: true, results: Array.isArray(r.data) ? r.data : [] };
  if (!UNAVAILABLE.has(String(r.error.code || ''))) return { ok: false, error: r.error.message || 'Imported results could not be loaded.' };
  const t = await client.from('league_import_results')
    .select('id,import_id,fixture_type,challenge_id,match_id,home_name,away_name,played_on,home_score,away_score,status,created_at')
    .eq('league_id', leagueId).order('played_on', { ascending: true }).limit(500);
  if (t.error) return { ok: false, error: t.error.message || 'Imported results could not be loaded.' };
  return { ok: true, verification: false, results: (t.data ?? []).map(x => ({ ...x, state: 'unverified', imported_challenge_id: x.challenge_id })) };
}

// Ids of open import versions the signed-in organiser submitted in this league
// (0020 my_import_submissions). Never rejects; on any error the set is empty,
// so the override stays offered and the database still refuses it.
export async function loadMyImportSubmissions(client, leagueId) {
  try {
    const { data, error } = await client.rpc('my_import_submissions', { p_league_id: leagueId });
    return error ? new Set() : new Set(Array.isArray(data) ? data : []);
  } catch {
    return new Set();
  }
}

export async function linkImportedResult(client, { resultId, challengeId }) {
  const { data, error } = await client.rpc('organiser_link_imported_result', { p_result_id: resultId, p_challenge_id: challengeId });
  return error ? { ok: false, error: message(error, 'The result could not be linked.') } : { ok: true, id: data };
}
export async function submitImportedResult(client, { resultId, challengeId = null, raceTo = null, note = null }) {
  const { data, error } = await client.rpc('organiser_submit_imported_result', {
    p_result_id: resultId, p_challenge_id: challengeId, p_race_to: raceTo === '' || raceTo == null ? null : Number(raceTo), p_note: note || null
  });
  return error ? { ok: false, error: message(error, 'The result could not be submitted.') } : { ok: true, submissionId: data };
}
export async function dismissImportedResult(client, { resultId, reason }) {
  const { data, error } = await client.rpc('organiser_dismiss_imported_result', { p_result_id: resultId, p_reason: reason });
  return error ? { ok: false, error: message(error, 'The result could not be dismissed.') } : { ok: true, id: data };
}
