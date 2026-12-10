// Unit tests for src/players.js (step 6): explicit columns, row mapping,
// archive filters, picker options and the environment-aware players loader.
// Mocked client; no database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseMock, ERRORS } from './helpers/supabaseMock.js';
import {
  PLAYER_BASE_COLUMNS, PLAYER_ARCHIVE_COLUMNS, ARCHIVE_COLUMN_MISSING_ON_STAGING, mapPlayerRow, isArchived,
  activePlayers, visiblePlayers, archivedPlayerIds, playerOptions, createPlayerLoader
} from '../src/players.js';

const L = '11111111-1111-4111-8111-111111111111';
const BASE = ['id', 'league_id', 'name', 'team_id', 'rank', 'played', 'wins', 'losses', 'frames_won', 'frames_lost',
  'golden_breaks', 'run_out_bnf', 'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken', 'avatar', 'form'];
const PRIVATE = ['*', 'archive_reason', 'archived_by', 'email', 'user_id', 'created_at', 'legacy_id'];
const TS = '2026-12-01T10:00:00Z';
const P = (id, archivedAt = null, teamId = 't1') => ({ id, name: `Player ${id}`, teamId, archivedAt });

describe('columns', () => {
  test('base = the 18 columns of 0010; archive = base + archived_at; nothing private', () => {
    assert.deepEqual(PLAYER_BASE_COLUMNS.split(','), BASE);
    assert.deepEqual(PLAYER_ARCHIVE_COLUMNS.split(','), [...BASE, 'archived_at']);
    for (const cols of [PLAYER_BASE_COLUMNS, PLAYER_ARCHIVE_COLUMNS])
      for (const bad of PRIVATE) assert.ok(!cols.split(',').includes(bad), `${bad} in ${cols}`);
  });
});

describe('mapping and filters', () => {
  test('mapPlayerRow keeps the existing shape and adds archivedAt', () => {
    const row = { id: 'p1', league_id: L, name: 'A', team_id: 't1', rank: '2', played: 3, wins: 2, losses: 1, frames_won: 9,
      frames_lost: 4, golden_breaks: 1, run_out_bnf: 0, dry_breaks: 1, successful_breaks: 3, pots_made: 20, shots_taken: 30,
      avatar: null, form: ['W'] };
    assert.deepEqual(mapPlayerRow(row), { id: 'p1', leagueId: L, name: 'A', teamId: 't1', rank: 2, played: 3, wins: 2, losses: 1, framesWon: 9,
      framesLost: 4, goldenBreaks: 1, runOutBnF: 0, dryBreaks: 1, successfulBreaks: 3, potsMade: 20, shotsTaken: 30, avatar: '',
      form: ['W'], archivedAt: null });
    assert.equal(mapPlayerRow({ ...row, archived_at: TS }).archivedAt, TS);
    assert.deepEqual(mapPlayerRow({ id: 'x' }).form, []);
  });

  test('active / visible / archived ids', () => {
    const list = [P('a'), P('b', TS), P('c')];
    assert.equal(isArchived(list[1]), true);
    assert.equal(isArchived(list[0]), false);
    assert.equal(isArchived(null), false);
    assert.deepEqual(activePlayers(list).map(p => p.id), ['a', 'c']);
    assert.deepEqual(visiblePlayers(list).map(p => p.id), ['a', 'c']);
    assert.deepEqual(visiblePlayers(list, { showArchived: true }).map(p => p.id), ['a', 'b', 'c']);
    assert.deepEqual(archivedPlayerIds(list), ['b']);
    assert.deepEqual(activePlayers(), []);
  });

  test('picker options: active players only; the current archived player is kept and labelled', () => {
    const list = [P('a'), P('b', TS), P('c', TS)];
    assert.deepEqual(playerOptions(list), [{ value: 'a', label: 'Player a' }]);
    assert.deepEqual(playerOptions(list, 'a'), [{ value: 'a', label: 'Player a' }]);
    assert.deepEqual(playerOptions(list, 'b'), [{ value: 'b', label: 'Player b (archived)' }, { value: 'a', label: 'Player a' }]);
    assert.deepEqual(playerOptions(list, 'missing'), [{ value: 'a', label: 'Player a' }]);
  });
});

