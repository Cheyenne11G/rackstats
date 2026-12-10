// League table: 1v1 standings from approved results only, and team frame
// totals without 1v1 play (team played / wins / losses / points stay as entered).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvedChallengeResults, playerStandings, teamFrames, teamStandings, POINTS_PER_WIN } from '../src/standings.js';
import { leaguePlayers } from '../src/players.js';

const P = (id, name, extra = {}) => ({ id, name, teamId: '', framesWon: 0, framesLost: 0, ...extra });
const C = (id, a, b, extra = {}) => ({ id, playerAId: a, playerBId: b, status: 'Upcoming', date: '2026-01-01T19:00:00Z', ...extra });
const V = (fixtureId, home, away, status = 'approved', fixtureType = 'challenge') => ({ fixtureId, fixtureType, status, homeScore: home, awayScore: away });

test('only approved 1v1 versions count; fixture status alone is never trusted', () => {
  const ch = [C('c1', 'a', 'b'), C('c2', 'a', 'c', { status: 'Finished', scoreA: 5, scoreB: 0 }), C('c3', 'b', 'c')];
  const versions = [V('c1', 5, 3), V('c3', 2, 5, 'pending_confirmation'), V('c3', 5, 1, 'rejected'), V('m1', 4, 2, 'approved', 'match'), V('gone', 5, 0)];
  assert.deepEqual(approvedChallengeResults(versions, ch).map(r => [r.challengeId, r.a, r.b, r.scoreA, r.scoreB]), [['c1', 'a', 'b', 5, 3]]);
});

test('1 point per win, 0 for a loss or draw; sorted by points then frame difference', () => {
  assert.equal(POINTS_PER_WIN, 1);
  const players = [P('a', 'Ann'), P('b', 'Bob'), P('c', 'Cy'), P('d', 'Di')];
  const results = [
    { a: 'a', b: 'b', scoreA: 5, scoreB: 1 }, { a: 'c', b: 'a', scoreA: 5, scoreB: 4 },
    { a: 'b', b: 'c', scoreA: 5, scoreB: 0 }, { a: 'd', b: 'c', scoreA: 3, scoreB: 3 }
  ];
  const t = playerStandings(results, players);
  assert.deepEqual(t.map(r => [r.position, r.playerId, r.played, r.wins, r.draws, r.losses, r.points, r.framesFor, r.framesAgainst, r.frameDiff]), [
    [1, 'a', 2, 1, 0, 1, 1, 9, 6, 3],
    [2, 'b', 2, 1, 0, 1, 1, 6, 5, 1],
    [3, 'c', 3, 1, 1, 1, 1, 8, 12, -4],
    [4, 'd', 1, 0, 1, 0, 0, 3, 3, 0]
  ]);
});

test('head-to-head separates players level on points and frame difference, then name', () => {
  const players = [P('a', 'Ann'), P('b', 'Bob'), P('c', 'Cy'), P('d', 'Di')];
  // a and b: 1 point, +0 each; b beat a. c and d never met: name order.
  const results = [
    { a: 'b', b: 'a', scoreA: 3, scoreB: 2 }, { a: 'a', b: 'c', scoreA: 3, scoreB: 2 }, { a: 'd', b: 'b', scoreA: 2, scoreB: 3 }
  ];
  const t = playerStandings(results, players);
  assert.deepEqual(t.map(r => [r.playerId, r.points, r.frameDiff]), [['b', 2, 2], ['a', 1, 0], ['c', 0, -1], ['d', 0, -1]]);
  const tied = playerStandings([{ a: 'b', b: 'a', scoreA: 3, scoreB: 2 }, { a: 'a', b: 'b', scoreA: 3, scoreB: 2 }], players);
  assert.deepEqual(tied.map(r => r.playerId), ['a', 'b'], 'even head-to-head: by name');
});

test('who appears: players with approved results (archived marked) and active players in 1v1 fixtures; no team needed', () => {
  const players = [P('a', 'Ann'), P('b', 'Bob', { archivedAt: '2026-01-02' }), P('c', 'Cy'), P('e', 'Ed', { archivedAt: '2026-01-02' }), P('t', 'Team only', { teamId: 't1' })];
  const t = playerStandings([{ a: 'a', b: 'b', scoreA: 5, scoreB: 2 }], players, [C('c1', 'c', 'e')]);
  assert.deepEqual(t.map(r => [r.playerId, r.archived]), [['a', false], ['c', false], ['b', true]]);
  assert.deepEqual(playerStandings([], [], []), []);
});

test('team frame difference excludes approved 1v1 frames; stored team values never change', () => {
  const team = { id: 't1', name: 'Reds', played: 4, wins: 3, losses: 1, points: 9 };
  const players = [P('a', 'Ann', { teamId: 't1', framesWon: 20, framesLost: 10 }), P('b', 'Bob', { teamId: 't1', framesWon: 7, framesLost: 9 }), P('x', 'X', { teamId: 't2', framesWon: 50, framesLost: 0 })];
  const oneVOne = [{ a: 'a', b: 'x', scoreA: 5, scoreB: 3 }, { a: 'b', b: 'a', scoreA: 2, scoreB: 5 }];
  // a: 20-10 minus (5-3) and (5-2) = 10-5; b: 7-9 minus (2-5) = 5-4.
  assert.deepEqual(teamFrames(team, players, oneVOne), { frameWon: 15, frameLost: 9 });
  assert.deepEqual(teamFrames(team, players, []), { frameWon: 27, frameLost: 19 }, 'no 1v1 results: unchanged');
  assert.deepEqual(teamFrames(team, players, null), { frameWon: null, frameLost: null }, 'unknown until results load');
  const [row] = teamStandings([team], players, oneVOne);
  assert.deepEqual([row.played, row.wins, row.losses, row.points], [4, 3, 1, 9]);
});

test('team table: points first, frame difference as tiebreak (or the reverse)', () => {
  const teams = [{ id: 't1', name: 'A', points: 6 }, { id: 't2', name: 'B', points: 6 }, { id: 't3', name: 'C', points: 3 }];
  const players = [P('1', 'p1', { teamId: 't1', framesWon: 5, framesLost: 5 }), P('2', 'p2', { teamId: 't2', framesWon: 9, framesLost: 2 }), P('3', 'p3', { teamId: 't3', framesWon: 30, framesLost: 0 })];
  assert.deepEqual(teamStandings(teams, players, []).map(t => t.id), ['t2', 't1', 't3']);
  assert.deepEqual(teamStandings(teams, players, [], 'frame').map(t => t.id), ['t3', 't2', 't1']);
  // A 1v1 win must not lift a team in the table.
  assert.deepEqual(teamStandings(teams, players, [{ a: '1', b: '3', scoreA: 20, scoreB: 0 }]).map(t => [t.id, t.frameWon - t.frameLost]), [['t2', 7], ['t1', -20], ['t3', 50]]);
});

test('players of a league: loaded players by leagueId (with or without a team); sample players by team', () => {
  const teams = [{ id: 't1' }];
  const players = [{ id: '1', leagueId: 'L1', teamId: '' }, { id: '2', leagueId: 'L2', teamId: 't1' }, { id: '3', teamId: 't1' }, { id: '4', teamId: 't9' }];
  assert.deepEqual(leaguePlayers(players, 'L1', teams).map(p => p.id), ['1', '3']);
});
