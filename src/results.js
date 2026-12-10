// Results data layer (implementation step 2): read-only access to the match
// result workflow of migrations 0002–0004.
//
//  * Read-only. Nothing here submits, confirms, disputes, withdraws, approves,
//    corrects or reverses a result; those are later steps.
//  * Row-level security decides what each reader sees. Owners and organisers
//    see every version; participants also see their own fixtures' open
//    versions; other members see approved versions only. A version the reader
//    may not see is simply absent, so these helpers never treat a missing row
//    as an error and never filter by role themselves.
//  * Explicit column lists only (never '*'). No players columns are read here,
//    so the players column privacy of migration 0010 (user_id, email,
//    archived_*) is never touched. Account ids are not read either:
//    participant_user_ids, submitted_by_user_id, responded_by_user_id,
//    entered_by_user_id, organiser_reviewed_by and reversed_by are left out.
//  * Every fetch resolves (never rejects) to
//      { status: 'ready', ... }        data loaded (possibly empty)
//      { status: 'unavailable', ... }  this database has no results workflow
//                                      (Live before migrations 0002–0005)
//      { status: 'error', error }      anything else (permission, network, ...)
//    so a results failure can never break league loading.

export const VERSION_COLUMNS = [
  'id', 'league_id', 'match_id', 'challenge_id', 'status', 'home_score', 'away_score',
  'created_via', 'supersedes_id', 'required_sides', 'submitted_by_player_id',
  'created_at', 'updated_at', 'organiser_reviewed_at', 'review_reason', 'override_reason', 'reversed_at', 'reversal_reason'
].join(',');

export const GAME_COLUMNS = [
  'id', 'submission_id', 'game_no', 'home_player_id', 'away_player_id', 'home_frames', 'away_frames'
].join(',');

export const STATS_COLUMNS = [
  'id', 'submission_id', 'player_id', 'game_no', 'golden_breaks', 'run_out_bnf', 'dry_breaks',
  'successful_breaks', 'pots_made', 'shots_taken', 'entered_by_role', 'entered_at'
].join(',');

export const RESPONSE_COLUMNS = [
  'id', 'submission_id', 'side', 'response', 'responded_player_id', 'reason', 'responded_at'
].join(',');

export const LINE_COLUMNS = [
  'submission_id', 'league_id', 'fixture_type', 'fixture_id', 'fixture_date', 'approved_at', 'game_no',
  'player_id', 'side', 'won', 'frames_won', 'frames_lost', 'stats_recorded', 'golden_breaks', 'run_out_bnf',
  'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken'
].join(',');

// --- statuses ----------------------------------------------------------------

export const RESULT_STATUSES = ['pending_confirmation', 'confirmed', 'disputed', 'approved',
  'rejected', 'withdrawn', 'superseded', 'reversed'];
export const OPEN_RESULT_STATUSES = ['pending_confirmation', 'confirmed', 'disputed'];

const STATUS_LABELS = {
  pending_confirmation: 'Awaiting confirmation',
  confirmed: 'Confirmed, awaiting approval',
  disputed: 'Disputed, awaiting review',
  approved: 'Approved',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
  superseded: 'Replaced by a correction',
  reversed: 'Reversed'
};

export const resultStatusLabel = status => STATUS_LABELS[status] || 'Unknown status';
export const isOpenResultStatus = status => OPEN_RESULT_STATUSES.includes(status);

// --- errors ------------------------------------------------------------------

// Missing table/view (PostgREST PGRST205, Postgres 42P01) or missing column
// (42703: Live's baseline match_result_submissions lacks the 0002 columns)
// means this database has no results workflow yet. Everything else, including
// permission denied (42501) and network failures, is a real error.
const UNAVAILABLE_CODES = new Set(['PGRST205', '42P01', '42703']);
const UNAVAILABLE_MESSAGE = /could not find the table|relation .* does not exist|column .* does not exist/i;

export function classifyResultError(error) {
  if (!error) return null;
  if (UNAVAILABLE_CODES.has(String(error.code || ''))) return 'unavailable';
  if (!error.code && UNAVAILABLE_MESSAGE.test(String(error.message || ''))) return 'unavailable';
  return 'error';
}

const errorText = error => String(error?.message || error || 'Unknown error');

