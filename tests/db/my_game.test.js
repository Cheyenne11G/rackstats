// Migration 0015: My Game and Organiser Hub read functions, and "Add me as a
// player". Everything must be scoped to the signed-in account by the
// database itself, expose no private columns, and change no privileges.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014,
  MIGRATION_0015, DOWN_0015, LIVE_SEQUENCE
} from '../helpers/db.js';
import { seedIds, newChallenge, submit1v1, respond, review, archivePlayer } from '../helpers/results.js';

const call = async (ctx, who, sql, params = []) =>
  (who === 'anon' ? ctx.asRole('anon', d => d.query(sql, params)) : ctx.as(who, d => d.query(sql, params)));
const profiles = async (ctx, who) => (await call(ctx, who, 'select public.my_player_profiles() r')).rows[0].r;
const fixtures = async (ctx, who, limit = null) =>
  (await call(ctx, who, limit === null ? 'select public.my_fixtures() r' : 'select public.my_fixtures($1) r', limit === null ? [] : [limit])).rows[0].r;
const hub = async (ctx, who) => (await call(ctx, who, 'select public.organiser_hub_summary() r')).rows[0].r;
const addMe = async (ctx, who, league, name, allow = false) =>
  (await call(ctx, who, 'select public.add_me_as_player($1, $2, $3) r', [league, name, allow])).rows[0].r;
const refused = async (promise, pattern) => {
  await assert.rejects(promise, err => { assert.match(err.message, pattern); return true; });
};

const PROFILE_KEYS = ['archived', 'avatar', 'form', 'frames_lost', 'frames_won', 'league_id', 'league_name', 'losses',
  'member_role', 'name', 'played', 'player_id', 'rank', 'season', 'team_id', 'team_name', 'wins'];
const FIXTURE_KEYS = ['date', 'id', 'league_id', 'league_name', 'my_player_id', 'my_score', 'opponent_name', 'opponent_score',
  'race_to', 'side', 'status', 'table', 'type', 'venue_name'];

describe('0015 my_player_profiles', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('returns only the caller\'s own linked profile, with no private or premium columns', async () => {
    await inTx(db, async ctx => {
      const a = await profiles(ctx, 'player.a');
      assert.equal(a.length, 1);
      assert.deepEqual(Object.keys(a[0]).sort(), PROFILE_KEYS);
      assert.equal(a[0].player_id, s.p.a);
      assert.equal(a[0].league_id, s.la);
      assert.deepEqual([a[0].name, a[0].team_name, a[0].member_role, a[0].archived], ['Test Player A', 'Test Team Red', 'player', false]);
      const b = await profiles(ctx, 'player.b');
      assert.deepEqual(b.map(x => x.player_id), [s.p.b]);
      const org = await profiles(ctx, 'organiser');
      assert.deepEqual(org.map(x => [x.player_id, x.member_role]), [[s.p.organiser, 'organiser']]);
      // No linked profile: empty, never someone else's.
      assert.deepEqual(await profiles(ctx, 'owner'), []);
      assert.deepEqual(await profiles(ctx, 'outsider'), []);
    });
  });

  test('anon cannot call it; a removed member no longer sees the league\'s profile', async () => {
    await inTx(db, async ctx => {
      await refused(profiles(ctx, 'anon'), /permission denied/);
      await call(ctx, 'owner', 'select public.remove_league_member($1, $2)', [s.la, s.u.b]);
      assert.deepEqual(await profiles(ctx, 'player.b'), []);
      assert.deepEqual(await fixtures(ctx, 'player.b'), []);
    });
  });

  test('an archived profile is still returned, flagged archived', async () => {
    await inTx(db, async ctx => {
      await archivePlayer(ctx, 'organiser', s.p.a);
      const a = await profiles(ctx, 'player.a');
      assert.deepEqual([a.length, a[0].archived], [1, true]);
    });
  });
});

