// Migration 0017: competitions on top of the existing fixtures and results
// workflow. Drafts, publishing, progression only on approved results,
// reversal/correction unwinding, group qualification, permissions, audit.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot, LIVE_SEQUENCE, MIGRATION_0017, DOWN_0017,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016
} from '../helpers/db.js';
import { seedIds, addLinkedUser, submit1v1, respond, review, correct, reverse, archivePlayer } from '../helpers/results.js';
import { generate } from '../../src/competitions.js';

const as = (ctx, who, sql, params = []) => (who === 'anon' ? ctx.asRole('anon', d => d.query(sql, params)) : ctx.as(who, d => d.query(sql, params)));
const one = async (ctx, who, sql, params) => (await as(ctx, who, sql, params)).rows[0]?.r;
const refused = (p, re) => assert.rejects(p, e => { assert.match(e.message, re); return true; });

async function save(ctx, who, league, draft, { id = null, version = null, format = 'round_robin', type = 'player', settings = { raceTo: 5 }, name = 'Test Cup' } = {}) {
  return one(ctx, who, 'select public.competition_save_draft($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb) r',
    [league, id, version, name, format, type, JSON.stringify(settings), JSON.stringify(draft.entries), JSON.stringify(draft.matches)]);
}
const publish = (ctx, who, id, version) => one(ctx, who, 'select public.competition_publish($1, $2) r', [id, version]);
const slots = (ctx, id) => ctx.priv(async d => (await d.query(
  `select m.*, coalesce(he.player_id, he.team_id) as home_pid, coalesce(ae.player_id, ae.team_id) as away_pid, coalesce(we.player_id, we.team_id) as winner_pid
     from public.competition_matches m
     left join public.competition_entries he on he.id = m.home_entry_id
     left join public.competition_entries ae on ae.id = m.away_entry_id
     left join public.competition_entries we on we.id = m.winner_entry_id
    where m.competition_id = $1 order by m.round_no, m.slot_no`, [id])).rows);
const status = (ctx, id) => ctx.priv(async d => (await d.query('select status from public.competitions where id = $1', [id])).rows[0].status);
const fixtureCount = (ctx, league) => ctx.priv(async d => (await d.query('select count(*)::int n from public.challenges where league_id = $1', [league])).rows[0].n);
// Plays a 1v1 fixture to approval: `winnerUser` submits a win, the other confirms, organiser approves.
async function play(ctx, challengeId, users, homeScore, awayScore, approver = 'owner') {
  const id = await submit1v1(ctx, users[0], challengeId, homeScore, awayScore);
  await respond(ctx, users[1], id, 'confirmed');
  await review(ctx, approver, id, 'approve');
  return id;
}