// Runs one query; resolves to { rows } or { status, error }. Never rejects.
async function run(query) {
  try {
    const { data, error } = await query();
    if (error) return { status: classifyResultError(error), error: errorText(error) };
    return { rows: Array.isArray(data) ? data : [] };
  } catch (err) {
    return { status: 'error', error: errorText(err) };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID.test(value);

// --- mapping -----------------------------------------------------------------

const int = value => (value === null || value === undefined ? null : Number(value));

export function mapResultVersion(row) {
  return {
    id: row.id,
    leagueId: row.league_id,
    fixtureType: row.challenge_id ? 'challenge' : 'match',
    fixtureId: row.challenge_id || row.match_id || '',
    status: row.status,
    statusLabel: resultStatusLabel(row.status),
    homeScore: int(row.home_score),
    awayScore: int(row.away_score),
    createdVia: row.created_via || 'player',
    isCorrection: row.created_via === 'organiser_correction',
    isImport: row.created_via === 'organiser_import',
    supersedesId: row.supersedes_id || null,
    requiredSides: Array.isArray(row.required_sides) ? row.required_sides : [],
    submittedByPlayerId: row.submitted_by_player_id || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    reviewedAt: row.organiser_reviewed_at || null,
    reviewReason: row.review_reason || null,
    overrideReason: row.override_reason || null,
    reversedAt: row.reversed_at || null,
    reversalReason: row.reversal_reason || null
  };
}

export const mapResultGame = row => ({
  id: row.id, submissionId: row.submission_id, gameNo: int(row.game_no),
  homePlayerId: row.home_player_id, awayPlayerId: row.away_player_id,
  homeFrames: int(row.home_frames), awayFrames: int(row.away_frames)
});

const STAT_KEYS = [['golden_breaks', 'goldenBreaks'], ['run_out_bnf', 'runOutBnF'], ['dry_breaks', 'dryBreaks'],
  ['successful_breaks', 'successfulBreaks'], ['pots_made', 'potsMade'], ['shots_taken', 'shotsTaken']];
const mapStats = row => Object.fromEntries(STAT_KEYS.map(([db, ui]) => [ui, Number(row[db]) || 0]));

export const mapResultStatsLine = row => ({
  id: row.id, submissionId: row.submission_id, playerId: row.player_id, gameNo: int(row.game_no),
  ...mapStats(row), enteredByRole: row.entered_by_role, enteredAt: row.entered_at || null
});

export const mapResultResponse = row => ({
  id: row.id, submissionId: row.submission_id, side: row.side, response: row.response,
  respondedPlayerId: row.responded_player_id, reason: row.reason || null, respondedAt: row.responded_at || null
});

export const mapResultPlayerLine = row => ({
  submissionId: row.submission_id, leagueId: row.league_id, fixtureType: row.fixture_type, fixtureId: row.fixture_id,
  fixtureDate: row.fixture_date || null, approvedAt: row.approved_at || null, gameNo: int(row.game_no),
  playerId: row.player_id, side: row.side, won: !!row.won,
  framesWon: Number(row.frames_won) || 0, framesLost: Number(row.frames_lost) || 0,
  statsRecorded: !!row.stats_recorded, ...mapStats(row)
});

// --- grouping ----------------------------------------------------------------

// UI fixture type ('team' | 'challenge' | 'match') → result key.
export const fixtureResultKey = (type, fixtureId) => `${type === 'challenge' ? 'challenge' : 'match'}:${fixtureId}`;

// Oldest first. On equal timestamps a correction sorts after the version it replaces.
const byCreated = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
  || (a.supersedesId === b.id ? 1 : b.supersedesId === a.id ? -1 : 0)
  || String(a.id).localeCompare(String(b.id));

// Groups visible versions by fixture. Nothing is dropped: `history` holds every
// version (oldest first), `open` is the version awaiting confirmation or
// review, `approved` the approved one (both can exist: a pending correction of
// an approved result), and `supersededBy` links each replaced version to the
// correction that replaced it.
export function groupResultVersions(versions) {
  const groups = {};
  for (const v of [...versions].sort(byCreated)) {
    const key = fixtureResultKey(v.fixtureType, v.fixtureId);
    const g = groups[key] || (groups[key] = { key, fixtureType: v.fixtureType, fixtureId: v.fixtureId,
      history: [], open: null, approved: null, supersededBy: {} });
    g.history.push(v);
    if (isOpenResultStatus(v.status)) g.open = v;
    if (v.status === 'approved') g.approved = v;
  }
  for (const g of Object.values(groups)) {
    for (const v of g.history) if (v.supersedesId) g.supersededBy[v.supersedesId] = v.id;
  }
  return groups;
}

export const emptyFixtureResults = (type, fixtureId) => ({ key: fixtureResultKey(type, fixtureId),
  fixtureType: type === 'challenge' ? 'challenge' : 'match', fixtureId, history: [], open: null, approved: null, supersededBy: {} });

// Key for one fixture's result details. It changes whenever a version is
// added or a version's status or update time changes (a response or a
// withdrawal keeps the version id), so Match details reloads its details.
export const resultDetailKey = (type, fixtureId, versions) => (versions && versions.length
  ? `${fixtureResultKey(type, fixtureId)}|${versions.map(v => `${v.id}:${v.status}:${v.updatedAt || ''}`).join(',')}`
  : '');

export const fixtureResults = (groups, type, fixtureId) =>
  groups?.[fixtureResultKey(type, fixtureId)] || emptyFixtureResults(type, fixtureId);

// Admin "Awaiting review" list (step 5c). Pure: uses only the results already
// loaded for the league (no queries). One entry per fixture of this league
// whose open version is pending, confirmed or disputed; closed versions never
// appear. What is visible is decided by the database (members see approved
// versions only, so their list is empty). A version whose fixture is not in the
// loaded matches/challenges is kept with fixture: null. Order: disputed first,
// then confirmed, then pending; oldest first within each.
const REVIEW_ORDER = { disputed: 0, confirmed: 1, pending_confirmation: 2 };
export function awaitingReview(resultsState, { leagueId, matches = [], challenges = [] } = {}) {
  if (!resultsState || resultsState.status !== 'ready' || !leagueId || resultsState.leagueId !== leagueId) return [];
  const fixtures = new Map();
  for (const m of matches) if (m && m.leagueId === leagueId) fixtures.set(fixtureResultKey('team', m.id), { fixture: m, type: 'team' });
  for (const c of challenges) if (c && c.leagueId === leagueId) fixtures.set(fixtureResultKey('challenge', c.id), { fixture: c, type: 'challenge' });
  const out = [];
  for (const g of Object.values(resultsState.groups || {})) {
    const version = g.open;
    if (!version || !isOpenResultStatus(version.status)) continue;
    if (version.leagueId && version.leagueId !== leagueId) continue;
    const found = fixtures.get(g.key);
    out.push({ key: g.key, type: found ? found.type : (g.fixtureType === 'challenge' ? 'challenge' : 'team'),
      fixture: found ? found.fixture : null, version });
  }
  return out.sort((a, b) => REVIEW_ORDER[a.version.status] - REVIEW_ORDER[b.version.status]
    || String(a.version.createdAt || '').localeCompare(String(b.version.createdAt || ''))
    || a.key.localeCompare(b.key));
}

// Detail rows grouped by version id: { [submissionId]: { games, stats, responses } }.
export function groupResultDetail({ games = [], stats = [], responses = [] }, submissionIds = []) {
  const out = Object.fromEntries(submissionIds.map(id => [id, { games: [], stats: [], responses: [] }]));
  const slot = id => out[id] || (out[id] = { games: [], stats: [], responses: [] });
  for (const g of games) slot(g.submissionId).games.push(g);
  for (const s of stats) slot(s.submissionId).stats.push(s);
  for (const r of responses) slot(r.submissionId).responses.push(r);
  for (const d of Object.values(out)) {
    d.games.sort((a, b) => a.gameNo - b.gameNo);
    d.responses.sort((a, b) => (a.side === b.side ? 0 : a.side === 'home' ? -1 : 1));
  }
  return out;
}

// --- fetches (never reject) --------------------------------------------------

// Every result version of the league that this reader may see.
export async function fetchLeagueResultVersions(client, leagueId) {
  if (!isUuid(leagueId)) return { status: 'error', error: 'The league has not been saved to the server.', versions: [] };
  const r = await run(() => client.from('match_result_submissions').select(VERSION_COLUMNS)
    .eq('league_id', leagueId).order('created_at', { ascending: true }));
  if (r.status) return { status: r.status, error: r.error, versions: [] };
  return { status: 'ready', error: null, versions: r.rows.map(mapResultVersion) };
}

// Games, stats lines and responses of the given versions (one fixture's).
export async function fetchResultDetail(client, { leagueId, submissionIds }) {
  const ids = [...new Set((submissionIds || []).filter(isUuid))];
  const empty = { games: [], stats: [], responses: [] };
  if (!isUuid(leagueId)) return { status: 'error', error: 'The league has not been saved to the server.', ...empty, bySubmission: {} };
  if (ids.length === 0) return { status: 'ready', error: null, ...empty, bySubmission: {} };
  const q = (table, cols, order) => run(() => client.from(table).select(cols)
    .eq('league_id', leagueId).in('submission_id', ids).order(order, { ascending: true }));
  const [g, s, r] = await Promise.all([
    q('match_result_games', GAME_COLUMNS, 'game_no'),
    q('match_result_player_stats', STATS_COLUMNS, 'entered_at'),
    q('match_result_responses', RESPONSE_COLUMNS, 'responded_at')
  ]);
  const failed = [g, s, r].filter(x => x.status);
  if (failed.length) {
    const unavailable = failed.find(x => x.status === 'unavailable');
    const first = unavailable || failed[0];
    return { status: first.status, error: first.error, ...empty, bySubmission: {} };
  }
  const detail = { games: g.rows.map(mapResultGame), stats: s.rows.map(mapResultStatsLine), responses: r.rows.map(mapResultResponse) };
  return { status: 'ready', error: null, ...detail, bySubmission: groupResultDetail(detail, ids) };
}

// One player's approved result lines (one per game; a 1v1 is one game), newest first.
export async function fetchPlayerResultLines(client, { leagueId, playerId }) {
  if (!isUuid(leagueId) || !isUuid(playerId)) return { status: 'error', error: 'The player has not been saved to the server.', lines: [] };
  const r = await run(() => client.from('result_player_lines').select(LINE_COLUMNS)
    .eq('league_id', leagueId).eq('player_id', playerId)
    .order('fixture_date', { ascending: false }).order('game_no', { ascending: true }));
  if (r.status) return { status: r.status, error: r.error, lines: [] };
  return { status: 'ready', error: null, lines: r.rows.map(mapResultPlayerLine) };
}

// --- loader (stale-response protection) --------------------------------------

export const IDLE_RESULTS = Object.freeze({ status: 'idle', leagueId: '', error: null, versions: [], groups: {} });
export const IDLE_RESULT_DETAIL = Object.freeze({ status: 'idle', key: '', error: null, bySubmission: {} });

// Keeps results state separate from league loading. Only the latest request of
// each kind may update state: switching league (or calling reset) makes every
// earlier league and detail response stale. Methods never reject.
//   onResults(state) / onDetail(state) receive IDLE_RESULTS / IDLE_RESULT_DETAIL shaped objects.
export function createResultsLoader(client, { onResults, onDetail }) {
  let leagueSeq = 0;
  let detailSeq = 0;
  let epoch = 0; // bumped by reset and non-quiet loads: details from before are stale
  return {
    reset() {
      leagueSeq++; detailSeq++; epoch++;
      onResults(IDLE_RESULTS);
      onDetail(IDLE_RESULT_DETAIL);
    },
    // quiet: refresh in place (after a submission). The current state stays
    // on screen until the new one arrives, and loaded details are kept: if the
    // version list changes, Match details requests new details itself.
    async loadLeague(leagueId, { quiet = false } = {}) {
      const seq = ++leagueSeq;
      if (!quiet) {
        detailSeq++; epoch++;
        onDetail(IDLE_RESULT_DETAIL);
        onResults({ ...IDLE_RESULTS, status: 'loading', leagueId });
      }
      const r = await fetchLeagueResultVersions(client, leagueId).catch(err => ({ status: 'error', error: errorText(err), versions: [] }));
      if (seq !== leagueSeq) return null;
      const state = { status: r.status, leagueId, error: r.error || null, versions: r.versions, groups: groupResultVersions(r.versions) };
      onResults(state);
      return state;
    },
    async loadDetail({ leagueId, key, submissionIds }) {
      const seq = ++detailSeq;
      const at = epoch;
      onDetail({ ...IDLE_RESULT_DETAIL, status: 'loading', key });
      const r = await fetchResultDetail(client, { leagueId, submissionIds }).catch(err => ({ status: 'error', error: errorText(err), bySubmission: {} }));
      if (seq !== detailSeq || at !== epoch) return null;
      const state = { status: r.status, key, error: r.error || null, bySubmission: r.bySubmission || {} };
      onDetail(state);
      return state;
    }
  };
}