describe('0015 my_fixtures', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('player A: own two challenges and own team\'s fixture, from the right side', async () => {
    await inTx(db, async ctx => {
      const f = await fixtures(ctx, 'player.a');
      assert.equal(f.length, 3);
      for (const x of f) {
        assert.deepEqual(Object.keys(x).sort(), FIXTURE_KEYS);
        assert.equal(x.league_id, s.la);
        assert.equal(x.my_player_id, s.p.a);
      }
      const ch = f.filter(x => x.type === 'challenge');
      assert.equal(ch.length, 2);
      assert.ok(ch.every(x => x.side === 'a' && x.opponent_name === 'Test Player B' && x.venue_name === 'Test Venue One'));
      const team = f.filter(x => x.type === 'team');
      assert.deepEqual(team.map(x => [x.side, x.opponent_name]), [['home', 'Test Team Blue']]);
      // Newest first.
      const dates = f.map(x => Date.parse(x.date));
      assert.deepEqual(dates, [...dates].sort((p, q) => q - p));
    });
  });

  test('player B sees the other side; the limit applies; others see nothing of theirs', async () => {
    await inTx(db, async ctx => {
      const f = await fixtures(ctx, 'player.b');
      assert.equal(f.length, 4);
      assert.ok(f.filter(x => x.type === 'challenge').every(x => x.side === 'b' && x.opponent_name === 'Test Player A'));
      assert.deepEqual(f.filter(x => x.type === 'team').map(x => x.side).sort(), ['away', 'home']);
      assert.equal((await fixtures(ctx, 'player.b', 1)).length, 1);
      assert.equal((await fixtures(ctx, 'player.b', 0)).length, 1, 'limit is clamped to at least 1');
      // Owner and outsider have no linked profile; organiser only their team's fixture.
      assert.deepEqual(await fixtures(ctx, 'owner'), []);
      assert.deepEqual(await fixtures(ctx, 'outsider'), []);
      assert.deepEqual((await fixtures(ctx, 'organiser')).map(x => [x.type, x.opponent_name]), [['team', 'Test Team Blue']]);
      await refused(fixtures(ctx, 'anon'), /permission denied/);
    });
  });

  test('scores are shown from the caller\'s side', async () => {
    await inTx(db, async ctx => {
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const v = await submit1v1(ctx, 'player.a', ch, 5, 3);
      await respond(ctx, 'player.b', v, 'confirmed');
      await review(ctx, 'organiser', v, 'approve');
      const mine = (await fixtures(ctx, 'player.a')).find(x => x.id === ch);
      const theirs = (await fixtures(ctx, 'player.b')).find(x => x.id === ch);
      assert.deepEqual([mine.my_score, mine.opponent_score, mine.status], [5, 3, 'Finished']);
      assert.deepEqual([theirs.my_score, theirs.opponent_score], [3, 5]);
    });
  });
});

describe('0015 organiser_hub_summary', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('only leagues the caller owns or organises, with counts and no personal data', async () => {
    await inTx(db, async ctx => {
      const owner = await hub(ctx, 'owner');
      assert.equal(owner.length, 1);
      assert.deepEqual(owner[0], {
        league_id: s.la, name: 'Staging Test League A', season: owner[0].season, role: 'owner',
        players_active: 8, players_archived: 0, teams: 3, members: 4, fixtures_upcoming: 5, fixtures_finished: 0,
        results_pending_confirmation: 0, results_confirmed: 0, results_disputed: 0, i_play_here: false
      });
      const org = await hub(ctx, 'organiser');
      assert.deepEqual(org.map(x => [x.league_id, x.role, x.i_play_here]), [[s.la, 'organiser', true]]);
      assert.deepEqual((await hub(ctx, 'outsider')).map(x => [x.league_id, x.role, x.players_active]), [[s.lb, 'owner', 2]]);
      assert.deepEqual(await hub(ctx, 'player.a'), []);
      await refused(hub(ctx, 'anon'), /permission denied/);
    });
  });

  test('result counts follow the review queue statuses', async () => {
    await inTx(db, async ctx => {
      const c1 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await submit1v1(ctx, 'player.a', c1, 5, 2);                                   // pending_confirmation
      const c2 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await respond(ctx, 'player.b', await submit1v1(ctx, 'player.a', c2, 5, 1), 'confirmed');
      const c3 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await respond(ctx, 'player.b', await submit1v1(ctx, 'player.a', c3, 5, 4), 'disputed', 'The score was 4-5');
      await archivePlayer(ctx, 'organiser', s.p.p05);
      const [x] = await hub(ctx, 'owner');
      assert.deepEqual([x.results_pending_confirmation, x.results_confirmed, x.results_disputed], [1, 1, 1]);
      assert.deepEqual([x.players_active, x.players_archived, x.fixtures_upcoming], [7, 1, 8]);
    });
  });
});

