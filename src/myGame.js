// My Game and Organiser Hub data (migration 0015). Everything here is scoped
// to the signed-in account BY THE DATABASE: my_player_profiles and my_fixtures
// return only the caller's own linked profiles and fixtures, and
// organiser_hub_summary only leagues the caller owns or organises. This module
// never reads league-wide lists and never chooses whose data to load.
import { toUiStatus } from './fixtures.js';

export const UNAVAILABLE_CODES = new Set(['PGRST202', '42883']);
export const MY_GAME_UNAVAILABLE = 'My Game is not available on this server yet.';
export const HUB_UNAVAILABLE = 'The Organiser Hub is not available on this server yet.';

const failure = (error, unavailable, fallback) => (UNAVAILABLE_CODES.has(String(error?.code || ''))
  ? { status: 'unavailable', error: unavailable }
  : { status: 'error', error: error?.message || fallback });

// { status: 'ready', profiles, fixtures } | { status: 'unavailable' | 'error', error }
export async function loadMyGame(client) {
  const [p, f] = await Promise.all([client.rpc('my_player_profiles'), client.rpc('my_fixtures', { p_limit: 200 })]);
  if (p.error) return failure(p.error, MY_GAME_UNAVAILABLE, 'Your profile could not be loaded.');
  if (f.error) return failure(f.error, MY_GAME_UNAVAILABLE, 'Your fixtures could not be loaded.');
  return {
    status: 'ready',
    profiles: (Array.isArray(p.data) ? p.data : []).map(mapProfile),
    fixtures: (Array.isArray(f.data) ? f.data : []).map(mapMyFixture)
  };
}

// { status: 'ready', leagues } | { status: 'unavailable' | 'error', error }
export async function loadHubSummary(client) {
  const { data, error } = await client.rpc('organiser_hub_summary');
  if (error) return failure(error, HUB_UNAVAILABLE, 'Your leagues could not be loaded.');
  return { status: 'ready', leagues: (Array.isArray(data) ? data : []).map(mapHubLeague) };
}

// Creates the caller's own player profile in a league they own or organise.
// { ok: true, playerId } | { ok: false, possibleDuplicate, error }
export async function addMeAsPlayer(client, { leagueId, name, allowSimilar = false }) {
  const { data, error } = await client.rpc('add_me_as_player', { p_league_id: leagueId, p_name: name, p_allow_similar: allowSimilar });
  if (error) {
    return {
      ok: false,
      possibleDuplicate: error.hint === 'possible_duplicate',
      error: UNAVAILABLE_CODES.has(String(error.code || '')) ? HUB_UNAVAILABLE : (error.message || 'You could not be added as a player.')
    };
  }
  return { ok: true, playerId: data };
}

export const playerNameError = name => {
  const n = String(name ?? '').trim();
  return n.length === 0 || n.length > 80 ? 'Enter your player name (1 to 80 characters).' : '';
};

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function mapProfile(row) {
  return {
    playerId: row.player_id, leagueId: row.league_id, leagueName: row.league_name || 'League', season: row.season || '',
    memberRole: row.member_role || 'player', name: row.name || '', teamId: row.team_id || null, teamName: row.team_name || '',
    rank: num(row.rank), played: num(row.played), wins: num(row.wins), losses: num(row.losses),
    framesWon: num(row.frames_won), framesLost: num(row.frames_lost),
    form: Array.isArray(row.form) ? row.form.filter(x => x === 'W' || x === 'L') : [],
    avatar: row.avatar || '', archived: row.archived === true
  };
}

export function mapMyFixture(row) {
  const my = row.my_score == null ? null : num(row.my_score);
  const opp = row.opponent_score == null ? null : num(row.opponent_score);
  const status = toUiStatus(row.status);
  let outcome = null;
  if (status === 'Finished' && my != null && opp != null) outcome = my > opp ? 'W' : my < opp ? 'L' : 'D';
  return {
    type: row.type === 'team' ? 'team' : 'challenge', id: row.id, leagueId: row.league_id, leagueName: row.league_name || '',
    date: row.date || null, status, myPlayerId: row.my_player_id, side: row.side,
    myScore: my, opponentScore: opp, opponentName: row.opponent_name || 'TBC',
    raceTo: row.race_to == null ? null : num(row.race_to), venueName: row.venue_name || '', table: row.table || '', outcome
  };
}

export function mapHubLeague(row) {
  return {
    leagueId: row.league_id, name: row.name || 'League', season: row.season || '', role: row.role,
    playersActive: num(row.players_active), playersArchived: num(row.players_archived), teams: num(row.teams),
    members: num(row.members), fixturesUpcoming: num(row.fixtures_upcoming), fixturesFinished: num(row.fixtures_finished),
    resultsPendingConfirmation: num(row.results_pending_confirmation), resultsConfirmed: num(row.results_confirmed),
    resultsDisputed: num(row.results_disputed), iPlayHere: row.i_play_here === true
  };
}

