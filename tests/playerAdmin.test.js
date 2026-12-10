// Unit tests for src/playerAdmin.js (step 6): the seven opening-stat rules
// (matching organiser_set_opening_stats exactly), the RPC wrappers for
// opening stats, archive and restore, and the opening-stats read. Plus source
// guards on src/RackStats.jsx. Mocked client; no database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createSupabaseMock, ERRORS } from './helpers/supabaseMock.js';
import {
  OPENING_STATS_RPC, ARCHIVE_RPC, RESTORE_RPC, OPENING_STAT_KEYS, OPENING_STATS_COLUMNS, MAX_STAT,
  UNAVAILABLE_OPENING_STATS_ERROR, UNAVAILABLE_ARCHIVE_ERROR, OPENING_STATS_MISSING_ERROR, OPENING_STATS_LOAD_ERROR,
  INVALID_PLAYER_ERROR, NO_CHANGES, statValueError, openingStatsLimitError, openingStatsReasonError, archiveReasonError,
  restoreReasonError, buildOpeningStatsArgs, fetchOpeningStats, setOpeningStats, archivePlayer, restorePlayer
} from '../src/playerAdmin.js';
import { GENERIC_SUBMIT_ERROR } from '../src/resultSubmission.js';

const PID = 'bbbbbbbb-0000-4000-8000-000000000001';
const quiet = { log: () => {} };
const REASON = 'Imported from last season records';
const ZERO = Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, 0]));
// A valid opening row: every rule holds with some room.
const OPENING = { played: 10, wins: 6, losses: 4, frames_won: 40, frames_lost: 30, golden_breaks: 2, run_out_bnf: 3,
  dry_breaks: 5, successful_breaks: 20, pots_made: 100, shots_taken: 150 };
const form = (over = {}) => Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, String(k in over ? over[k] : OPENING[k])]));
const build = (over, reason = REASON, opening = OPENING) => buildOpeningStatsArgs({ playerId: PID, opening, form: form(over), reason });
const neverCalled = () => createSupabaseMock(() => { throw new Error('no read expected'); },
  { rpc: () => { throw new Error('no rpc expected'); } });