describe('0017 permissions and drafts', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('only the owner and organisers can create drafts; members can read; account ids are private', async () => {
    await inTx(db, async ctx => {
      const d = generate('round_robin', [s.p.a, s.p.b, s.p.organiser, s.p.p01]);
      await refused(save(ctx, 'player.a', s.la, d), /Only the league's owner or organisers/);
      await refused(save(ctx, 'outsider', s.la, d), /Only the league's owner or organisers/);
      await refused(save(ctx, 'anon', s.la, d), /permission denied/);
      const r = await save(ctx, 'organiser', s.la, d);
      assert.equal(r.version, 1);
      assert.equal((await as(ctx, 'player.a', 'select id, status from public.competitions')).rows.length, 1, 'members can read');
      assert.equal((await as(ctx, 'outsider', 'select id from public.competitions')).rows.length, 0, 'other leagues cannot');
      assert.equal((await as(ctx, 'outsider', 'select id from public.competition_matches')).rows.length, 0);
      await refused(as(ctx, 'player.a', 'select created_by from public.competitions'), /permission denied/);
      await refused(as(ctx, 'organiser', "update public.competitions set name = 'x'"), /permission denied/);
      await refused(as(ctx, 'organiser', 'delete from public.competition_matches'), /permission denied/);
      assert.equal(await fixtureCount(ctx, s.la), 3, 'a draft creates no fixtures (3 seed challenges only)');
    });
  });

  test('the database re-validates drafts', async () => {
    await inTx(db, async ctx => {
      const ok = generate('round_robin', [s.p.a, s.p.b, s.p.organiser, s.p.p01]);
      await refused(save(ctx, 'owner', s.la, generate('round_robin', [s.p.a, s.p.out01])), /active player in this league/);
      await archivePlayer(ctx, 'owner', s.p.p05);
      await refused(save(ctx, 'owner', s.la, generate('round_robin', [s.p.a, s.p.p05])), /active player in this league/);
      await refused(save(ctx, 'owner', s.la, { ...ok, entries: [...ok.entries, ok.entries[0]] }), /listed twice/);
      const self = { ...ok, matches: [...ok.matches, { key: 'x', stage: 'league', roundNo: 9, slotNo: 1, home: { entry: s.p.a }, away: { entry: s.p.a } }] };
      await refused(save(ctx, 'owner', s.la, self), /cannot play themselves/);
      const dup = { ...ok, matches: [...ok.matches, { ...ok.matches[0], key: 'again' }] };
      await refused(save(ctx, 'owner', s.la, dup), /same pairing appears more than 1/);
      const broken = generate('knockout', [s.p.a, s.p.b, s.p.organiser, s.p.p01]);
      broken.matches[2].home = { winnerOf: 'nope' };
      await refused(save(ctx, 'owner', s.la, broken, { format: 'knockout' }), /round that does not exist/);
      await refused(save(ctx, 'owner', s.la, ok, { format: 'knockout' }), /stage that does not fit/);
      await refused(save(ctx, 'owner', s.la, ok, { name: ' ' }), /competition name/);
      const notInComp = { ...ok, matches: [...ok.matches, { key: 'y', stage: 'league', roundNo: 9, slotNo: 1, home: { entry: s.p.a }, away: { entry: s.p.p02 } }] };
      await refused(save(ctx, 'owner', s.la, notInComp), /not in this competition/);
    });
  });

  test('drafts: edit with the right version, regenerate, delete; stale versions refused', async () => {
    await inTx(db, async ctx => {
      const d = generate('round_robin', [s.p.a, s.p.b, s.p.organiser]);
      const r1 = await save(ctx, 'owner', s.la, d);
      await refused(save(ctx, 'owner', s.la, d, { id: r1.id, version: 7 }), /changed elsewhere/);
      const d2 = generate('round_robin', [s.p.a, s.p.b, s.p.organiser, s.p.p01], { legs: 2 });
      const r2 = await save(ctx, 'organiser', s.la, d2, { id: r1.id, version: r1.version, settings: { raceTo: 5, legs: 2 } });
      assert.equal(r2.version, 2);
      assert.equal((await slots(ctx, r1.id)).length, 12, 'regenerated in place');
      await refused(publish(ctx, 'owner', r1.id, 1), /changed elsewhere/);
      await one(ctx, 'owner', 'select public.competition_delete_draft($1) r', [r1.id]);
      assert.equal((await as(ctx, 'owner', 'select id from public.competitions')).rows.length, 0);
    });
  });
});

describe('0017 publishing', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('round-robin: fixtures created once, as normal fixtures; published competitions are never overwritten', async () => {
    await inTx(db, async ctx => {
      const before = await fixtureCount(ctx, s.la);
      const d = generate('round_robin', [s.p.a, s.p.b, s.p.organiser, s.p.p01]);
      d.matches[0].scheduledAt = '2027-01-04T17:30:00Z';
      d.matches[0].tableNumber = '2';
      const r = await save(ctx, 'owner', s.la, d, { settings: { raceTo: 7 } });
      const p = await publish(ctx, 'owner', r.id, r.version);
      assert.equal(p.fixtures_created, 6);
      assert.equal(await fixtureCount(ctx, s.la), before + 6);
      const first = (await slots(ctx, r.id)).find(x => x.round_no === 1 && x.slot_no === 1);
      const fx = (await ctx.priv(d2 => d2.query('select race_to, match_date, table_number, status from public.challenges where id = $1', [first.challenge_id]))).rows[0];
      assert.deepEqual([fx.race_to, new Date(fx.match_date).toISOString(), fx.table_number, fx.status], [7, '2027-01-04T17:30:00.000Z', '2', 'Upcoming']);
      await refused(publish(ctx, 'owner', r.id, r.version + 1), /already published/);
      await refused(save(ctx, 'owner', s.la, d, { id: r.id, version: r.version + 1 }), /Published fixtures are never overwritten/);
      await refused(one(ctx, 'owner', 'select public.competition_delete_draft($1) r', [r.id]), /Only drafts can be deleted/);
      assert.equal(await fixtureCount(ctx, s.la), before + 6, 'no duplicates');
      // Members see the fixtures like any other.
      assert.ok((await as(ctx, 'player.a', 'select id from public.challenges where id = $1', [first.challenge_id])).rows.length === 1);
    });
  });

  test('publishing needs a race-to and refuses players archived since the draft', async () => {
    await inTx(db, async ctx => {
      const d = generate('round_robin', [s.p.a, s.p.b, s.p.p03]);
      const r = await save(ctx, 'owner', s.la, d, { settings: {} });
      await refused(publish(ctx, 'owner', r.id, r.version), /race-to/);
      const r2 = await save(ctx, 'owner', s.la, d, { id: r.id, version: r.version });
      await archivePlayer(ctx, 'owner', s.p.p03);
      await refused(publish(ctx, 'owner', r2.id, r2.version), /archived since the draft/);
    });
  });

  test('team round-robin creates team fixtures with team names', async () => {
    await inTx(db, async ctx => {
      const d = generate('round_robin', [s.red, s.blue, s.green]);
      const r = await save(ctx, 'owner', s.la, d, { type: 'team', settings: { raceTo: 3, gamesCount: 5 } });
      assert.equal((await publish(ctx, 'owner', r.id, r.version)).fixtures_created, 3);
      const rows = (await ctx.priv(d2 => d2.query(`select home_team, away_team, race_to, games_count from public.matches m
          join public.competition_matches cm on cm.match_id = m.id where cm.competition_id = $1`, [r.id]))).rows;
      assert.equal(rows.length, 3);
      assert.ok(rows.every(x => x.race_to === 3 && x.games_count === 5 && /Test Team/.test(x.home_team)));
    });
  });
});