const time = f => (f.date ? Date.parse(f.date) : NaN);

// Fixtures of the selected profiles (all when leagueId is null).
export const fixturesFor = (fixtures, leagueId = null) => (leagueId ? fixtures.filter(f => f.leagueId === leagueId) : fixtures);

// Upcoming (soonest first, undated last) and results (newest first).
export function splitFixtures(fixtures) {
  const upcoming = fixtures.filter(f => f.status !== 'Finished')
    .sort((a, b) => (Number.isNaN(time(a)) ? 1 : 0) - (Number.isNaN(time(b)) ? 1 : 0) || time(a) - time(b));
  const results = fixtures.filter(f => f.status === 'Finished')
    .sort((a, b) => (Number.isNaN(time(b)) ? -1 : time(b)) - (Number.isNaN(time(a)) ? -1 : time(a)));
  return { upcoming, results };
}

// Basic personal statistics (free): the official totals of the selected profiles.
export function personalTotals(profiles) {
  const t = profiles.reduce((s, p) => ({
    played: s.played + p.played, wins: s.wins + p.wins, losses: s.losses + p.losses,
    framesWon: s.framesWon + p.framesWon, framesLost: s.framesLost + p.framesLost
  }), { played: 0, wins: 0, losses: 0, framesWon: 0, framesLost: 0 });
  return { ...t, winRate: t.played ? Math.round((t.wins / t.played) * 100) : 0, frameDiff: t.framesWon - t.framesLost };
}

// Recent form (free): the last n finished results, newest first.
export const recentForm = (fixtures, n = 5) => splitFixtures(fixtures).results.filter(f => f.outcome).slice(0, n).map(f => f.outcome);

// Advanced trends (Player Premium): monthly results, streaks and recent change.
export function trends(fixtures) {
  const done = splitFixtures(fixtures).results.filter(f => f.outcome && !Number.isNaN(time(f)));
  const byMonth = new Map();
  for (const f of done) {
    const d = new Date(time(f));
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const m = byMonth.get(key) || { month: key, played: 0, wins: 0, framesFor: 0, framesAgainst: 0 };
    m.played += 1;
    if (f.outcome === 'W') m.wins += 1;
    m.framesFor += f.myScore ?? 0;
    m.framesAgainst += f.opponentScore ?? 0;
    byMonth.set(key, m);
  }
  const months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month))
    .map(m => ({ ...m, winRate: Math.round((m.wins / m.played) * 100) }));
  const chronological = [...done].reverse();
  let longestWinStreak = 0;
  let run = 0;
  for (const f of chronological) {
    run = f.outcome === 'W' ? run + 1 : 0;
    longestWinStreak = Math.max(longestWinStreak, run);
  }
  let current = { kind: null, length: 0 };
  for (const f of done) {
    if (current.kind === null) current = { kind: f.outcome, length: 1 };
    else if (f.outcome === current.kind) current.length += 1;
    else break;
  }
  const rate = list => (list.length ? Math.round((list.filter(f => f.outcome === 'W').length / list.length) * 100) : null);
  const last10 = rate(done.slice(0, 10));
  const previous10 = rate(done.slice(10, 20));
  return {
    months, longestWinStreak, currentStreak: current,
    last10WinRate: last10, previous10WinRate: previous10,
    change: last10 != null && previous10 != null ? last10 - previous10 : null
  };
}

// Which sidebar groups an account sees. Roles come from data the database
// returned: a linked player profile (My Game) and an owner/organiser league
// role (Organiser Hub). The database still enforces every action.
export function sidebarGroups({ hasPlayerProfile, organisesLeague, activeLeagueRole, hasLeagues }) {
  const groups = [];
  if (hasPlayerProfile) groups.push({ id: 'my-game', label: 'MY GAME', items: ['my-game'] });
  if (hasLeagues) groups.push({ id: 'league', label: 'LEAGUE', items: ['home', 'matches', 'table', 'players', 'night'] });
  if (organisesLeague) {
    const items = ['hub'];
    if (activeLeagueRole === 'owner' || activeLeagueRole === 'organiser') items.push('generator', 'imports', 'admin');
    groups.push({ id: 'organiser', label: 'ORGANISER HUB', items });
  }
  groups.push({ id: 'account', label: 'ACCOUNT', items: ['membership'] });
  return groups;
}

export const organisesAnyLeague = leagues => (leagues || []).some(l => l.role === 'owner' || l.role === 'organiser');