describe('players loader: Staging / Live archive-column behaviour', () => {
  const rows = [{ id: 'p1', archived_at: null }];
  const respondWith = (...answers) => {
    let i = 0;
    return () => answers[Math.min(i++, answers.length - 1)];
  };

  test('archived_at readable: one query with the archive columns; support remembered', async () => {
    for (const appEnv of ['staging', 'live']) {
      const loader = createPlayerLoader({ appEnv });
      assert.equal(loader.archiveSupported(), false);
      assert.equal(loader.columns(), PLAYER_BASE_COLUMNS);
      const client = createSupabaseMock(() => ({ data: rows, error: null }));
      assert.deepEqual(await loader.load(client, L), { data: rows, error: null });
      assert.deepEqual(client.calls, [{ table: 'players', columns: PLAYER_ARCHIVE_COLUMNS, filters: [['eq', 'league_id', L]], order: [] }]);
      assert.equal(loader.archiveSupported(), true);
      assert.equal(loader.columns(), PLAYER_ARCHIVE_COLUMNS);
    }
  });

  test('Staging: 42703 is a setup error, never a fallback', async () => {
    const loader = createPlayerLoader({ appEnv: 'staging' });
    const client = createSupabaseMock(() => ({ data: null, error: { ...ERRORS.missingColumn, message: 'column players.archived_at does not exist' } }));
    const r = await loader.load(client, L);
    assert.deepEqual(r, { data: null, error: { code: '42703', message: ARCHIVE_COLUMN_MISSING_ON_STAGING } });
    assert.equal(client.calls.length, 1);
    assert.equal(loader.archiveSupported(), false);
    // Still not a fallback on the next load.
    await loader.load(client, L);
    assert.deepEqual(client.calls.map(c => c.columns), [PLAYER_ARCHIVE_COLUMNS, PLAYER_ARCHIVE_COLUMNS]);
  });

  test('Live: 42703 falls back to the base columns once and is remembered for the session', async () => {
    const loader = createPlayerLoader({ appEnv: 'live' });
    const client = createSupabaseMock(respondWith(
      { data: null, error: { code: '42703', message: 'column players.archived_at does not exist' } },
      { data: rows, error: null }));
    assert.deepEqual(await loader.load(client, L), { data: rows, error: null });
    assert.deepEqual(client.calls.map(c => c.columns), [PLAYER_ARCHIVE_COLUMNS, PLAYER_BASE_COLUMNS]);
    assert.equal(loader.archiveSupported(), false);
    assert.equal(loader.columns(), PLAYER_BASE_COLUMNS);
    await loader.load(client, L);
    assert.deepEqual(client.calls.map(c => c.columns), [PLAYER_ARCHIVE_COLUMNS, PLAYER_BASE_COLUMNS, PLAYER_BASE_COLUMNS]);
  });

  test('42501 and every other error: returned unchanged, never a fallback (both environments)', async () => {
    for (const appEnv of ['staging', 'live']) {
      for (const error of [ERRORS.permission, ERRORS.network, ERRORS.jwt, ERRORS.missingTable, ERRORS.missingRelation]) {
        const loader = createPlayerLoader({ appEnv });
        const client = createSupabaseMock(() => ({ data: null, error }));
        assert.deepEqual(await loader.load(client, L), { data: null, error }, `${appEnv} ${error.code}`);
        assert.equal(client.calls.length, 1);
        assert.equal(loader.archiveSupported(), false);
        assert.equal(loader.columns(), PLAYER_BASE_COLUMNS);
      }
    }
  });

  test('a thrown request never rejects', async () => {
    const loader = createPlayerLoader({ appEnv: 'staging' });
    const client = createSupabaseMock(() => { throw new Error('Failed to fetch'); });
    assert.deepEqual(await loader.load(client, L), { data: null, error: { code: '', message: 'Failed to fetch' } });
  });
});

describe('team choice in Add / Edit player', () => {
  test('No team is allowed (team_id null); a team must be a saved team of this league', async () => {
    const { resolvePlayerTeam, NO_TEAM_OPTION } = await import('../src/players.js');
    const T = '22222222-2222-4222-8222-222222222222';
    const teams = [{ id: T, name: 'Reds' }, { id: 't-local', name: 'Unsaved' }];
    assert.deepEqual(NO_TEAM_OPTION, { value: '', label: 'No team' });
    for (const none of ['', null, undefined]) assert.deepEqual(resolvePlayerTeam(none, teams), { ok: true, teamId: null });
    assert.deepEqual(resolvePlayerTeam(T, teams), { ok: true, teamId: T });
    assert.deepEqual(resolvePlayerTeam('t-local', teams), { ok: false }, 'unsaved team refused');
    assert.deepEqual(resolvePlayerTeam('33333333-3333-4333-8333-333333333333', teams), { ok: false }, 'team of another league refused');
    assert.equal(mapPlayerRow({ id: 'p', team_id: null }).teamId, '', 'a player without a team maps to no team');
  });
});