describe('0015 add_me_as_player', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('an owner adds themselves once; the profile is linked, starts at zero and shows in My Game and the Hub', async () => {
    await inTx(db, async ctx => {
      const id = await addMe(ctx, 'owner', s.la, '  Test Owner  ');
      const [p] = await profiles(ctx, 'owner');
      assert.deepEqual([p.player_id, p.name, p.member_role, p.played, p.wins, p.team_id], [id, 'Test Owner', 'owner', 0, 0, null]);
      const row = (await ctx.priv(d => d.query('select user_id, league_id from public.players where id = $1', [id]))).rows[0];
      assert.deepEqual(row, { user_id: s.u.owner, league_id: s.la });
      const opening = await ctx.priv(d => d.query('select count(*)::int n from public.player_opening_stats where player_id = $1', [id]));
      assert.equal(opening.rows[0].n, 1, 'opening stats initialised like any new player');
      assert.equal((await hub(ctx, 'owner'))[0].i_play_here, true);
      // The membership role is unchanged: still owner.
      const m = await ctx.priv(d => d.query('select role from public.league_members where league_id = $1 and user_id = $2', [s.la, s.u.owner]));
      assert.equal(m.rows[0].role, 'owner');
      await refused(addMe(ctx, 'owner', s.la, 'Test Owner Again'), /already have a player profile/);
    });
  });

  test('refused for players, non-members, the organiser who already plays, and bad names', async () => {
    await inTx(db, async ctx => {
      await refused(addMe(ctx, 'player.a', s.la, 'Someone'), /Only the league's owner or organisers/);
      await refused(addMe(ctx, 'outsider', s.la, 'Someone'), /Only the league's owner or organisers/);
      await refused(addMe(ctx, 'owner', s.lb, 'Someone'), /Only the league's owner or organisers/);
      await refused(addMe(ctx, 'organiser', s.la, 'Test Organiser'), /already have a player profile/);
      await refused(addMe(ctx, 'owner', s.la, '   '), /Enter your player name/);
      await refused(addMe(ctx, 'owner', s.la, 'x'.repeat(81)), /Enter your player name/);
      await refused(addMe(ctx, 'owner', s.la, null), /Enter your player name/);
      await refused(addMe(ctx, 'anon', s.la, 'Someone'), /permission denied/);
      assert.deepEqual(await profiles(ctx, 'owner'), []);
    });
  });

  test('a same-name unlinked player needs explicit confirmation, so duplicates are never accidental', async () => {
    await inTx(db, async ctx => {
      const err = await assert.rejects(addMe(ctx, 'owner', s.la, ' test player 01 '), e => {
        assert.match(e.message, /already exists in this league without a linked account/);
        assert.equal(e.hint, 'possible_duplicate');
        return true;
      });
      assert.equal(err, undefined);
      assert.deepEqual(await profiles(ctx, 'owner'), []);
      const id = await addMe(ctx, 'owner', s.la, 'Test Player 01', true);
      assert.ok(id);
      // The unlinked profile is untouched (no silent linking).
      const unlinked = await ctx.priv(d => d.query('select user_id from public.players where id = $1', [s.p.p01]));
      assert.equal(unlinked.rows[0].user_id, null);
    });
  });

  test('an organiser who plays is a participant and still cannot review their own fixture', async () => {
    await inTx(db, async ctx => {
      const me = await addMe(ctx, 'owner', s.la, 'Test Owner');
      const ch = await newChallenge(ctx, { league: s.la, a: me, b: s.p.a });
      const v = await submit1v1(ctx, 'player.a', ch, 2, 5);
      await respond(ctx, 'owner', v, 'confirmed');
      await refused(review(ctx, 'owner', v, 'approve'), /You took part in this fixture/);
      await review(ctx, 'organiser', v, 'approve');
      const [p] = await profiles(ctx, 'owner');
      assert.deepEqual([p.played, p.wins, p.losses], [1, 0, 1], 'owner was side A and lost 2-5');
    });
  });
});

describe('0015 migration', () => {
  const STAGING = [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011, MIGRATION_0013, MIGRATION_0012, MIGRATION_0014];
  const fns = ['my_player_profiles()', 'my_fixtures(integer)', 'organiser_hub_summary()', 'add_me_as_player(uuid,text,boolean)'];

  test('only adds the four functions (authenticated only); re-runnable; rollback restores exactly', async () => {
    const d = await buildDb({ migrations: STAGING });
    const before = await privilegeSnapshot(d);
    await d.exec(MIGRATION_0015);
    const after = await privilegeSnapshot(d);
    assert.deepEqual(before.filter(x => !after.includes(x)), [], 'nothing removed');
    const added = after.filter(x => !before.includes(x));
    assert.ok(added.length > 0);
    assert.ok(added.every(x => fns.some(f => x.includes(` ${f.split('(')[0]}(`) || x.includes(`.${f.split('(')[0]}(`))), added.join('\n'));
    for (const f of fns) {
      const r = (await d.query(`select has_function_privilege('anon', 'public.${f}', 'EXECUTE') a,
                                       has_function_privilege('authenticated', 'public.${f}', 'EXECUTE') u`)).rows[0];
      assert.deepEqual(r, { a: false, u: true }, f);
    }
    await d.exec(MIGRATION_0015);
    assert.deepEqual(await privilegeSnapshot(d), after);
    await d.exec(DOWN_0015);
    assert.deepEqual(await privilegeSnapshot(d), before);
    await d.exec(DOWN_0015);
    await d.exec(MIGRATION_0015);
    assert.deepEqual(await privilegeSnapshot(d), after);
  });

  test('the Live order gives the same result as the Staging order', async () => {
    const live = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015] });
    const staging = await buildDb({ migrations: [...STAGING, MIGRATION_0015] });
    assert.deepEqual(await privilegeSnapshot(staging), await privilegeSnapshot(live));
  });

  test('guard: aborts before the results schema exists', async () => {
    const d = await buildDb({ migrations: HARDENING });
    assert.match(await expectAbort(d, MIGRATION_0015), /migration 0002 is not applied/);
  });
});