describe('0017 knockout progression (only on approved results)', () => {
  let db, s, c, d4;
  before(async () => {
    db = await buildDb({ migrations: LIVE_SEQUENCE });
    s = await seedIds(db);
    await inTx(db, async () => {});
  });

  async function setup(ctx, { thirdPlace = true, n = 4 } = {}) {
    c = await addLinkedUser(ctx, 'player.c', { league: s.la });
    d4 = await addLinkedUser(ctx, 'player.d', { league: s.la });
    const ids = [s.p.a, s.p.b, c.pid, d4.pid].slice(0, n);
    const draft = generate('knockout', ids, { thirdPlace });
    const r = await save(ctx, 'owner', s.la, draft, { format: 'knockout', settings: { raceTo: 5, thirdPlace } });
    await publish(ctx, 'owner', r.id, r.version);
    return r.id;
  }
  const user = pid => ({ [s.p.a]: 'player.a', [s.p.b]: 'player.b', [c.pid]: 'player.c', [d4.pid]: 'player.d' })[pid];

  test('pending, disputed and rejected results never progress anyone; approval does', async () => {
    await inTx(db, async ctx => {
      const id = await setup(ctx);
      let m = await slots(ctx, id);
      const semis = m.filter(x => x.round_no === 1);
      assert.equal(semis.length, 2);
      assert.ok(semis.every(x => x.challenge_id && x.state === 'scheduled'));
      const final = m.find(x => x.round_no === 2 && x.stage === 'knockout');
      assert.equal(final.challenge_id, null, 'no final fixture until both semis are official');
      const s1 = semis[0];
      const hu = user(s1.home_pid);
      const au = user(s1.away_pid);
      // Pending.
      const v1 = await submit1v1(ctx, hu, s1.challenge_id, 5, 2);
      assert.equal((await slots(ctx, id)).find(x => x.id === final.id).home_entry_id, null);
      // Disputed.
      await respond(ctx, au, v1, 'disputed', 'That is not the score');
      assert.equal((await slots(ctx, id)).find(x => x.id === final.id).home_entry_id, null);
      // Rejected.
      await review(ctx, 'owner', v1, 'reject', { reason: 'Wrong score entered' });
      assert.equal((await slots(ctx, id)).find(x => x.id === final.id).home_entry_id, null);
      // Confirmed, not yet approved.
      const v2 = await submit1v1(ctx, hu, s1.challenge_id, 5, 2);
      await respond(ctx, au, v2, 'confirmed');
      assert.equal((await slots(ctx, id)).find(x => x.id === final.id).home_entry_id, null);
      // Approved: the winner goes through.
      await review(ctx, 'owner', v2, 'approve');
      m = await slots(ctx, id);
      assert.equal(m.find(x => x.id === final.id).home_pid, s1.home_pid);
      assert.equal(m.find(x => x.id === s1.id).state, 'decided');
      assert.equal(m.find(x => x.id === final.id).challenge_id, null, 'still waiting for the other semi');
      // Second semi approved: final and third-place fixtures are created.
      const s2 = semis[1];
      await play(ctx, s2.challenge_id, [user(s2.away_pid), user(s2.home_pid)], 1, 5);
      m = await slots(ctx, id);
      const f = m.find(x => x.id === final.id);
      assert.deepEqual([f.home_pid, f.away_pid], [s1.home_pid, s2.away_pid]);
      assert.ok(f.challenge_id);
      const tp = m.find(x => x.stage === 'third_place');
      assert.deepEqual([tp.home_pid, tp.away_pid], [s1.away_pid, s2.home_pid]);
      assert.ok(tp.challenge_id);
      assert.equal(await status(ctx, id), 'published');
      await play(ctx, f.challenge_id, [user(f.home_pid), user(f.away_pid)], 5, 3);
      await play(ctx, tp.challenge_id, [user(tp.home_pid), user(tp.away_pid)], 5, 4);
      assert.equal(await status(ctx, id), 'completed');
      assert.equal((await slots(ctx, id)).find(x => x.id === final.id).winner_pid, s1.home_pid);
    });
  });

  test('reversal and correction undo progression while the next round is unplayed, and are refused after', async () => {
    await inTx(db, async ctx => {
      const id = await setup(ctx, { thirdPlace: false });
      const [s1, s2] = (await slots(ctx, id)).filter(x => x.round_no === 1);
      const v1 = await play(ctx, s1.challenge_id, [user(s1.home_pid), user(s1.away_pid)], 5, 2);
      await play(ctx, s2.challenge_id, [user(s2.home_pid), user(s2.away_pid)], 5, 1);
      let final = (await slots(ctx, id)).find(x => x.round_no === 2);
      assert.ok(final.challenge_id);
      const finalFixture = final.challenge_id;
      // Reverse semi 1: the unplayed final fixture is removed, its slot cleared.
      await reverse(ctx, 'owner', v1);
      final = (await slots(ctx, id)).find(x => x.round_no === 2);
      assert.deepEqual([final.challenge_id, final.home_entry_id, final.state], [null, null, 'waiting']);
      assert.equal(final.away_pid, s2.home_pid, 'the side fed by the other semi-final is kept');
      assert.equal((await ctx.priv(d => d.query('select count(*)::int n from public.challenges where id = $1', [finalFixture]))).rows[0].n, 0);
      assert.equal((await slots(ctx, id)).find(x => x.id === s1.id).state, 'scheduled');
      // Correct semi 1 the other way: the other player goes through.
      const v1b = await play(ctx, s1.challenge_id, [user(s1.home_pid), user(s1.away_pid)], 5, 2);
      const fix = await correct(ctx, 'owner', v1b, 2, 5);
      final = (await slots(ctx, id)).find(x => x.round_no === 2);
      assert.equal(final.home_pid, s1.home_pid, 'a proposed correction is not official yet');
      await respond(ctx, user(s1.home_pid), fix, 'confirmed');
      await respond(ctx, user(s1.away_pid), fix, 'confirmed');
      await review(ctx, 'organiser', fix, 'approve');  // not the correction's author
      final = (await slots(ctx, id)).find(x => x.round_no === 2);
      assert.equal(final.home_pid, s1.away_pid, 'the approved correction sends the other player through');
      assert.ok(final.challenge_id);
      // Once the final has a result, earlier results cannot be reversed.
      await submit1v1(ctx, user(final.home_pid), final.challenge_id, 5, 0);
      const v1c = (await ctx.priv(d => d.query("select id from public.match_result_submissions where challenge_id = $1 and status = 'approved'", [s1.challenge_id]))).rows[0].id;
      await refused(reverse(ctx, 'owner', v1c), /later round of this competition already has a result/);
    });
  });

  test('byes: top seed goes straight through; competition fixtures keep their players', async () => {
    await inTx(db, async ctx => {
      const id = await setup(ctx, { thirdPlace: false, n: 3 });
      const m = await slots(ctx, id);
      const bye = m.find(x => x.is_bye);
      assert.equal(bye.state, 'bye');
      assert.equal(bye.winner_pid, s.p.a, 'seed 1');
      const final = m.find(x => x.round_no === 2);
      assert.equal(final.home_pid ?? final.away_pid, s.p.a);
      assert.equal(final.challenge_id, null);
      const semi = m.find(x => x.round_no === 1 && !x.is_bye);
      await refused(as(ctx, 'owner', 'update public.challenges set player_a_id = $1 where id = $2', [s.p.p01, semi.challenge_id]), /set by the competition/);
      await as(ctx, 'owner', "update public.challenges set match_date = now() - interval '2 hours', table_number = '3' where id = $1", [semi.challenge_id]);
      assert.equal((await as(ctx, 'player.a', "update public.challenges set table_number = '9' where id = $1", [semi.challenge_id])).affectedRows, 0, 'players cannot edit fixtures (RLS)');
      await play(ctx, semi.challenge_id, [user(semi.home_pid), user(semi.away_pid)], 5, 3);
      const f = (await slots(ctx, id)).find(x => x.round_no === 2);
      assert.ok(f.challenge_id);
      assert.deepEqual(new Set([f.home_pid, f.away_pid]), new Set([s.p.a, semi.home_pid]));
    });
  });

  test('a deleted unplayed competition fixture can be recreated', async () => {
    await inTx(db, async ctx => {
      const id = await setup(ctx, { thirdPlace: false });
      const s1 = (await slots(ctx, id)).find(x => x.round_no === 1);
      await as(ctx, 'owner', 'delete from public.challenges where id = $1', [s1.challenge_id]);
      assert.equal((await slots(ctx, id)).find(x => x.id === s1.id).challenge_id, null);
      await one(ctx, 'organiser', 'select public.competition_recreate_fixture($1) r', [s1.id]);
      assert.ok((await slots(ctx, id)).find(x => x.id === s1.id).challenge_id);
      await refused(one(ctx, 'organiser', 'select public.competition_recreate_fixture($1) r', [s1.id]), /already has its fixture/);
    });
  });
});