describe('opening stats: the seven server rules (exact order and messages)', () => {
  test('rule 1: whole number 0–100000 for each SENT key (server _json_int messages)', () => {
    assert.equal(statValueError('wins', '5'), null);
    assert.equal(statValueError('wins', '0'), null);
    assert.equal(statValueError('wins', String(MAX_STAT)), null);
    assert.equal(statValueError('wins', ''), 'wins must be a whole number.');
    assert.equal(statValueError('wins', 'abc'), 'wins must be a whole number.');
    assert.equal(statValueError('wins', '-1'), 'wins must be a whole number of 0 or more.');
    assert.equal(statValueError('wins', '1.5'), 'wins must be a whole number of 0 or more.');
    assert.equal(statValueError('wins', String(MAX_STAT + 1)), 'wins must be a whole number of 0 or more.');
    assert.deepEqual(build({ wins: '-1' }), { error: 'wins must be a whole number of 0 or more.' });
    assert.deepEqual(build({ played: '' }), { error: 'played must be a whole number.' });
  });

  test('rule 1 checks changed keys only: an unchanged stored value never blocks an unrelated edit', () => {
    const odd = { ...OPENING, shots_taken: MAX_STAT + 5, pots_made: 100 };
    const r = buildOpeningStatsArgs({ playerId: PID, opening: odd, form: { ...form(), shots_taken: String(MAX_STAT + 5), wins: '5', losses: '5' }, reason: REASON });
    assert.deepEqual(r.args.p_stats, { wins: 5, losses: 5 });
  });

  test('rule 1 reports the first invalid key in the server (jsonb) key order', () => {
    // jsonb orders keys by length, then bytes: "wins" (4) before "played" (6) before "frames_won" (10).
    assert.deepEqual(build({ frames_won: '-1', played: '-1', wins: '-1' }), { error: 'wins must be a whole number of 0 or more.' });
    assert.deepEqual(build({ frames_won: '-1', played: 'x' }), { error: 'played must be a whole number.' });
  });

  test('rules 2–7: at the limit is accepted, one over is refused with the server message', () => {
    const cases = [
      // [changes at the limit, changes one over, message]
      [{ wins: 5, losses: 5, played: 10 }, { wins: 6 }, 'Wins plus losses cannot exceed matches played.'],
      [{ golden_breaks: 17, run_out_bnf: 0, successful_breaks: 40, frames_won: 17 }, { golden_breaks: 18 },
        'Golden breaks (18) cannot exceed frames won (17).'],
      [{ run_out_bnf: 17, golden_breaks: 0, successful_breaks: 40, frames_won: 17 }, { run_out_bnf: 18 },
        'Break-and-runs (18) cannot exceed frames won (17).'],
      [{ golden_breaks: 10, run_out_bnf: 10, successful_breaks: 20, frames_won: 25 }, { run_out_bnf: 11 },
        'Golden breaks plus break-and-runs (21) cannot exceed frames won (25) or successful breaks (20).'],
      // Rule 5 via the frames-won side (each part alone is within frames won).
      [{ golden_breaks: 10, run_out_bnf: 10, successful_breaks: 30, frames_won: 20 }, { run_out_bnf: 11 },
        'Golden breaks plus break-and-runs (21) cannot exceed frames won (20) or successful breaks (30).'],
      [{ run_out_bnf: 17, golden_breaks: 0, successful_breaks: 40, frames_won: 17 }, { run_out_bnf: 18, frames_won: 17, successful_breaks: 40, golden_breaks: 0 },
        'Break-and-runs (18) cannot exceed frames won (17).'],
      [{ successful_breaks: 60, dry_breaks: 10, frames_won: 40, frames_lost: 30 }, { dry_breaks: 11 },
        'Successful plus dry breaks (71) cannot exceed frames played (70).'],
      [{ pots_made: 150, shots_taken: 150 }, { pots_made: 151 }, 'Pots made (151) cannot exceed shots taken (150).']
    ];
    for (const [atLimit, over, message] of cases) {
      assert.ok(build(atLimit).args, JSON.stringify(atLimit));
      assert.deepEqual(build({ ...atLimit, ...over }), { error: message }, message);
    }
    // Rule 5 via the successful-breaks side: g + r within frames won but over successful breaks.
    assert.deepEqual(build({ golden_breaks: 3, run_out_bnf: 3, successful_breaks: 5 }),
      { error: 'Golden breaks plus break-and-runs (6) cannot exceed frames won (40) or successful breaks (5).' });
  });

  test('rules 2–7 run in the server order (first failing rule wins)', () => {
    const all = { wins: 99, golden_breaks: 99, run_out_bnf: 99, dry_breaks: 999, pots_made: 999 };
    assert.equal(build(all).error, 'Wins plus losses cannot exceed matches played.');
    assert.equal(build({ ...all, wins: 6 }).error, 'Golden breaks (99) cannot exceed frames won (40).');
    assert.equal(build({ ...all, wins: 6, golden_breaks: 0 }).error, 'Break-and-runs (99) cannot exceed frames won (40).');
    assert.equal(build({ ...all, wins: 6, golden_breaks: 10, run_out_bnf: 15 }).error,
      'Golden breaks plus break-and-runs (25) cannot exceed frames won (40) or successful breaks (20).');
    assert.equal(build({ ...all, wins: 6, golden_breaks: 2, run_out_bnf: 3 }).error,
      'Successful plus dry breaks (1019) cannot exceed frames played (70).');
    assert.equal(build({ ...all, wins: 6, golden_breaks: 2, run_out_bnf: 3, dry_breaks: 5 }).error,
      'Pots made (999) cannot exceed shots taken (150).');
  });

  test('rules 2–7 use the MERGED values (opening row + changes), like the server', () => {
    // Raising losses alone breaks rule 2 because of the stored wins/played.
    assert.equal(build({ losses: 5 }).error, 'Wins plus losses cannot exceed matches played.');
    // Lowering frames_won alone breaks rule 3 because of the stored golden breaks.
    assert.equal(build({ frames_won: 1 }).error, 'Golden breaks (2) cannot exceed frames won (1).');
    // A zero row accepts any single consistent change.
    assert.ok(buildOpeningStatsArgs({ playerId: PID, opening: ZERO, form: { ...Object.fromEntries(OPENING_STAT_KEYS.map(k => [k, '0'])), played: '3' }, reason: REASON }).args);
  });

  test('openingStatsLimitError has no further restrictions', () => {
    assert.equal(openingStatsLimitError(ZERO), null);
    assert.equal(openingStatsLimitError(OPENING), null);
    // Nothing ties played to frames, or wins to frames won.
    assert.equal(openingStatsLimitError({ ...ZERO, played: 50, wins: 50, frames_won: 0 }), null);
    assert.equal(openingStatsLimitError({ ...ZERO, frames_won: 500, shots_taken: 3 }), null);
  });
});

