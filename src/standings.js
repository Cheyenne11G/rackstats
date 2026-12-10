// League standings derived from APPROVED results only.
//
// 1v1 standings: one point per win, none for a loss or a draw. Order: points,
// then frame difference, then head-to-head points among the players still
// tied, then name. Only approved 1v1 result versions count (members can read
// every approved version of their league); a fixture's status alone is never
// trusted, so legacy "Finished" fixtures without an approved result do not
// count.
//
// Team standings stay hand-entered (teams.played / wins / losses / points).
// Only their frame columns are derived here: the team's players' frame totals
// minus the frames those players won and lost in approved 1v1 results, so 1v1
// play never moves a team's frame difference.

export const POINTS_PER_WIN = 1;

// Approved 1v1 results with the fixture's players. versions: mapped result
// versions (src/results.js); challenges: the league's challenges (UI shape).
export function approvedChallengeResults(versions, challenges) {
  const byId = new Map((challenges || []).map(c => [c.id, c]));
  const out = [];
  for (const v of versions || []) {
    if (v?.status !== 'approved' || v.fixtureType !== 'challenge') continue;
    const c = byId.get(v.fixtureId);
    if (!c || !c.playerAId || !c.playerBId || c.playerAId === c.playerBId) continue;
    const scoreA = Number(v.homeScore), scoreB = Number(v.awayScore);
    if (!Number.isFinite(scoreA) || !Number.isFinite(scoreB)) continue;
    out.push({ challengeId: c.id, a: c.playerAId, b: c.playerBId, scoreA, scoreB, date: c.date || null });
  }
  return out;
}

const blankRow = player => ({
  playerId: player.id, name: player.name || 'Player', archived: !!player.archivedAt, teamId: player.teamId || '',
  played: 0, wins: 0, draws: 0, losses: 0, points: 0, framesFor: 0, framesAgainst: 0, frameDiff: 0
});

const outcome = (r, id) => {
  const mine = r.a === id ? r.scoreA : r.scoreB, theirs = r.a === id ? r.scoreB : r.scoreA;
  return mine > theirs ? 'W' : mine < theirs ? 'L' : 'D';
};

function headToHeadPoints(group, results) {
  const ids = new Set(group.map(r => r.playerId));
  const pts = new Map(group.map(r => [r.playerId, 0]));
  for (const r of results) {
    if (!ids.has(r.a) || !ids.has(r.b)) continue;
    for (const id of [r.a, r.b]) if (outcome(r, id) === 'W') pts.set(id, pts.get(id) + POINTS_PER_WIN);
  }
  return pts;
}

// Rows for: every player with an approved 1v1 result, plus every active player
// who appears in one of the league's 1v1 fixtures (shown with zeros).
export function playerStandings(results, players, challenges = []) {
  const byId = new Map((players || []).map(p => [p.id, p]));
  const rows = new Map();
  const ensure = id => {
    if (!rows.has(id) && byId.has(id)) rows.set(id, blankRow(byId.get(id)));
    return rows.get(id);
  };
  for (const c of challenges || []) {
    for (const id of [c.playerAId, c.playerBId]) if (id && byId.has(id) && !byId.get(id).archivedAt) ensure(id);
  }
  for (const r of results || []) {
    for (const id of [r.a, r.b]) {
      const row = ensure(id);
      if (!row) continue;
      const o = outcome(r, id);
      row.played += 1;
      if (o === 'W') { row.wins += 1; row.points += POINTS_PER_WIN; } else if (o === 'L') row.losses += 1; else row.draws += 1;
      row.framesFor += r.a === id ? r.scoreA : r.scoreB;
      row.framesAgainst += r.a === id ? r.scoreB : r.scoreA;
    }
  }
  const list = [...rows.values()].map(r => ({ ...r, frameDiff: r.framesFor - r.framesAgainst }));
  list.sort((x, y) => y.points - x.points || y.frameDiff - x.frameDiff);
  // Head-to-head among each group still level on points and frame difference.
  const sorted = [];
  for (let i = 0; i < list.length;) {
    let j = i + 1;
    while (j < list.length && list[j].points === list[i].points && list[j].frameDiff === list[i].frameDiff) j++;
    const group = list.slice(i, j);
    if (group.length > 1) {
      const h2h = headToHeadPoints(group, results || []);
      group.sort((x, y) => h2h.get(y.playerId) - h2h.get(x.playerId) || x.name.localeCompare(y.name));
    }
    sorted.push(...group);
    i = j;
  }
  return sorted.map((r, i) => ({ ...r, position: i + 1 }));
}

// Frames each player won and lost in approved 1v1 results.
export function oneVOneFrames(results) {
  const m = new Map();
  const add = (id, won, lost) => {
    const x = m.get(id) || { won: 0, lost: 0 };
    m.set(id, { won: x.won + won, lost: x.lost + lost });
  };
  for (const r of results || []) { add(r.a, r.scoreA, r.scoreB); add(r.b, r.scoreB, r.scoreA); }
  return m;
}

// Team frame totals without 1v1 play. results === null means the approved
// results are not known yet: frames are then null (shown as unknown).
export function teamFrames(team, players, results) {
  if (results === null) return { frameWon: null, frameLost: null };
  const one = oneVOneFrames(results);
  let frameWon = 0, frameLost = 0;
  for (const p of players || []) {
    if (p.teamId !== team.id) continue;
    const x = one.get(p.id) || { won: 0, lost: 0 };
    frameWon += (p.framesWon || 0) - x.won;
    frameLost += (p.framesLost || 0) - x.lost;
  }
  return { frameWon, frameLost };
}

// Hand-entered team table: points first, then frame difference (or the
// reverse), never changing the stored team values.
export function teamStandings(teams, players, results, sortMode = 'points') {
  const rows = (teams || []).map(t => ({ ...t, ...teamFrames(t, players, results) }));
  const diff = t => (t.frameWon === null ? 0 : t.frameWon - t.frameLost);
  return rows.sort((a, b) => (sortMode === 'frame'
    ? diff(b) - diff(a) || b.points - a.points
    : b.points - a.points || diff(b) - diff(a)));
}