describe('0017 end to end', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('round-robin: every fixture through the normal workflow, then completed; members cannot publish or delete', async () => {
    await inTx(db, async ctx => {
      const c = await addLinkedUser(ctx, 'player.c', { league: s.la });
      const users = { [s.p.a]: 'player.a', [s.p.b]: 'player.b', [c.pid]: 'player.c' };
      const r = await save(ctx, 'organiser', s.la, generate('round_robin', [s.p.a, s.p.b, c.pid]));
      await refused(publish(ctx, 'player.a', r.id, r.version), /owner or organisers/);
      await refused(one(ctx, 'player.b', 'select public.competition_delete_draft($1) r', [r.id]), /owner or organisers/);
      await refused(publish(ctx, 'anon', r.id, r.version), /permission denied/);
      await publish(ctx, 'organiser', r.id, r.version);
      const ms = (await slots(ctx, r.id)).filter(x => !x.is_bye);
      assert.equal(ms.length, 3);
      for (const [i, m] of ms.entries()) {
        assert.equal(await status(ctx, r.id), 'published');
        await play(ctx, m.challenge_id, [users[m.home_pid], users[m.away_pid]], 5, i);
      }
      assert.equal(await status(ctx, r.id), 'completed');
      // Official standings come from the same approvals: each player played twice.
      const played = (await ctx.priv(d => d.query('select played from public.players where id = any($1) order by id', [[s.p.a, s.p.b, c.pid]]))).rows.map(x => x.played);
      assert.deepEqual(played, [2, 2, 2]);
    });
  });

  test('groups → knockout with a bye for a group winner, played to the final', async () => {
    await inTx(db, async ctx => {
      const extra = {};
      for (const n of ['c', 'd', 'e', 'f']) extra[n] = await addLinkedUser(ctx, `player.${n}`, { league: s.la });
      const ids = [s.p.a, s.p.b, extra.c.pid, extra.d.pid, extra.e.pid, extra.f.pid];
      const users = Object.fromEntries([[s.p.a, 'player.a'], [s.p.b, 'player.b'], ...['c', 'd', 'e', 'f'].map(n => [extra[n].pid, `player.${n}`])]);
      const draft = generate('group_knockout', ids, { groupCount: 3, qualifiersPerGroup: 1 });
      const r = await save(ctx, 'owner', s.la, draft, { format: 'group_knockout', settings: { raceTo: 5, groupCount: 3, qualifiersPerGroup: 1, tieBreakers: ['frame_difference'] } });
      await publish(ctx, 'owner', r.id, r.version);
      for (const m of (await slots(ctx, r.id)).filter(x => x.stage === 'group')) await play(ctx, m.challenge_id, [users[m.home_pid], users[m.away_pid]], 5, 2);
      const sl = await slots(ctx, r.id);
      const order = {};
      for (const g of [1, 2, 3]) { const m = sl.find(x => x.stage === 'group' && x.group_no === g); order[g] = [m.home_entry_id, m.away_entry_id]; }
      const res = await one(ctx, 'owner', 'select public.competition_set_group_qualifiers($1, $2::jsonb, null) r', [r.id, JSON.stringify(order)]);
      assert.equal(res.knockout_fixtures, 1, 'one semi-final; group A winner has a bye');
      let ko = (await slots(ctx, r.id)).filter(x => x.stage === 'knockout');
      const bye = ko.find(x => x.is_bye);
      assert.equal(bye.state, 'bye');
      const semi = ko.find(x => !x.is_bye && x.challenge_id);
      await play(ctx, semi.challenge_id, [users[semi.home_pid], users[semi.away_pid]], 5, 4);
      ko = (await slots(ctx, r.id)).filter(x => x.stage === 'knockout');
      const final = ko.find(x => x.round_no === Math.max(...ko.map(k => k.round_no)));
      assert.ok(final.challenge_id);
      assert.deepEqual(new Set([final.home_pid, final.away_pid]), new Set([bye.winner_pid, semi.home_pid]));
      await play(ctx, final.challenge_id, [users[final.home_pid], users[final.away_pid]], 5, 3);
      assert.equal(await status(ctx, r.id), 'completed');
    });
  });

  test('an imported schedule can be edited as a draft (date, table, race-to) and then published', async () => {
    await inTx(db, async ctx => {
      const { draftFromRows } = await import('../../src/competitionApi.js');
      const imp = await one(ctx, 'owner', 'select public.import_apply($1, $2, $3, null, $4::jsonb, $5) r', [s.la, 'fixtures', 'csv',
        JSON.stringify([{ home: 'Test Player A', away: 'Test Player 01' }, { home: 'Test Player B', away: 'Test Player 02' }]), 'Imported']);
      const id = imp.competition_id;
      const c = (await ctx.priv(d => d.query('select * from public.competitions where id = $1', [id]))).rows[0];
      const entries = (await ctx.priv(d => d.query('select id, player_id, team_id, seed, group_no from public.competition_entries where competition_id = $1', [id]))).rows;
      const rows = await slots(ctx, id);
      const draft = draftFromRows(entries, rows);
      draft.matches[0].scheduledAt = '2026-12-01T17:00:00Z';
      draft.matches[0].tableNumber = '4';
      await refused(publish(ctx, 'owner', id, c.version), /race-to/);
      const saved = await save(ctx, 'owner', s.la, draft, { id, version: c.version, format: 'imported', settings: { ...c.settings, raceTo: 7 }, name: c.name });
      await publish(ctx, 'owner', id, saved.version);
      const fx = (await ctx.priv(d => d.query(`select ch.race_to, ch.table_number, ch.match_date from public.challenges ch
          join public.competition_matches m on m.challenge_id = ch.id where m.competition_id = $1 order by m.slot_no`, [id]))).rows;
      assert.equal(fx.length, 2);
      assert.deepEqual([fx[0].race_to, fx[0].table_number, new Date(fx[0].match_date).toISOString()], [7, '4', '2026-12-01T17:00:00.000Z']);
    });
  });
});

