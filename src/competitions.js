// Fixture generation for competitions (migration 0017): round-robin, knockout
// and group stage → knockout. Pure functions shared by the generator UI and the
// tests. Nothing here writes to the database: drafts are saved and published
// through competition_save_draft / competition_publish, which re-validate.
//
// Draft shape (also what competition_save_draft accepts):
//   entries: [{ participantId, seed, groupNo }]
//   matches: [{ key, stage: 'league'|'group'|'knockout'|'third_place', groupNo, roundNo, slotNo, leg,
//               home: Side, away: Side, bye, scheduledAt, tableNumber }]
//   Side: { entry: participantId } | { winnerOf: key } | { loserOf: key } | { group, position } | null
// Results are never decided here: a fixture becomes official only when its
// result is approved through the existing results workflow.

export const FORMATS = {
  round_robin: { label: 'Round-robin', blurb: 'Everyone plays everyone, once or twice.' },
  knockout: { label: 'Knockout', blurb: 'Single elimination: win and you go through.' },
  group_knockout: { label: 'Groups → knockout', blurb: 'Round-robin groups, then the top players play a knockout.' }
};
export const TIE_BREAKERS = {
  frame_difference: 'Frame difference',
  frames_won: 'Frames won',
  head_to_head: 'Head-to-head'
};
// The existing League table orders by points, then frame difference.
export const DEFAULT_TIE_BREAKERS = ['frame_difference'];
export const LIMITS = { minParticipants: 2, maxParticipants: 128, maxGroups: 16, maxLegs: 2 };

const isPow2 = n => n > 0 && (n & (n - 1)) === 0;
export const nextPow2 = n => { let p = 1; while (p < n) p *= 2; return p; };

// Seed order of a bracket of `size` (a power of two): [1, size, …] so that
// seed 1 and seed 2 can only meet in the final.
export function bracketOrder(size) {
  if (!isPow2(size) || size < 2) throw new Error('Bracket size must be a power of two.');
  let order = [1, 2];
  while (order.length < size) {
    const m = order.length * 2 + 1;
    order = order.flatMap(s => [s, m - s]);
  }
  return order;
}

export function roundName(roundNo, totalRounds) {
  const left = totalRounds - roundNo;
  if (left === 0) return 'Final';
  if (left === 1) return 'Semi-finals';
  if (left === 2) return 'Quarter-finals';
  return `Round of ${2 ** (left + 1)}`;
}

// "Semi-final 1", "Final", "Third-place playoff" for a knockout slot, from
// matches shaped { stage, roundNo, slotNo } (round numbers may follow groups).
export function slotLabel(match, all) {
  if (match.stage === 'third_place') return 'Third-place playoff';
  if (match.stage !== 'knockout') return `Round ${match.roundNo} match ${match.slotNo}`;
  const ko = all.filter(m => m.stage === 'knockout');
  const first = Math.min(...ko.map(m => m.roundNo));
  const total = Math.max(...ko.map(m => m.roundNo)) - first + 1;
  const name = roundName(match.roundNo - first + 1, total);
  if (name === 'Final') return 'Final';
  const singular = name === 'Semi-finals' ? 'Semi-final' : name === 'Quarter-finals' ? 'Quarter-final' : name;
  return `${singular} ${match.slotNo}`;
}

let counter = 0;
const key = prefix => `${prefix}${++counter}`;
export const resetKeys = () => { counter = 0; };

// Circle method. Returns rounds of [home, away] pairs (null = bye), each pair
// exactly once per leg; the second leg swaps home and away.
export function roundRobinRounds(ids, legs = 1) {
  if (ids.length < 2) return [];
  const list = ids.length % 2 ? [...ids, null] : [...ids];
  const n = list.length;
  const rounds = [];
  let arr = [...list];
  for (let r = 0; r < n - 1; r++) {
    const pairs = [];
    for (let i = 0; i < n / 2; i++) {
      const a = arr[i];
      const b = arr[n - 1 - i];
      // Alternate home/away so nobody is always at home.
      pairs.push(i === 0 ? (r % 2 ? [b, a] : [a, b]) : (i % 2 ? [b, a] : [a, b]));
    }
    rounds.push(pairs);
    arr = [arr[0], arr[n - 1], ...arr.slice(1, n - 1)];
  }
  if (legs === 2) return [...rounds, ...rounds.map(pairs => pairs.map(([a, b]) => [b, a]))];
  return rounds;
}

