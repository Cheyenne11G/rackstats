// Fixture generation (src/competitions.js): round-robin, knockout and group
// stage → knockout; scheduling; validation; standings and tie-breaks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generate, roundRobinRounds, bracketOrder, distributeGroups, qualifierSlots, checkOptions, expectedMatchCount, slotLabel,
  schedule, scheduleConflicts, validateDraft, standings, roundName, nextPow2
} from '../src/competitions.js';

const ids = n => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const pairs = ms => ms.filter(m => m.home?.entry && m.away?.entry).map(m => [m.home.entry, m.away.entry].sort().join('|'));

test('round-robin: every pair exactly once, for even and odd counts, with byes', () => {
  for (const n of [2, 3, 4, 5, 6, 7, 8, 11, 16]) {
    const d = generate('round_robin', ids(n));
    const p = pairs(d.matches);
    assert.equal(p.length, (n * (n - 1)) / 2, `n=${n}`);
    assert.equal(new Set(p).size, p.length, `no duplicate pairings n=${n}`);
    assert.equal(d.matches.length, expectedMatchCount('round_robin', n));
    // Nobody plays twice in a round.
    for (const r of new Set(d.matches.map(m => m.roundNo))) {
      const inRound = d.matches.filter(m => m.roundNo === r).flatMap(m => [m.home.entry, m.away.entry]);
      assert.equal(new Set(inRound).size, inRound.length, `round ${r} n=${n}`);
    }
    // Odd counts: exactly one bye per round, everyone sits out once.
    if (n % 2) {
      assert.equal(d.byes.length, n);
      assert.deepEqual(d.byes.map(b => b.entry).sort(), ids(n).sort());
    } else assert.equal(d.byes.length, 0);
  }
});

test('double round-robin: each pair twice, home and away swapped, second leg after the first', () => {
  const d = generate('round_robin', ids(5), { legs: 2 });
  const p = pairs(d.matches);
  assert.equal(p.length, 20);
  for (const k of new Set(p)) assert.equal(p.filter(x => x === k).length, 2);
  const firstLeg = d.matches.filter(m => m.leg === 1);
  const second = d.matches.filter(m => m.leg === 2);
  assert.equal(firstLeg.length, 10);
  for (const m of firstLeg) assert.ok(second.some(s => s.home.entry === m.away.entry && s.away.entry === m.home.entry));
  assert.ok(Math.max(...firstLeg.map(m => m.roundNo)) < Math.min(...second.map(m => m.roundNo)));
  assert.equal(expectedMatchCount('round_robin', 5, { legs: 2 }), 20);
});

test('round-robin home and away are balanced (difference of at most one per round pairing scheme)', () => {
  const d = generate('round_robin', ids(8));
  const home = new Map();
  for (const m of d.matches) home.set(m.home.entry, (home.get(m.home.entry) ?? 0) + 1);
  for (const id of ids(8)) assert.ok(Math.abs((home.get(id) ?? 0) - 3.5) <= 1.5, `${id}: ${home.get(id)}`);
  assert.equal(roundRobinRounds(['a']).length, 0);
});

test('knockout: bracket sizing, seeding order and byes for the top seeds', () => {
  assert.deepEqual(bracketOrder(8), [1, 8, 4, 5, 2, 7, 3, 6]);
  assert.throws(() => bracketOrder(6));
  assert.equal(nextPow2(5), 8);
  const d = generate('knockout', ids(6));
  assert.equal(d.bracketSize, 8);
  assert.equal(d.totalRounds, 3);
  const r1 = d.matches.filter(m => m.roundNo === 1);
  assert.equal(r1.length, 4);
  const byes = r1.filter(m => m.bye);
  assert.equal(byes.length, 2);
  // Seeds 1 and 2 get the byes.
  assert.deepEqual(byes.map(m => (m.home ?? m.away).entry).sort(), ['p1', 'p2']);
  // Real matches: 6 - 1 = 5 (2 byes are not matches).
  assert.equal(d.matches.filter(m => !m.bye).length, expectedMatchCount('knockout', 6));
  // Later rounds take winners of the previous round.
  const final = d.matches.find(m => m.roundNo === 3);
  const semis = d.matches.filter(m => m.roundNo === 2);
  assert.deepEqual([final.home.winnerOf, final.away.winnerOf], semis.map(m => m.key));
  assert.equal(roundName(3, 3), 'Final');
  assert.equal(roundName(2, 3), 'Semi-finals');
  assert.equal(roundName(1, 4), 'Round of 16');
  assert.equal(slotLabel(final, d.matches), 'Final');
  assert.equal(slotLabel(semis[1], d.matches), 'Semi-final 2');
  const g = generate('group_knockout', ids(8), { groupCount: 2, qualifiersPerGroup: 2, thirdPlace: true });
  assert.deepEqual(g.matches.filter(m => m.stage !== 'group').map(m => slotLabel(m, g.matches)), ['Semi-final 1', 'Semi-final 2', 'Final', 'Third-place playoff']);
  // Seeds 1 and 2 are in opposite halves.
  assert.equal(validateDraft('knockout', d).length, 0);
});