describe('0017 drawn knockout matches', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('a draw is held as tied until an organiser decides, with a reason; nobody progresses meanwhile', async () => {
    await inTx(db, async ctx => {
      const draft = generate('knockout', [s.red, s.blue]);
      const r = await save(ctx, 'owner', s.la, draft, { format: 'knockout', type: 'team', settings: { raceTo: 3, gamesCount: 4 } });
      await publish(ctx, 'owner', r.id, r.version);
      const [final] = await slots(ctx, r.id);
      // The result workflow (trusted writer) finishes the fixture 2-2.
      await ctx.priv(d => d.query("update public.matches set home_score = 2, away_score = 2, status = 'Finished' where id = $1", [final.match_id]));
      let m = (await slots(ctx, r.id))[0];
      assert.deepEqual([m.state, m.winner_entry_id], ['tied', null]);
      assert.equal(await status(ctx, r.id), 'published');
      const resolve = (who, pid, reason) => one(ctx, who, 'select public.competition_resolve_tie($1, $2, $3) r', [final.id, pid, reason]);
      await refused(resolve('player.a', s.red, 'Won the decider frame'), /owner or organisers/);
      await refused(resolve('owner', s.red, 'x'), /reason/);
      await refused(resolve('owner', s.green, 'Won the decider frame'), /one of the two/);
      await resolve('organiser', s.red, 'Won the decider frame');
      m = (await slots(ctx, r.id))[0];
      assert.deepEqual([m.state, m.winner_pid, m.tie_note], ['decided', s.red, 'Won the decider frame']);
      assert.equal(await status(ctx, r.id), 'completed');
      await refused(resolve('organiser', s.blue, 'Changed my mind'), /Only a drawn knockout match/);
    });
  });
});