describe('opening stats: arguments', () => {
  test('only changed keys, as JSON numbers; reason trimmed; form never sent', () => {
    assert.deepEqual(build({ wins: '7', played: '11' }, `  ${REASON}  `),
      { args: { p_player_id: PID, p_stats: { played: 11, wins: 7 }, p_reason: REASON } });
    assert.deepEqual(build({ wins: ' 6 ' }), { unchanged: true });
    assert.deepEqual(build({}), { unchanged: true });
    for (const k of Object.keys(build({ wins: 7, played: 11 }).args.p_stats)) assert.ok(OPENING_STAT_KEYS.includes(k));
    assert.equal(typeof build({ played: '11' }).args.p_stats.played, 'number');
  });

  test('reason checked first (server order), then changes, then rules', () => {
    assert.deepEqual(build({ wins: '-1' }, 'short'), { error: 'Changing opening stats needs a reason of at least 10 characters.' });
    assert.deepEqual(build({}, ''), { error: 'Changing opening stats needs a reason of at least 10 characters.' });
    assert.equal(openingStatsReasonError('  123456789  '), 'Changing opening stats needs a reason of at least 10 characters.');
    assert.equal(openingStatsReasonError('1234567890'), null);
    assert.deepEqual(buildOpeningStatsArgs({ playerId: 'p1', opening: OPENING, form: form(), reason: REASON }), { error: INVALID_PLAYER_ERROR });
    assert.deepEqual(buildOpeningStatsArgs({ playerId: PID, opening: null, form: form(), reason: REASON }), { error: OPENING_STATS_MISSING_ERROR });
  });
});

describe('opening stats: RPC only', () => {
  test('exact function name and named arguments; ok resolves with the id', async () => {
    const client = createSupabaseMock(undefined, { rpc: () => ({ data: PID, error: null }) });
    const r = await setOpeningStats(client, { playerId: PID, opening: OPENING, form: form({ wins: 7, played: 11 }), reason: REASON }, quiet);
    assert.deepEqual(r, { status: 'ok', id: PID });
    assert.deepEqual(client.rpcCalls, [{ name: OPENING_STATS_RPC, args: { p_player_id: PID, p_stats: { played: 11, wins: 7 }, p_reason: REASON } }]);
    assert.equal(OPENING_STATS_RPC, 'organiser_set_opening_stats');
    assert.deepEqual(client.calls, [], 'no table is read or written');
  });

  test('invalid input or no changes: nothing is called', async () => {
    const client = neverCalled();
    assert.deepEqual(await setOpeningStats(client, { playerId: PID, opening: OPENING, form: form({ wins: 7 }), reason: REASON }, quiet),
      { status: 'error', message: 'Wins plus losses cannot exceed matches played.' });
    assert.deepEqual(await setOpeningStats(client, { playerId: PID, opening: OPENING, form: form(), reason: REASON }, quiet),
      { status: 'unchanged', message: NO_CHANGES });
    assert.deepEqual(await setOpeningStats(client, { playerId: PID, opening: OPENING, form: form({ wins: 5 }), reason: 'x' }, quiet),
      { status: 'error', message: 'Changing opening stats needs a reason of at least 10 characters.' });
  });

  test('server refusals pass through; a missing function is "unavailable" (never a direct update)', async () => {
    const input = { playerId: PID, opening: OPENING, form: form({ wins: 5 }), reason: REASON };
    const self = 'You cannot change the opening stats of your own player profile. Another owner or organiser must do it.';
    const r1 = await setOpeningStats(createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.raised(self) }) }), input, quiet);
    assert.deepEqual(r1, { status: 'error', message: self });
    for (const e of [ERRORS.missingFunction, ERRORS.undefinedFunction]) {
      const client = createSupabaseMock(() => { throw new Error('no table access expected'); }, { rpc: () => ({ data: null, error: e }) });
      assert.deepEqual(await setOpeningStats(client, input, quiet), { status: 'unavailable', message: UNAVAILABLE_OPENING_STATS_ERROR });
      assert.deepEqual(client.calls, []);
    }
    const r3 = await setOpeningStats(createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.rpcPermission }) }), input, quiet);
    assert.deepEqual(r3, { status: 'error', message: GENERIC_SUBMIT_ERROR });
  });
});