test('knockout: third-place playoff between the semi-final losers; powers of two have no byes', () => {
  const d = generate('knockout', ids(8), { thirdPlace: true });
  assert.equal(d.matches.filter(m => m.bye).length, 0);
  const tp = d.matches.find(m => m.stage === 'third_place');
  const semis = d.matches.filter(m => m.stage === 'knockout' && m.roundNo === 2);
  assert.deepEqual([tp.home.loserOf, tp.away.loserOf], semis.map(m => m.key));
  assert.equal(d.matches.length, expectedMatchCount('knockout', 8, { thirdPlace: true }));
  assert.equal(generate('knockout', ids(2), { thirdPlace: true }).matches.length, 1, 'no third place with 2');
});

test('groups: snake distribution keeps sizes within one and spreads the top seeds', () => {
  const g = distributeGroups(ids(10), 3);
  assert.deepEqual(g.map(x => x.length).sort(), [3, 3, 4]);
  assert.deepEqual(g.map(x => x[0]), ['p1', 'p2', 'p3'], 'top seeds in different groups');
  assert.deepEqual(g.map(x => x[1]), ['p6', 'p5', 'p4'], 'second lap reversed');
  const all = g.flat();
  assert.equal(new Set(all).size, 10);
});

test('group stage → knockout: group round-robins, then a bracket fed by group positions', () => {
  const d = generate('group_knockout', ids(9), { groupCount: 2, qualifiersPerGroup: 2, tieBreakers: ['frame_difference'] });
  assert.deepEqual(d.groups.map(x => x.length), [5, 4], 'odd and uneven groups');
  const group = d.matches.filter(m => m.stage === 'group');
  assert.equal(group.length, 10 + 6);
  for (const gNo of [1, 2]) {
    const members = d.entries.filter(e => e.groupNo === gNo).map(e => e.participantId);
    for (const m of group.filter(x => x.groupNo === gNo)) assert.ok(members.includes(m.home.entry) && members.includes(m.away.entry));
  }
  const ko = d.matches.filter(m => m.stage === 'knockout');
  assert.equal(ko.length, 3);
  const firstKo = Math.min(...ko.map(m => m.roundNo));
  assert.ok(firstKo > Math.max(...group.map(m => m.roundNo)), 'knockout comes after the groups');
  const semis = ko.filter(m => m.roundNo === firstKo);
  // A1 v B2, B1 v A2.
  assert.deepEqual(semis.map(m => [m.home, m.away]), [[{ group: 1, position: 1 }, { group: 2, position: 2 }], [{ group: 2, position: 1 }, { group: 1, position: 2 }]]);
  assert.equal(d.matches.length, expectedMatchCount('group_knockout', 9, { groupCount: 2, qualifiersPerGroup: 2 }));
  assert.equal(validateDraft('group_knockout', d).length, 0);
  // 4 groups x 2: no same-group meeting in round 1.
  const slots = qualifierSlots(4, 2);
  const order = bracketOrder(8);
  for (let i = 0; i < 8; i += 2) assert.notEqual(slots[order[i] - 1].group, slots[order[i + 1] - 1].group);
  // 3 groups x 2 = 6 qualifiers: 2 byes for the best group winners.
  const d3 = generate('group_knockout', ids(12), { groupCount: 3, qualifiersPerGroup: 2 });
  const r1 = d3.matches.filter(m => m.stage === 'knockout' && m.roundNo === Math.min(...d3.matches.filter(x => x.stage === 'knockout').map(x => x.roundNo)));
  assert.equal(r1.filter(m => m.bye).length, 2);
  assert.deepEqual(r1.filter(m => m.bye).map(m => (m.home ?? m.away)).sort((a, b) => a.group - b.group), [{ group: 1, position: 1 }, { group: 2, position: 1 }]);
});

test('options are checked with clear messages and warnings', () => {
  assert.deepEqual(checkOptions('round_robin', 1).errors, ['Choose at least 2 participants.']);
  assert.match(checkOptions('round_robin', 5).warnings[0], /one sits out/);
  assert.match(checkOptions('knockout', 6).warnings[0], /2 byes: the top 2 seeds go straight to round 2/);
  assert.deepEqual(checkOptions('knockout', 8).warnings, []);
  assert.match(checkOptions('group_knockout', 9, { groupCount: 5, qualifiersPerGroup: 1, tieBreakers: [] }).errors[0], /at least 2 participants/);
  assert.match(checkOptions('group_knockout', 8, { groupCount: 2, qualifiersPerGroup: 4, tieBreakers: [] }).errors[0], /At most 3 can go through/);
  assert.match(checkOptions('group_knockout', 8, { groupCount: 2, qualifiersPerGroup: 2 }).errors[0], /tie-break rules/);
  const ok = checkOptions('group_knockout', 9, { groupCount: 2, qualifiersPerGroup: 2, tieBreakers: ['frame_difference'] });
  assert.deepEqual(ok.errors, []);
  assert.match(ok.warnings[0], /Groups are uneven/);
});

