// Fixture helpers: team fixtures (`matches`) and 1v1 fixtures (`challenges`).
// Pure functions (no Supabase, no React), shared by src/RackStats.jsx and the
// tests, so the rows the app writes are exactly the rows the tests check.
//
// Result workflow rules (migrations 0002–0004) that shape these helpers:
//  * A fixture becomes Finished only when an organiser approves its result.
//    The database refuses any direct change to finished, so new fixtures can
//    only be Upcoming or In Progress.
//  * race_to NULL means "not set" (results cannot be submitted until it is
//    set). It is never shown as a default value.
//  * Once a fixture has a result awaiting review or approved, its score and
//    status are set by the workflow, and once it has any result history its
//    teams/players, race-to and games count are locked. An edit therefore
//    sends only the columns the user actually changed.

// Statuses the app may write. 'Finished' is set only by result approval.
export const FIXTURE_STATUSES = ['Upcoming', 'In Progress'];

// Database status text → UI label.
export function toUiStatus(value) {
  const status = String(value || 'scheduled').toLowerCase().replace(/[\s-]+/g, '_');
  if (status === 'finished' || status === 'completed') return 'Finished';
  if (status === 'in_progress' || status === 'live') return 'In Progress';
  return 'Upcoming';
}

// ISO timestamp → value for an <input type="datetime-local"> in local time
// ('YYYY-MM-DDTHH:mm'). Returns '' for a missing or invalid value.
export function toDateTimeLocal(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Server (Supabase) row ids are UUIDs. Records created only in this browser
// (for example a venue added through Admin → Add venue, which is not saved to
// the server) have short local ids and must never be written to a fixture.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isServerId = value => typeof value === 'string' && UUID_PATTERN.test(value);
export const UNSAVED_VENUE_ERROR = 'This venue has not been saved to the server yet. Choose another venue.';

// NULL (not set) stays null; anything else must be a positive whole number.
const positiveOrNull = value => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Maps a Supabase `matches` row to the UI team-fixture shape.
// `teams` (UI teams) resolves legacy rows that only have team names.
export function mapMatchRow(row, teams = []) {
  return {
    id: row.id,
    leagueId: row.league_id,
    date: row.match_date,
    homeId: row.home_team_id || teams.find(team => team.name === row.home_team)?.id || '',
    awayId: row.away_team_id || teams.find(team => team.name === row.away_team)?.id || '',
    homeScore: Number(row.home_score) || 0,
    awayScore: Number(row.away_score) || 0,
    venueId: row.venue_id || '',
    table: Number(row.table_number) || 0,
    status: toUiStatus(row.status),
    queue: Number(row.queue) || 0,
    raceTo: positiveOrNull(row.race_to),
    gamesCount: positiveOrNull(row.games_count),
    type: 'team',
    note: 'League fixture'
  };
}

// Maps a Supabase `challenges` row to the UI 1v1-fixture shape.
export function mapChallengeRow(row) {
  return {
    id: row.id,
    leagueId: row.league_id,
    date: row.match_date,
    playerAId: row.player_a_id || '',
    playerBId: row.player_b_id || '',
    scoreA: Number(row.score_a) || 0,
    scoreB: Number(row.score_b) || 0,
    raceTo: positiveOrNull(row.race_to),
    status: toUiStatus(row.status),
    venueId: row.venue_id || '',
    table: Number(row.table_number) || 0,
    queue: Number(row.queue) || 0
  };
}

// Form text → { value } or { error }. Blank → null (or `blankValue`).
const parseWhole = (raw, label, { min, blankValue = null }) => {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (text === '') return { value: blankValue };
  const n = Number(text);
  if (!Number.isInteger(n) || n < min) {
    return { error: `${label} must be a whole number of at least ${min}${blankValue === null ? ', or blank' : ''}.` };
  }
  return { value: n };
};

// Compares two timestamps to the minute (the form has no seconds).
const sameMinute = (a, b) => {
  if (!a || !b) return !a && !b;
  const ta = new Date(a).getTime(), tb = new Date(b).getTime();
  if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
  return Math.floor(ta / 60000) === Math.floor(tb / 60000);
};

// Database columns of a UI fixture, encoded exactly like a form submission,
// so an unchanged form produces no change.
function currentColumns(isChallenge, f) {
  const common = {
    match_date: f.date || null,
    venue_id: f.venueId || null,
    table_number: f.table ? String(f.table) : null,
    queue: f.queue || null,
    status: f.status,
    race_to: f.raceTo ?? null
  };
  return isChallenge
    ? { ...common, player_a_id: f.playerAId || null, player_b_id: f.playerBId || null,
        score_a: f.scoreA || 0, score_b: f.scoreB || 0 }
    : { ...common, home_team_id: f.homeId || null, away_team_id: f.awayId || null,
        games_count: f.gamesCount ?? null, home_score: f.homeScore || 0, away_score: f.awayScore || 0 };
}

// Builds the Supabase write for the fixture form.
//   isChallenge: 1v1 (`challenges`) or team fixture (`matches`)
//   form:        the modal's values (strings)
//   current:     the UI fixture being edited, or null for a new fixture
//   leagueId, teams, players, venues: the active league's UI data
// Returns one of:
//   { error }                        a message for the user; nothing is sent
//   { table, values }                insert row (new) or changed columns only (edit)
//   { table, values: {}, unchanged: true }   an edit that changes nothing
export function buildFixtureWrite({ isChallenge, form, current = null, leagueId, teams = [], players = [], venues = [] }) {
  const table = isChallenge ? 'challenges' : 'matches';
  const isEdit = !!current;

  const date = new Date(form.date || '');
  if (!form.date || Number.isNaN(date.getTime())) return { error: 'please enter a valid date and time.' };

  // Venue is optional. An edit may keep the fixture's existing venue even if it
  // is no longer in the list (F2); any other unknown venue is refused.
  const venueId = form.venueId || null;
  if (venueId && !venues.some(v => v.id === venueId) && !(isEdit && venueId === (current.venueId || null))) {
    return { error: 'please choose a venue in this league.' };
  }
  if (venueId && !isServerId(venueId)) return { error: UNSAVED_VENUE_ERROR };

  const tableNo = parseWhole(form.table, 'Table number', { min: 1 });
  if (tableNo.error) return { error: tableNo.error };
  const queue = parseWhole(form.queue, 'Queue position', { min: 1 });
  if (queue.error) return { error: queue.error };
  const raceTo = parseWhole(form.raceTo, 'Race to', { min: 1 });
  if (raceTo.error) return { error: raceTo.error };

  // Unchanged 'Finished' is allowed (an approved fixture's other details can be
  // edited); setting it is not.
  const status = form.status || 'Upcoming';
  if (!FIXTURE_STATUSES.includes(status) && !(isEdit && status === current.status)) {
    return { error: 'a fixture is marked Finished only when its result is approved.' };
  }

  const scoreLabels = isChallenge ? ['Player A score', 'Player B score'] : ['Home score', 'Away score'];
  const scoreA = parseWhole(isChallenge ? form.scoreA : form.homeScore, scoreLabels[0], { min: 0, blankValue: 0 });
  if (scoreA.error) return { error: scoreA.error };
  const scoreB = parseWhole(isChallenge ? form.scoreB : form.awayScore, scoreLabels[1], { min: 0, blankValue: 0 });
  if (scoreB.error) return { error: scoreB.error };

  const common = {
    match_date: date.toISOString(),
    venue_id: venueId,
    table_number: tableNo.value === null ? null : String(tableNo.value),
    queue: queue.value,
    status,
    race_to: raceTo.value
  };

  let next;
  let teamNames = {};
  // A side is valid if it is in the list, or (edits only, F2) if it is the
  // fixture's existing value left untouched, even blank or no longer listed.
  const side = (value, list, currentValue) => {
    const id = value || null;
    if (id && list.some(x => x.id === id)) return { ok: true, id };
    if (isEdit && id === (currentValue || null)) return { ok: true, id };
    return { ok: false };
  };
  if (isChallenge) {
    const a = side(form.playerAId, players, current?.playerAId);
    const b = side(form.playerBId, players, current?.playerBId);
    if (!a.ok || !b.ok) return { error: 'please choose two players in this league.' };
    if (a.id && a.id === b.id) return { error: 'please choose two different players.' };
    next = { ...common, player_a_id: a.id, player_b_id: b.id, score_a: scoreA.value, score_b: scoreB.value };
  } else {
    const home = side(form.homeId, teams, current?.homeId);
    const away = side(form.awayId, teams, current?.awayId);
    if (!home.ok || !away.ok) return { error: 'please choose two teams in this league.' };
    if (home.id && home.id === away.id) return { error: 'please choose two different teams.' };
    const games = parseWhole(form.gamesCount, 'Games count', { min: 1 });
    if (games.error) return { error: games.error };
    next = { ...common, home_team_id: home.id, away_team_id: away.id, games_count: games.value,
             home_score: scoreA.value, away_score: scoreB.value };
    // The legacy text columns home_team / away_team are NOT NULL. A new fixture
    // always has both teams (blank is only accepted unchanged on an edit), and
    // an edit sends a name only for a team it changes, which is always listed.
    const nameOf = id => teams.find(t => t.id === id)?.name;
    teamNames = { home_team: nameOf(home.id), away_team: nameOf(away.id) };
  }

  if (!isEdit) {
    return { table, values: { league_id: leagueId, ...next, ...teamNames } };
  }

  // Edit: send only what changed, so locked columns that were not touched never
  // trip the result-workflow guard.
  const before = currentColumns(isChallenge, current);
  const values = {};
  for (const [key, value] of Object.entries(next)) {
    const same = key === 'match_date' ? sameMinute(value, before[key]) : value === before[key];
    if (!same) values[key] = value;
  }
  if (!isChallenge) {
    if ('home_team_id' in values) values.home_team = teamNames.home_team;
    if ('away_team_id' in values) values.away_team = teamNames.away_team;
  }
  return Object.keys(values).length ? { table, values } : { table, values, unchanged: true };
}

// Venue options for the fixture form: only venues saved to the server, so a
// browser-only venue (local id) cannot be chosen.
export const fixtureVenueOptions = venues =>
  (venues || []).filter(v => isServerId(v.id)).map(v => ({ value: v.id, label: v.name }));

// Options for the venue / team / player <select>s of the fixture form.
// New fixture: just the list (the form preselects the first entries, as before).
// Edit (F2): a blank "Not set" option first, plus the fixture's current value
// if it is no longer in the list, so a blank or missing selection stays exactly
// as it is and is never replaced by the first available entry.
//   list: [{ value, label }]   currentValue: the fixture's id, or '' / null
export function fixtureSelectOptions(list, currentValue, { isEdit, unknownLabel = 'Unknown (no longer available)' }) {
  if (!isEdit) return list;
  const current = currentValue || '';
  const missing = current && !list.some(o => o.value === current) ? [{ value: current, label: unknownLabel }] : [];
  return [{ value: '', label: '— Not set —' }, ...missing, ...list];
}