describe('opening stats: read', () => {
  test('explicit columns from player_opening_stats, filtered by player', async () => {
    const row = { player_id: PID, ...OPENING, form: ['W'] };
    const client = createSupabaseMock(() => ({ data: [row], error: null }));
    assert.deepEqual(await fetchOpeningStats(client, PID, quiet), { status: 'ready', opening: OPENING });
    assert.deepEqual(client.calls, [{ table: 'player_opening_stats', columns: OPENING_STATS_COLUMNS, filters: [['eq', 'player_id', PID]], order: [] }]);
    assert.ok(!OPENING_STATS_COLUMNS.includes('*'));
    assert.deepEqual(OPENING_STATS_COLUMNS.split(','), ['player_id', ...OPENING_STAT_KEYS, 'form']);
  });

  test('missing table → unavailable; no row → missing; other errors → generic', async () => {
    for (const e of [ERRORS.missingTable, ERRORS.missingRelation])
      assert.deepEqual(await fetchOpeningStats(createSupabaseMock(() => ({ data: null, error: e })), PID, quiet),
        { status: 'unavailable', message: UNAVAILABLE_OPENING_STATS_ERROR });
    assert.deepEqual(await fetchOpeningStats(createSupabaseMock(() => ({ data: [], error: null })), PID, quiet),
      { status: 'error', message: OPENING_STATS_MISSING_ERROR });
    for (const e of [ERRORS.permission, ERRORS.network])
      assert.deepEqual(await fetchOpeningStats(createSupabaseMock(() => ({ data: null, error: e })), PID, quiet),
        { status: 'error', message: OPENING_STATS_LOAD_ERROR });
    assert.deepEqual(await fetchOpeningStats(createSupabaseMock(() => { throw new Error('x'); }), PID, quiet),
      { status: 'error', message: OPENING_STATS_LOAD_ERROR });
    assert.deepEqual(await fetchOpeningStats(neverCalled(), 'local-id', quiet), { status: 'error', message: INVALID_PLAYER_ERROR });
  });
});

describe('archive and restore', () => {
  test('exact function names and arguments; reason trimmed', async () => {
    const client = createSupabaseMock(undefined, { rpc: () => ({ data: PID, error: null }) });
    assert.deepEqual(await archivePlayer(client, { playerId: PID, reason: ` ${REASON} ` }, quiet), { status: 'ok', id: PID });
    assert.deepEqual(await restorePlayer(client, { playerId: PID, reason: REASON }, quiet), { status: 'ok', id: PID });
    assert.deepEqual(client.rpcCalls, [
      { name: 'organiser_archive_player', args: { p_player_id: PID, p_reason: REASON } },
      { name: 'organiser_restore_player', args: { p_player_id: PID, p_reason: REASON } }]);
    assert.deepEqual([ARCHIVE_RPC, RESTORE_RPC], ['organiser_archive_player', 'organiser_restore_player']);
    assert.deepEqual(client.calls, []);
  });

  test('reason ≥ 10 (server messages) and a server id are required before any call', async () => {
    const client = neverCalled();
    assert.deepEqual(await archivePlayer(client, { playerId: PID, reason: 'short' }, quiet),
      { status: 'error', message: 'Archiving a player needs a reason of at least 10 characters.' });
    assert.deepEqual(await restorePlayer(client, { playerId: PID, reason: '' }, quiet),
      { status: 'error', message: 'Restoring a player needs a reason of at least 10 characters.' });
    assert.deepEqual(await archivePlayer(client, { playerId: 'p1', reason: REASON }, quiet), { status: 'error', message: INVALID_PLAYER_ERROR });
    assert.equal(archiveReasonError(REASON), null);
    assert.equal(restoreReasonError(REASON), null);
  });

  test('server refusals pass through; missing functions are "unavailable"', async () => {
    const already = 'This player is already archived.';
    assert.deepEqual(await archivePlayer(createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.raised(already) }) }),
      { playerId: PID, reason: REASON }, quiet), { status: 'error', message: already });
    for (const fn of [archivePlayer, restorePlayer])
      assert.deepEqual(await fn(createSupabaseMock(undefined, { rpc: () => ({ data: null, error: ERRORS.missingFunction }) }),
        { playerId: PID, reason: REASON }, quiet), { status: 'unavailable', message: UNAVAILABLE_ARCHIVE_ERROR });
  });
});