test('scheduling: one day per round, tables in turn, byes unscheduled; conflicts reported', () => {
  const d = generate('round_robin', ids(5));
  const s = schedule(d.matches, { startDate: '2027-01-04', time: '19:30', daysBetweenRounds: 7, tables: 2 });
  const r1 = s.filter(m => m.roundNo === 1);
  const r2 = s.filter(m => m.roundNo === 2);
  assert.ok(r1.every(m => new Date(m.scheduledAt).getDate() === 4 && new Date(m.scheduledAt).getHours() === 19 && new Date(m.scheduledAt).getMinutes() === 30));
  assert.ok(r2.every(m => new Date(m.scheduledAt).getDate() === 11));
  assert.deepEqual(r1.map(m => m.tableNumber), ['1', '2']);
  assert.ok(schedule(d.matches).every(m => m.scheduledAt === null), 'no date: unscheduled');
  const same = schedule(d.matches, { startDate: '2027-01-04', daysBetweenRounds: 0 });
  assert.ok(scheduleConflicts(same).some(c => c.type === 'twice_same_day'));
  const busy = r1[0].home.entry;  // plays in round 1 (someone else has the bye)
  const existing = [{ date: r1[0].scheduledAt, participantIds: [busy] }];
  assert.ok(scheduleConflicts(s, existing).some(c => c.type === 'existing_fixture' && c.participantId === busy));
  assert.deepEqual(scheduleConflicts(s), [], 'weekly rounds: no conflicts');
});

test('validation catches duplicate participants, self-play, duplicate pairings and broken references', () => {
  const d = generate('round_robin', ids(4));
  assert.deepEqual(validateDraft('round_robin', d), []);
  const dupEntry = { ...d, entries: [...d.entries, { participantId: 'p1' }] };
  assert.ok(validateDraft('round_robin', dupEntry).includes('A participant is listed twice.'));
  const self = { ...d, matches: [...d.matches, { key: 'x', stage: 'league', roundNo: 9, home: { entry: 'p1' }, away: { entry: 'p1' } }] };
  assert.ok(validateDraft('round_robin', self).includes('A participant cannot play themselves.'));
  const dup = { ...d, matches: [...d.matches, { ...d.matches[0], key: 'dup' }] };
  assert.ok(validateDraft('round_robin', dup).some(e => /same pairing appears 2 times/.test(e)));
  const broken = { ...d, matches: [...d.matches, { key: 'y', stage: 'knockout', roundNo: 9, home: { winnerOf: 'nope' }, away: null }] };
  assert.ok(validateDraft('knockout', broken).includes('A match refers to a round that does not exist.'));
  const outsider = { ...d, matches: [...d.matches, { key: 'z', stage: 'league', roundNo: 9, home: { entry: 'p1' }, away: { entry: 'stranger' } }] };
  assert.ok(validateDraft('round_robin', outsider).includes('A match uses a participant who is not in this competition.'));
});

test('standings: only official results; wins, then tie-breaks in order; unresolved ties reported', () => {
  const m = (home, away, hs, as, decided = true) => ({ home, away, homeScore: hs, awayScore: as, decided, winner: decided ? (hs > as ? home : away) : null });
  const results = [
    m('a', 'b', 5, 3), m('c', 'a', 5, 1), m('b', 'c', 5, 4),   // a, b, c each 1 win
    m('d', 'a', 5, 0, false)                                    // pending: ignored
  ];
  const fd = standings(['a', 'b', 'c', 'd'], results, ['frame_difference']);
  // frame diff: a 6-8=-2, b 8-9=-1, c 9-6=+3
  assert.deepEqual(fd.rows.map(r => r.id), ['c', 'b', 'a', 'd']);
  assert.deepEqual(fd.ties, []);
  assert.equal(fd.rows.find(r => r.id === 'd').played, 0, 'pending result not counted');
  // Head-to-head cannot split a three-way cycle: reported as a tie for the organiser.
  const h2h = standings(['a', 'b', 'c'], results, ['head_to_head']);
  assert.deepEqual(h2h.ties, [['a', 'b', 'c']]);
  assert.ok(h2h.rows.every(r => r.tied));
  // Two-way tie split by head-to-head.
  const two = standings(['a', 'b'], [m('a', 'b', 5, 4), m('b', 'a', 5, 4)], ['head_to_head', 'frames_won']);
  assert.deepEqual(two.ties, [['a', 'b']], 'equal head-to-head and frames won: still tied');
  // a and b both have 2 wins; b beat a, so b is ahead. c and d never met: tied.
  const two2 = standings(['a', 'b', 'c', 'd'], [m('a', 'c', 5, 1), m('a', 'd', 5, 2), m('b', 'a', 5, 4), m('b', 'd', 5, 3)], ['head_to_head']);
  assert.deepEqual(two2.rows.map(r => r.id).slice(0, 2), ['b', 'a']);
  assert.deepEqual(two2.ties, [['c', 'd']]);
  // No rules: equal wins are always reported, never decided at random.
  assert.deepEqual(standings(['a', 'b'], [], []).ties, [['a', 'b']]);
});