function rrMatches(ids, { legs, stage, groupNo = null, roundOffset = 0 }) {
  const rounds = roundRobinRounds(ids, legs);
  const half = rounds.length / (legs === 2 ? 2 : 1);
  const matches = [];
  const byes = [];
  rounds.forEach((pairs, r) => {
    let slot = 0;
    for (const [a, b] of pairs) {
      if (a === null || b === null) { byes.push({ roundNo: r + 1 + roundOffset, groupNo, entry: a ?? b }); continue; }
      matches.push({ key: key('m'), stage, groupNo, roundNo: r + 1 + roundOffset, slotNo: ++slot, leg: legs === 2 && r >= half ? 2 : 1,
        home: { entry: a }, away: { entry: b }, bye: false });
    }
  });
  return { matches, byes };
}

// Snake distribution: seeds 1..G go to groups 1..G, then G..1, … so group
// strengths and sizes stay balanced (sizes differ by at most one).
export function distributeGroups(seededIds, groupCount) {
  const groups = Array.from({ length: groupCount }, () => []);
  seededIds.forEach((id, i) => {
    const lap = Math.floor(i / groupCount);
    const pos = i % groupCount;
    groups[lap % 2 ? groupCount - 1 - pos : pos].push(id);
  });
  return groups;
}

// Knockout bracket for `slots` (seed-ordered Sides). Round-1 matches against
// an empty slot are byes. Optional third-place playoff.
function knockoutMatches(slots, { thirdPlace = false, roundOffset = 0 }) {
  const size = nextPow2(slots.length);
  const order = bracketOrder(size);
  const totalRounds = Math.log2(size);
  const matches = [];
  let prev = [];
  for (let r = 1; r <= totalRounds; r++) {
    const round = [];
    const count = size / 2 ** r;
    for (let s = 0; s < count; s++) {
      let home;
      let away;
      if (r === 1) {
        home = slots[order[2 * s] - 1] ?? null;
        away = slots[order[2 * s + 1] - 1] ?? null;
      } else {
        home = { winnerOf: prev[2 * s].key };
        away = { winnerOf: prev[2 * s + 1].key };
      }
      const m = { key: key('k'), stage: 'knockout', groupNo: null, roundNo: r + roundOffset, slotNo: s + 1, leg: 1, home, away, bye: r === 1 && (!home || !away) };
      round.push(m);
      matches.push(m);
    }
    prev = round;
  }
  if (thirdPlace && totalRounds >= 2) {
    const semis = matches.filter(m => m.roundNo === totalRounds - 1 + roundOffset);
    matches.push({ key: key('k'), stage: 'third_place', groupNo: null, roundNo: totalRounds + roundOffset, slotNo: 2, leg: 1,
      home: { loserOf: semis[0].key }, away: { loserOf: semis[1].key }, bye: false });
  }
  return { matches, totalRounds, size };
}

// Group qualifiers in bracket seed order: all group winners (by group), then
// all runners-up, … This keeps players from the same group apart early.
export function qualifierSlots(groupCount, qualifiersPerGroup) {
  const slots = [];
  for (let p = 1; p <= qualifiersPerGroup; p++) for (let g = 1; g <= groupCount; g++) slots.push({ group: g, position: p });
  return slots;
}

// Builds a complete draft for one of the three formats.
// participants: ids in seed order (seed 1 first).
export function generate(format, participants, options = {}) {
  resetKeys();
  const ids = [...participants];
  const legs = options.legs === 2 ? 2 : 1;
  if (format === 'round_robin') {
    const { matches, byes } = rrMatches(ids, { legs, stage: 'league' });
    return { entries: ids.map((id, i) => ({ participantId: id, seed: i + 1, groupNo: null })), matches, byes };
  }
  if (format === 'knockout') {
    const { matches, totalRounds, size } = knockoutMatches(ids.map(id => ({ entry: id })), { thirdPlace: !!options.thirdPlace });
    return { entries: ids.map((id, i) => ({ participantId: id, seed: i + 1, groupNo: null })), matches, byes: [], totalRounds, bracketSize: size };
  }
  if (format === 'group_knockout') {
    const groupCount = options.groupCount;
    const groups = distributeGroups(ids, groupCount);
    const entries = [];
    const matches = [];
    const byes = [];
    let groupRounds = 0;
    groups.forEach((g, gi) => {
      g.forEach(id => entries.push({ participantId: id, seed: ids.indexOf(id) + 1, groupNo: gi + 1 }));
      const res = rrMatches(g, { legs, stage: 'group', groupNo: gi + 1 });
      matches.push(...res.matches);
      byes.push(...res.byes);
      groupRounds = Math.max(groupRounds, ...res.matches.map(m => m.roundNo), ...res.byes.map(b => b.roundNo), 0);
    });
    const ko = knockoutMatches(qualifierSlots(groupCount, options.qualifiersPerGroup), { thirdPlace: !!options.thirdPlace, roundOffset: groupRounds });
    return { entries, matches: [...matches, ...ko.matches], byes, groups, groupRounds, totalRounds: ko.totalRounds, bracketSize: ko.size };
  }
  throw new Error('Unknown format.');
}