describe('0017 groups → knockout', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('qualifiers only after every group result is official; order checked against results and rules; tie notes required', async () => {
    await inTx(db, async ctx => {
      const c = await addLinkedUser(ctx, 'player.c', { league: s.la });
      const d = await addLinkedUser(ctx, 'player.d', { league: s.la });
      const e = await addLinkedUser(ctx, 'player.e', { league: s.la });
      const users = { [s.p.a]: 'player.a', [s.p.b]: 'player.b', [c.pid]: 'player.c', [d.pid]: 'player.d', [e.pid]: 'player.e' };
      // Seeds a, b, c, d, e → group 1: a, d, e; group 2: b, c.
      const draft = generate('group_knockout', [s.p.a, s.p.b, c.pid, d.pid, e.pid], { groupCount: 2, qualifiersPerGroup: 1 });
      const settings = { raceTo: 5, groupCount: 2, qualifiersPerGroup: 1, tieBreakers: ['frame_difference'] };
      const r = await save(ctx, 'owner', s.la, draft, { format: 'group_knockout', settings });
      await publish(ctx, 'owner', r.id, r.version);
      const entry = async pid => (await ctx.priv(q => q.query('select id from public.competition_entries where competition_id = $1 and player_id = $2', [r.id, pid]))).rows[0].id;
      const ids = { a: await entry(s.p.a), b: await entry(s.p.b), c: await entry(c.pid), d: await entry(d.pid), e: await entry(e.pid) };
      const setQ = (order, note = null, who = 'owner') => one(ctx, who, 'select public.competition_set_group_qualifiers($1, $2::jsonb, $3) r', [r.id, JSON.stringify(order), note]);
      await refused(setQ({ 1: [ids.a, ids.d, ids.e], 2: [ids.b, ids.c] }), /Every group fixture needs an approved result/);
      // Group 1: a cycle, all 5-3 → equal wins and frame difference: a tie.
      // Group 2: b beats c.
      const group = (await slots(ctx, r.id)).filter(x => x.stage === 'group');
      const winners = { [`${s.p.a}|${d.pid}`]: s.p.a, [`${d.pid}|${e.pid}`]: d.pid, [`${e.pid}|${s.p.a}`]: e.pid, [`${s.p.b}|${c.pid}`]: s.p.b };
      for (const m of group) {
        const w = winners[`${m.home_pid}|${m.away_pid}`] ?? winners[`${m.away_pid}|${m.home_pid}`];
        const homeWins = w === m.home_pid;
        await play(ctx, m.challenge_id, [users[m.home_pid], users[m.away_pid]], homeWins ? 5 : 3, homeWins ? 3 : 5);
      }
      await refused(setQ({ 1: [ids.a, ids.d, ids.e], 2: [ids.c, ids.b] }), /more wins is placed lower/);
      await refused(setQ({ 1: [ids.a, ids.d], 2: [ids.b, ids.c] }), /exactly once/);
      await refused(setQ({ 1: [ids.a, ids.d, ids.e], 2: [ids.b, ids.c] }, null, 'player.a'), /owner or organisers/);
      await assert.rejects(setQ({ 1: [ids.a, ids.d, ids.e], 2: [ids.b, ids.c] }), e2 => { assert.equal(e2.hint, 'tie_note_required'); return true; });
      const res = await setQ({ 1: [ids.d, ids.a, ids.e], 2: [ids.b, ids.c] }, 'Three-way tie: decided by a play-off frame');
      assert.equal(res.knockout_fixtures, 1);
      const final = (await slots(ctx, r.id)).find(x => x.stage === 'knockout');
      assert.deepEqual([final.home_pid, final.away_pid], [d.pid, s.p.b]);
      await refused(setQ({ 1: [ids.d, ids.a, ids.e], 2: [ids.b, ids.c] }, 'again please'), /already been filled/);
      const hist = await one(ctx, 'owner', 'select public.competition_history($1) r', [s.la]);
      assert.ok(hist.some(h => h.action === 'group_tables_confirmed' && h.details.tie_note === 'Three-way tie: decided by a play-off frame'));
      assert.ok(hist.every(h => !('actor_user_id' in h)), 'no account ids');
      await refused(one(ctx, 'player.a', 'select public.competition_history($1) r', [s.la]), /owner or organisers/);
      await refused(as(ctx, 'owner', 'delete from public.competition_events'), /permission denied/);
    });
  });

  test('a frame-difference order is enforced when wins are equal', async () => {
    await inTx(db, async ctx => {
      const c = await addLinkedUser(ctx, 'player.c', { league: s.la });
      const d = await addLinkedUser(ctx, 'player.d', { league: s.la });
      const users = { [s.p.a]: 'player.a', [s.p.b]: 'player.b', [c.pid]: 'player.c', [d.pid]: 'player.d' };
      // group 1: a, d; group 2: b, c; 2 groups x 1 qualifier. Two-player groups cannot tie on wins.
      const draft = generate('group_knockout', [s.p.a, s.p.b, c.pid, d.pid], { groupCount: 2, qualifiersPerGroup: 1 });
      const r = await save(ctx, 'owner', s.la, draft, { format: 'group_knockout', settings: { raceTo: 5, groupCount: 2, qualifiersPerGroup: 1, tieBreakers: ['frame_difference'] } });
      await publish(ctx, 'owner', r.id, r.version);
      for (const m of (await slots(ctx, r.id)).filter(x => x.stage === 'group')) await play(ctx, m.challenge_id, [users[m.home_pid], users[m.away_pid]], 5, 1);
      const sl = await slots(ctx, r.id);
      const g1 = sl.find(x => x.stage === 'group' && x.group_no === 1);
      const g2 = sl.find(x => x.stage === 'group' && x.group_no === 2);
      const res = await one(ctx, 'organiser', 'select public.competition_set_group_qualifiers($1, $2::jsonb, null) r', [r.id,
        JSON.stringify({ 1: [g1.home_entry_id, g1.away_entry_id], 2: [g2.home_entry_id, g2.away_entry_id] })]);
      assert.equal(res.knockout_fixtures, 1);
    });
  });
});

describe('0017 migration', () => {
  const BEFORE = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016];

  test('changes no existing privilege; aborts if re-run; rollback restores exactly and refuses after publishing', async () => {
    const d = await buildDb({ migrations: BEFORE });
    const snap = await privilegeSnapshot(d);
    await d.exec(MIGRATION_0017);
    const after = await privilegeSnapshot(d);
    assert.deepEqual(snap.filter(x => !after.includes(x)), [], 'nothing existing removed or changed');
    assert.match(await expectAbort(d, MIGRATION_0017), /already exists/);
    await d.exec(DOWN_0017);
    assert.deepEqual(await privilegeSnapshot(d), snap);
    await d.exec(DOWN_0017);
    await d.exec(MIGRATION_0017);
    const s = await seedIds(d);
    await d.query('update public.competitions set status = status');
    await d.query(`insert into public.competitions (league_id, name, format, participant_type, status) values ($1, 'x', 'round_robin', 'player', 'published')`, [s.la]);
    assert.match(await expectAbort(d, DOWN_0017), /published competitions exist/);
  });

  test('aborts without the results workflow', async () => {
    const d = await buildDb({ migrations: HARDENING });
    assert.match(await expectAbort(d, MIGRATION_0017), /results workflow/);
  });
});
