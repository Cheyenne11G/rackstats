// Player result submission (implementation step 3): builds and sends one call
// to public.submit_match_result (migration 0003). Pure helpers plus one RPC
// wrapper; no React.
//
//  * The database decides who may submit (option b): the caller must have a
//    linked, non-archived player in the league who is player A/B (1v1) or on
//    the home/away team (team fixture). The frontend never reads private
//    player columns to guess this; it shows the action and reports the
//    database's answer.
//  * The checks here mirror the database's validation only to give quicker,
//    clearer messages. They are not a security control.
//  * Stats are not submitted in this step (p_my_stats is always null).
//  * Submission never changes the fixture: its status and score are set only
//    when an organiser approves the result.

// The function's parameters, exactly as declared in 0003:
//   submit_match_result(p_challenge_id uuid, p_match_id uuid, p_home_score int,
//                       p_away_score int, p_games jsonb, p_my_stats jsonb) → uuid
export const SUBMIT_RPC = 'submit_match_result';

const HOUR = 3600e3;

// Whole number ≥ 0; blank or invalid → null.
const wholeOrNull = raw => {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (text === '') return null;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

// The race-to rule of _check_race: both scores entered, not negative, no
// draw, and the winner reaches exactly race-to. Returns a message or null.
export function raceError(home, away, raceTo, label) {
  if (!raceTo) return 'An organiser must set the race-to value before a result can be submitted.';
  if (home === null || away === null) return `${label}: enter both scores as whole numbers.`;
  if (home === away) return `${label}: a game cannot end in a draw.`;
  if (Math.max(home, away) !== raceTo) return `${label}: the winner must reach the race-to value of ${raceTo} (got ${home}–${away}).`;
  return null;
}

// Whether Match details shows the "Submit result" action, and whether it is
// enabled. Shown to any league member when results are loaded, the fixture is
// not Finished and no open or approved version is visible. Disabled (with the
// reason) when race-to is not set, a side is missing, or it is more than one
// hour before the start (browser clock; the database has the final say).
//   fixture: the UI fixture; type: 'challenge' | 'team'
//   resultsStatus: Step 2 results state status; current: { open, approved }
// archivedPlayerIds (optional, step 6): archived players of the league. A 1v1
// with an archived player cannot receive a new result (the database refuses
// it with the same message).
export function submissionAvailability({ fixture, type, resultsStatus, current, archivedPlayerIds = [], now = Date.now() }) {
  const hidden = { show: false, disabled: true, reason: null };
  if (!fixture || resultsStatus !== 'ready') return hidden;
  if (fixture.status === 'Finished' || current?.open || current?.approved) return hidden;
  const isChallenge = type === 'challenge';
  const sides = isChallenge ? [fixture.playerAId, fixture.playerBId] : [fixture.homeId, fixture.awayId];
  if (!sides[0] || !sides[1] || sides[0] === sides[1]) {
    return { show: true, disabled: true, reason: `This fixture needs two different ${isChallenge ? 'players' : 'teams'} before a result can be submitted.` };
  }
  if (isChallenge && sides.some(id => archivedPlayerIds.includes(id))) {
    return { show: true, disabled: true, reason: 'A player in this challenge is archived.' };
  }
  if (!fixture.raceTo) {
    return { show: true, disabled: true, reason: 'An organiser must set the race-to value before a result can be submitted.' };
  }
  const start = fixture.date ? new Date(fixture.date).getTime() : NaN;
  if (Number.isFinite(start) && start > now + HOUR) {
    return { show: true, disabled: true, reason: 'Results can be submitted from one hour before the scheduled start.' };
  }
  return { show: true, disabled: false, reason: null };
}

// Team rosters for the game rows (current team membership, as the database checks).
export const teamRoster = (players, teamId) => players.filter(p => teamId && p.teamId === teamId);

// Games won by each side; the team score is always derived from these.
export function teamScore(games) {
  let home = 0, away = 0;
  for (const g of games) {
    const hf = wholeOrNull(g.homeFrames), af = wholeOrNull(g.awayFrames);
    if (hf === null || af === null || hf === af) continue;
    if (hf > af) home++; else away++;
  }
  return { home, away };
}

// Builds the RPC arguments from the submission form.
//   type: 'challenge' | 'team'; fixture: the UI fixture
//   form (1v1):  { scoreA, scoreB }
//   form (team): { games: [{ homePlayerId, awayPlayerId, homeFrames, awayFrames }] }
//   players: the league's UI players (for team rosters)
// Returns { error } or { args }.
export function buildResultSubmission({ type, fixture, form, players = [] }) {
  if (!fixture?.id) return { error: 'This fixture could not be found.' };
  const raceTo = fixture.raceTo || null;
  if (!raceTo) return { error: 'An organiser must set the race-to value before a result can be submitted.' };

  if (type === 'challenge') {
    if (!fixture.playerAId || !fixture.playerBId || fixture.playerAId === fixture.playerBId) {
      return { error: 'This fixture needs two different players before a result can be submitted.' };
    }
    const a = wholeOrNull(form?.scoreA), b = wholeOrNull(form?.scoreB);
    const err = raceError(a, b, raceTo, 'Result');
    if (err) return { error: err };
    return { args: { p_challenge_id: fixture.id, p_match_id: null, p_home_score: a, p_away_score: b, p_games: null, p_my_stats: null } };
  }

  if (!fixture.homeId || !fixture.awayId || fixture.homeId === fixture.awayId) {
    return { error: 'This fixture needs two different teams before a result can be submitted.' };
  }
  const games = Array.isArray(form?.games) ? form.games : [];
  if (games.length === 0) return { error: 'Add at least one game.' };
  if (fixture.gamesCount && games.length !== fixture.gamesCount) {
    return { error: `This fixture has ${fixture.gamesCount} games; ${games.length} were entered.` };
  }
  const home = new Set(teamRoster(players, fixture.homeId).map(p => p.id));
  const away = new Set(teamRoster(players, fixture.awayId).map(p => p.id));
  const homeUsed = new Set(), awayUsed = new Set();
  const out = [];
  for (let i = 0; i < games.length; i++) {
    const g = games[i], no = i + 1, label = `Game ${no}`;
    if (!g?.homePlayerId || !g?.awayPlayerId) return { error: `${label}: choose a home and an away player.` };
    if (g.homePlayerId === g.awayPlayerId) return { error: `${label}: a player cannot play against themselves.` };
    if (!home.has(g.homePlayerId)) return { error: `${label}: the home player must be on the home team.` };
    if (!away.has(g.awayPlayerId)) return { error: `${label}: the away player must be on the away team.` };
    const hf = wholeOrNull(g.homeFrames), af = wholeOrNull(g.awayFrames);
    const err = raceError(hf, af, raceTo, label);
    if (err) return { error: err };
    homeUsed.add(g.homePlayerId);
    awayUsed.add(g.awayPlayerId);
    out.push({ game_no: no, home_player_id: g.homePlayerId, away_player_id: g.awayPlayerId, home_frames: hf, away_frames: af });
  }
  if ([...homeUsed].some(id => awayUsed.has(id))) return { error: 'A player cannot appear on both sides of a team fixture.' };
  const score = teamScore(games);
  return { args: { p_challenge_id: null, p_match_id: fixture.id, p_home_score: score.home, p_away_score: score.away, p_games: out, p_my_stats: null } };
}

// Error → what the user sees, shared by every result workflow call (submit,
// respond, withdraw). The functions' own messages (raise exception, SQLSTATE
// P0001) are written for users and shown as they are. A missing function
// means this database has no results workflow (Live). Anything else
// (permission, network, session, unexpected) gets a generic message; the
// details go to the console only.
export const GENERIC_SUBMIT_ERROR = 'Something went wrong. Please try again.';
export const UNAVAILABLE_SUBMIT_ERROR = 'Result submission is not available on this server yet.';

export function classifyResultRpcError(error, unavailableMessage = UNAVAILABLE_SUBMIT_ERROR) {
  const code = String(error?.code || '');
  if (code === 'P0001' && error?.message) return { status: 'error', message: String(error.message) };
  if (code === 'PGRST202' || code === '42883') return { status: 'unavailable', message: unavailableMessage };
  return { status: 'error', message: GENERIC_SUBMIT_ERROR };
}

export const classifySubmissionError = error => classifyResultRpcError(error, UNAVAILABLE_SUBMIT_ERROR);

// Calls one result workflow function. Resolves (never rejects) to
//   { status: 'ok', id } | { status: 'error' | 'unavailable', message }.
export async function callResultRpc(client, name, args, { log = console.error, unavailableMessage = UNAVAILABLE_SUBMIT_ERROR } = {}) {
  try {
    const { data, error } = await client.rpc(name, args);
    if (error) {
      const out = classifyResultRpcError(error, unavailableMessage);
      if (out.message !== error.message) log(`${name} failed:`, error);
      return out;
    }
    if (!data) {
      log(`${name} returned no id`);
      return { status: 'error', message: GENERIC_SUBMIT_ERROR };
    }
    return { status: 'ok', id: data };
  } catch (err) {
    log(`${name} failed:`, err);
    return { status: 'error', message: GENERIC_SUBMIT_ERROR };
  }
}

// Calls submit_match_result.
export const submitMatchResult = (client, args, { log = console.error } = {}) =>
  callResultRpc(client, SUBMIT_RPC, args, { log, unavailableMessage: UNAVAILABLE_SUBMIT_ERROR });