// Problems that block saving, and warnings the organiser should see.
export function checkOptions(format, count, options = {}) {
  const errors = [];
  const warnings = [];
  if (count < LIMITS.minParticipants) errors.push('Choose at least 2 participants.');
  if (count > LIMITS.maxParticipants) errors.push(`Choose at most ${LIMITS.maxParticipants} participants.`);
  if (format === 'round_robin') {
    if (count % 2) warnings.push(`With ${count} participants, one sits out (has a bye) in each round.`);
  }
  if (format === 'knockout' && count >= 2) {
    const size = nextPow2(count);
    if (size !== count) warnings.push(`${size - count} bye${size - count === 1 ? '' : 's'}: the top ${size - count} seed${size - count === 1 ? ' goes' : 's go'} straight to round 2.`);
  }
  if (format === 'group_knockout') {
    const g = Number(options.groupCount);
    const q = Number(options.qualifiersPerGroup);
    if (!Number.isInteger(g) || g < 2 || g > LIMITS.maxGroups) errors.push(`Choose between 2 and ${LIMITS.maxGroups} groups.`);
    else if (count < g * 2) errors.push('Each group needs at least 2 participants.');
    else {
      const smallest = Math.floor(count / g);
      if (!Number.isInteger(q) || q < 1) errors.push('Choose how many go through from each group.');
      else if (q >= smallest) errors.push(`At most ${smallest - 1} can go through from each group (the smallest group has ${smallest}).`);
      else {
        if (count % g) warnings.push(`Groups are uneven: ${count % g} group${count % g === 1 ? ' has' : 's have'} ${smallest + 1}, the rest ${smallest}.`);
        const size = nextPow2(g * q);
        if (size !== g * q) warnings.push(`${size - g * q} knockout bye${size - g * q === 1 ? '' : 's'} for the best group winners.`);
      }
    }
    if (!Array.isArray(options.tieBreakers)) errors.push('Choose the tie-break rules for the group tables.');
  }
  return { errors, warnings };
}

export function expectedMatchCount(format, count, options = {}) {
  const legs = options.legs === 2 ? 2 : 1;
  const rr = n => (n * (n - 1)) / 2 * legs;
  if (format === 'round_robin') return rr(count);
  if (format === 'knockout') return count - 1 + (options.thirdPlace && count >= 4 ? 1 : 0);
  if (format === 'group_knockout') {
    const groups = distributeGroups(Array.from({ length: count }, (_, i) => i), options.groupCount);
    const q = options.groupCount * options.qualifiersPerGroup;
    return groups.reduce((s, g) => s + rr(g.length), 0) + q - 1 + (options.thirdPlace && q >= 4 ? 1 : 0);
  }
  return 0;
}

// Dates and tables: each round on its own day (start + (round-1) × interval),
// tables used in turn within a round. Returns a new match list.
export function schedule(matches, { startDate = '', time = '19:00', daysBetweenRounds = 7, tables = 1 } = {}) {
  if (!startDate) return matches.map(m => ({ ...m, scheduledAt: null, tableNumber: null }));
  const [h, min] = String(time || '19:00').split(':').map(Number);
  const tablesCount = Math.max(1, Number(tables) || 1);
  const perRound = new Map();
  return matches.map(m => {
    const d = new Date(`${startDate}T00:00:00`);
    d.setDate(d.getDate() + (m.roundNo - 1) * Math.max(0, Number(daysBetweenRounds) || 0));
    d.setHours(h || 0, min || 0, 0, 0);
    const n = perRound.get(m.roundNo) ?? 0;
    if (!m.bye) perRound.set(m.roundNo, n + 1);
    return { ...m, scheduledAt: m.bye ? null : d.toISOString(), tableNumber: m.bye ? null : String((n % tablesCount) + 1) };
  });
}

// A participant playing twice on the same day, or on a day they already have
// another fixture in this league.
export function scheduleConflicts(matches, existing = []) {
  const out = [];
  const day = iso => (iso ? iso.slice(0, 10) : null);
  const seen = new Map();
  for (const m of matches) {
    if (m.bye || !m.scheduledAt) continue;
    for (const side of [m.home, m.away]) {
      if (!side?.entry) continue;
      const k = `${side.entry}|${day(m.scheduledAt)}`;
      if (seen.has(k) && seen.get(k) !== m.key) out.push({ type: 'twice_same_day', participantId: side.entry, day: day(m.scheduledAt) });
      seen.set(k, m.key);
      if (existing.some(e => day(e.date) === day(m.scheduledAt) && e.participantIds.includes(side.entry))) {
        out.push({ type: 'existing_fixture', participantId: side.entry, day: day(m.scheduledAt) });
      }
    }
  }
  return out;
}