describe('src/RackStats.jsx source guards (step 6)', () => {
  const read = () => readFile(new URL('../src/RackStats.jsx', import.meta.url), 'utf8');
  const STAT_COLUMNS = ['played', 'wins', 'losses', 'frames_won', 'frames_lost', 'golden_breaks', 'run_out_bnf', 'dry_breaks',
    'successful_breaks', 'pots_made', 'shots_taken'];

  test('Edit player sends only name and team; no rank or player statistics are written anywhere', async () => {
    const src = await read();
    const start = src.indexOf("}else if(kind==='edit-player'){");
    const handler = src.slice(start, src.indexOf("}else if(kind==='player'){", start));
    assert.ok(start > 0 && handler.includes('const playerPayload={\n    name,\n    team_id:team.teamId\n  };'));
    for (const c of STAT_COLUMNS) assert.ok(!handler.includes(`${c}:`), `edit-player payload contains ${c}`);
    // Rank is no longer hand-entered: no Ranking field, no rank written, no stored rank shown.
    assert.ok(!src.includes("field('Ranking'"), 'no Ranking field');
    assert.ok(!/\brank:/.test(src.slice(src.indexOf("}else if(kind==='edit-player'){"), src.indexOf("}else if(kind==='edit-player'){") + 4000)), 'no rank in player writes');
    assert.ok(!src.includes('p.rank'), 'the stale stored rank is never displayed');
    assert.ok(src.includes('const oneVOneRank = id=>{const r=playerTable?.find(x=>x.playerId===id);return r&&r.played>0?r.position:null;};'));
    // The only players writes are Add (insert) and Edit (update with playerPayload).
    assert.equal(src.split(".from('players')").length - 1, 2);
    assert.ok(!/\.from\('players'\)[\s\S]{0,80}\.update\(\{/.test(src));
  });

  test('Add and Edit player allow No team; a chosen team must belong to the league; rosters follow the saved team', async () => {
    const src = await read();
    const edit = src.slice(src.indexOf("}else if(kind==='edit-player'){"), src.indexOf("}else if(kind==='player'){"));
    const add = src.slice(src.indexOf("}else if(kind==='player'){"), src.indexOf("}else if(kind==='player'){") + 3000);
    for (const [h, verb] of [[edit, 'update'], [add, 'add']]) {
      assert.ok(h.includes('const team=resolvePlayerTeam(v.teamId,teams);'), verb);
      assert.ok(h.includes(`if(!team.ok){setToast('Could not ${verb} player: choose a team in this league, or No team.');return;}`), verb);
      assert.ok(h.includes('team_id:team.teamId'), verb);
    }
    // Rosters: the edited player leaves every other team (and joins none when No team); Add joins only the saved team.
    assert.ok(edit.includes('return t.id===savedPlayer.teamId?{...t,players:[...others,savedPlayer.id]}:{...t,players:others};'));
    assert.ok(add.includes('teams:d.teams.map(t=>t.id===savedPlayer.teamId'));
    assert.ok(src.includes("field('Team','teamId',teams[0]?.id||'','text',[NO_TEAM_OPTION,...teams.map(t=>({value:t.id,label:t.name}))])];}"), 'Add: No team offered, not required');
    assert.ok(src.includes("field('Team','teamId',item.teamId||'','text',[NO_TEAM_OPTION,...teams.map(t=>({value:t.id,label:t.name}))])];}"), 'Edit: current team or No team');
  });

  test('opening stats, archive and restore use the RPC wrappers, require a reason and refresh on success', async () => {
    const src = await read();
    const start = src.indexOf("if(['adjust-opening-stats','archive-player','restore-player'].includes(kind)){");
    const block = src.slice(start, src.indexOf("if(['approve-result','override-result','reject-result'].includes(kind)){", start));
    assert.ok(start > 0);
    for (const s of ['setOpeningStats(supabase,', 'archivePlayer(supabase,', 'restorePlayer(supabase,', 'openingStatsReasonError(v.reason)',
      'archiveReasonError(v.reason)', 'restoreReasonError(v.reason)', 'refreshLeagueQuietly(leagueId,leagueRequest)', 'playerAdminRef.current']) {
      assert.ok(block.includes(s), s);
    }
    assert.ok(!block.includes('.from('), 'no table access in the handlers');
    assert.ok(src.includes("field('Reason for the change (at least 10 characters)','reason','','text',null,true)"));
    assert.ok(src.includes("'Reason for archiving (at least 10 characters)':'Reason for restoring (at least 10 characters)','reason','','text',null,true)"));
    assert.ok(src.includes('fetchOpeningStats(supabase,p.id)'));
  });

  test('players are read through the loader; pickers, rosters and counts use active players', async () => {
    const src = await read();
    assert.ok(src.includes('playerLoader.load(supabase,leagueId)'));
    assert.ok(src.includes('createPlayerLoader({ appEnv: supabaseEnv.appEnv })'));
    assert.ok(!src.includes('PLAYER_COLUMNS'));
    assert.ok(src.includes("opts(playerOptions(players,item.playerAId),item.playerAId)"));
    assert.ok(src.includes("opts(playerOptions(players,item.playerBId),item.playerBId)"));
    assert.ok(!src.includes('players.map(p=>({value:p.id,label:p.name}))'));
    assert.ok(src.includes('teamRoster(activePlayers(players),fx.homeId)') && src.includes('teamRoster(activePlayers(players),fx.awayId)'));
    assert.ok(!src.includes('teamRoster(players,'));
    assert.ok(src.includes('archivedPlayerIds:archivedIds'));
    assert.ok(src.includes('<Stat label="Players" value={activePlayers(leaguePlayers(players,activeLeague,teams)).length}'));
    assert.ok(src.includes('{(t.players||[]).filter(id=>!archivedIds.includes(id)).length} rostered players'));
    assert.equal(src.split('visiblePlayers(leaguePlayers(players,activeLeague,teams),{showArchived})').length - 1, 3, 'directory (count + grid) and Admin › Players: every player of the league, with or without a team');
    assert.ok(!src.includes('teams.some(t=>t.id===p.teamId)'), 'no team-assignment filter');
    assert.ok(src.includes("const [showArchived,setShowArchived] = useState(false);"));
  });

  test('history keeps archived players: league rosters and team frame totals use every player', async () => {
    const src = await read();
    assert.ok(src.includes('players:players.filter(player=>player.teamId===row.id).map(player=>player.id),'));
    assert.ok(src.includes('teamStandings(teams,players,approvedOneVOne,sortMode)'), 'team frames use every player (src/standings.js), minus approved 1v1 frames');
    assert.ok(src.includes('const playerBy = id=>data.players.find(p=>p.id===id);'));
    // The existing Edit profile button is unchanged.
    assert.ok(src.includes("<button className=\"secondary-btn\" onClick={()=>setModal({kind:'edit-player',item:p})}><Pencil size={15}/> Edit profile</button>"));
  });

  test('archive_reason and archived_by never appear in frontend code; no reversal UI', async () => {
    const dir = new URL('../src/', import.meta.url);
    const files = (await readdir(dir)).filter(f => /\.(js|jsx)$/.test(f));
    assert.ok(files.includes('RackStats.jsx') && files.includes('players.js') && files.includes('playerAdmin.js'));
    for (const f of files) {
      const text = await readFile(new URL(f, dir), 'utf8');
      for (const bad of ['archive_reason', 'archived_by', 'organiser_reverse_match_result'])
        assert.ok(!text.includes(bad), `${f} contains ${bad}`);
    }
  });
});
