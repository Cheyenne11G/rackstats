// Players: explicit columns, row mapping, archive filters and the players
// loader (implementation step 6). Pure; no React and no Supabase import, so
// every part can be unit-tested with a mocked client.
//
//  * Columns are always listed explicitly (migration 0010 refuses whole-row
//    reads). Migration 0011 adds SELECT (archived_at) only; the archive
//    reason and the archiving account stay private and are never requested.
//  * Archived players are kept in the league data: history, profiles, Match
//    details and team frame totals still include them. Only lists of active
//    players and the pickers for new fixtures / result rows leave them out.

// The 18 columns readable since 0010 (Live and Staging).
export const PLAYER_BASE_COLUMNS = 'id,league_id,name,team_id,rank,played,wins,losses,frames_won,frames_lost,golden_breaks,run_out_bnf,dry_breaks,successful_breaks,pots_made,shots_taken,avatar,form';
// Plus archived_at (Staging after 0002 + 0011).
export const PLAYER_ARCHIVE_COLUMNS = `${PLAYER_BASE_COLUMNS},archived_at`;

export const ARCHIVE_COLUMN_MISSING_ON_STAGING =
  'Players could not be loaded: players.archived_at is missing on Staging (database setup error).';

// Maps a Supabase `players` row to the UI player shape. Used by the league
// load, Add player and Edit player, so all produce identical objects.
export function mapPlayerRow(row) {
  return {
    id: row.id,
    leagueId: row.league_id || '',
    name: row.name || '',
    teamId: row.team_id || '',
    rank: Number(row.rank) || 0,
    played: Number(row.played) || 0,
    wins: Number(row.wins) || 0,
    losses: Number(row.losses) || 0,
    framesWon: Number(row.frames_won) || 0,
    framesLost: Number(row.frames_lost) || 0,
    goldenBreaks: Number(row.golden_breaks) || 0,
    runOutBnF: Number(row.run_out_bnf) || 0,
    dryBreaks: Number(row.dry_breaks) || 0,
    successfulBreaks: Number(row.successful_breaks) || 0,
    potsMade: Number(row.pots_made) || 0,
    shotsTaken: Number(row.shots_taken) || 0,
    avatar: row.avatar || '',
    form: Array.isArray(row.form) ? row.form : [],
    archivedAt: row.archived_at || null
  };
}

export const isArchived = p => !!p?.archivedAt;

// Team choice in Add / Edit player. '' means "No team" (team_id null: a 1v1
// player); anything else must be a saved team of this league.
export const NO_TEAM_OPTION = Object.freeze({ value: '', label: 'No team' });
const TEAM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function resolvePlayerTeam(teamId, leagueTeams = []) {
  if (teamId === undefined || teamId === null || teamId === '') return { ok: true, teamId: null };
  const team = leagueTeams.find(t => t.id === teamId);
  return team && TEAM_UUID.test(String(team.id)) ? { ok: true, teamId: team.id } : { ok: false };
}

// Players of one league, with or without a team. Loaded players carry their
// leagueId; the built-in sample data has none, so a sample player belongs to
// a league through its team.
export const leaguePlayers = (players, leagueId, leagueTeams = []) =>
  (players || []).filter(p => (p.leagueId ? p.leagueId === leagueId : leagueTeams.some(t => t.id === p.teamId)));
export const activePlayers = (players = []) => players.filter(p => !isArchived(p));
// What a player list shows: active players, or everyone with "Show archived".
export const visiblePlayers = (players = [], { showArchived = false } = {}) =>
  (showArchived ? players : activePlayers(players));
export const archivedPlayerIds = (players = []) => players.filter(isArchived).map(p => p.id);

// Picker options for a fixture's player: active players only, plus the
// fixture's current player when that player is archived (labelled, so saving
// the fixture never silently replaces them).
export function playerOptions(players = [], currentId = '') {
  const opts = activePlayers(players).map(p => ({ value: p.id, label: p.name }));
  const current = currentId ? players.find(p => p.id === currentId) : null;
  if (current && isArchived(current)) opts.unshift({ value: current.id, label: `${current.name} (archived)` });
  return opts;
}

// Loads a league's players with the right columns for this environment.
// Archive support is detected once per session:
//   * archived_at loads             → supported (archive UI shown).
//   * 42703 (column missing), Live  → fall back to the base columns, once, and
//                                     remember "unsupported" for the session.
//   * 42703 on Staging              → a setup error; never a fallback.
//   * any other error (incl. 42501) → returned unchanged; never a fallback.
// load() resolves like supabase-js ({ data, error }) and never throws.
export function createPlayerLoader({ appEnv }) {
  let support = null; // null = unknown, true = archived_at readable, false = Live without it
  const query = (client, leagueId, columns) => client.from('players').select(columns).eq('league_id', leagueId);
  return {
    // Columns for rows returned by Add / Edit player.
    columns: () => (support === true ? PLAYER_ARCHIVE_COLUMNS : PLAYER_BASE_COLUMNS),
    archiveSupported: () => support === true,
    async load(client, leagueId) {
      try {
        if (support === false) return await query(client, leagueId, PLAYER_BASE_COLUMNS);
        const r = await query(client, leagueId, PLAYER_ARCHIVE_COLUMNS);
        if (!r.error) { support = true; return r; }
        if (String(r.error.code) !== '42703') return r;
        if (appEnv !== 'live') return { data: null, error: { code: '42703', message: ARCHIVE_COLUMN_MISSING_ON_STAGING } };
        support = false;
        return await query(client, leagueId, PLAYER_BASE_COLUMNS);
      } catch (err) {
        return { data: null, error: { code: '', message: err?.message || 'Could not load players.' } };
      }
    }
  };
}