// Structural checks shared with the database's own validation.
export function validateDraft(format, draft) {
  const errors = [];
  const ids = new Set(draft.entries.map(e => e.participantId));
  if (ids.size !== draft.entries.length) errors.push('A participant is listed twice.');
  const keys = new Set();
  const pairCount = new Map();
  for (const m of draft.matches) {
    if (keys.has(m.key)) errors.push('Duplicate match key.');
    keys.add(m.key);
    const h = m.home?.entry;
    const a = m.away?.entry;
    for (const e of [h, a]) if (e && !ids.has(e)) errors.push('A match uses a participant who is not in this competition.');
    if (h && a && h === a) errors.push('A participant cannot play themselves.');
    if (h && a && (m.stage === 'league' || m.stage === 'group')) {
      const p = [h, a].sort().join('|');
      pairCount.set(p, (pairCount.get(p) ?? 0) + 1);
    }
    for (const s of [m.home, m.away]) {
      const ref = s?.winnerOf ?? s?.loserOf;
      if (ref && !draft.matches.some(x => x.key === ref)) errors.push('A match refers to a round that does not exist.');
    }
  }
  const legs = Math.max(1, ...draft.matches.map(m => m.leg || 1));
  for (const [p, n] of pairCount) if (n > legs) errors.push(`The same pairing appears ${n} times (${p.replace('|', ' v ')}).`);
  if (format !== 'knockout' && format !== 'group_knockout' && draft.matches.some(m => m.stage === 'knockout')) errors.push('Knockout matches in a round-robin.');
  return [...new Set(errors)];
}

// ---------------------------------------------------------------------------
// Standings (display, and the order an organiser confirms for qualification).
// Only OFFICIAL results count: a match is decided only when its fixture's
// result was approved (finished). Ranked by wins, then the organiser's
// tie-break rules in order. Ties the rules cannot separate are reported and
// must be resolved by the organiser (never at random).
// matches: [{ home, away, decided, homeScore, awayScore, winner }] (entries as ids)
// ---------------------------------------------------------------------------
export function standings(entryIds, matches, tieBreakers = DEFAULT_TIE_BREAKERS) {
  const rows = new Map(entryIds.map(id => [id, { id, played: 0, wins: 0, losses: 0, framesFor: 0, framesAgainst: 0 }]));
  const official = matches.filter(m => m.decided && rows.has(m.home) && rows.has(m.away));
  for (const m of official) {
    const h = rows.get(m.home);
    const a = rows.get(m.away);
    h.played++; a.played++;
    h.framesFor += m.homeScore; h.framesAgainst += m.awayScore;
    a.framesFor += m.awayScore; a.framesAgainst += m.homeScore;
    if (m.winner === m.home) { h.wins++; a.losses++; } else if (m.winner === m.away) { a.wins++; h.losses++; }
  }
  const list = [...rows.values()].map(r => ({ ...r, frameDifference: r.framesFor - r.framesAgainst }));
  const h2hWins = (id, among) => official.filter(m => among.includes(m.home) && among.includes(m.away) && m.winner === id).length;
  // Sort a block of equal entries by the rules from index i on.
  const resolve = (block, i) => {
    if (block.length < 2 || i >= tieBreakers.length) return block.length < 2 ? [block] : [block];
    const rule = tieBreakers[i];
    const score = r => (rule === 'frame_difference' ? r.frameDifference : rule === 'frames_won' ? r.framesFor : h2hWins(r.id, block.map(x => x.id)));
    const sorted = [...block].sort((x, y) => score(y) - score(x));
    const out = [];
    let cur = [sorted[0]];
    for (const r of sorted.slice(1)) {
      if (score(r) === score(cur[0])) cur.push(r); else { out.push(...resolve(cur, i + 1)); cur = [r]; }
    }
    out.push(...resolve(cur, i + 1));
    return out;
  };
  const byWins = [...list].sort((x, y) => y.wins - x.wins);
  const blocks = [];
  let cur = [byWins[0]].filter(Boolean);
  for (const r of byWins.slice(1)) {
    if (r.wins === cur[0].wins) cur.push(r); else { blocks.push(...resolve(cur, 0)); cur = [r]; }
  }
  if (cur.length) blocks.push(...resolve(cur, 0));
  const ordered = [];
  const ties = [];
  for (const b of blocks) {
    if (b.length > 1) ties.push(b.map(r => r.id));
    for (const r of b) ordered.push({ ...r, position: ordered.length + 1, tied: b.length > 1 });
  }
  return { rows: ordered, ties };
}
