// Fixture saving from the frontend (implementation step 1): the exact rows
// built by src/fixtures.js (buildFixtureWrite) are written the way supabase-js
// sends them (PostgREST: INSERT … RETURNING *, UPDATE … WHERE id AND league_id
// RETURNING *) under RLS, on the Staging shape (0001–0005 + hardening 0007–0009)
// and on the Live shape (0001 only). In-memory PGlite; never touches Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS, HARDENING, MIGRATION_0001 } from '../helpers/db.js';
import { seedIds, submit1v1, approved1v1 } from '../helpers/results.js';
import { buildFixtureWrite, mapMatchRow, mapChallengeRow, toDateTimeLocal } from '../../src/fixtures.js';

// PostgREST-shaped write. Insert when id is null; otherwise update the given columns.
async function write(ctx, user, { table, values }, { id = null, league = null } = {}) {
  return ctx.as(user, async db => {
    const cols = Object.keys(values);
    const params = cols.map(c => values[c]);
    if (!id) {
      const sql = `insert into public.${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) returning *`;
      return (await db.query(sql, params)).rows;
    }
    const sql = `update public.${table} set ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}
                  where id = $${cols.length + 1} and league_id = $${cols.length + 2} returning *`;
    return (await db.query(sql, [...params, id, league])).rows;
  });
}

const hourAgo = () => toDateTimeLocal(new Date(Date.now() - 3600e3).toISOString());

async function uiContext(db, ids) {
  const venue = (await db.query("select id from public.venues where legacy_id = 'seed:A:venue:one'")).rows[0].id;
  const teams = (await db.query('select id, name from public.teams where league_id = $1', [ids.la])).rows;
  const players = (await db.query('select id, name from public.players where league_id = $1', [ids.la])).rows;
  return { leagueId: ids.la, teams, players, venues: [{ id: venue }], venue };
}

describe('Staging shape (0001–0005 + 0007–0009): fixtures saved by the frontend', () => {
  let db, ids, ui;
  before(async () => {
    db = await buildDb({ migrations: [...RESULTS, ...HARDENING] });
    ids = await seedIds(db);
    ui = await uiContext(db, ids);
  });

  test('an organiser creates a team fixture and a 1v1; the returned rows map back to what was entered', async () => {
    await inTx(db, async ctx => {
      const date = hourAgo();
      const team = buildFixtureWrite({ ...ui, isChallenge: false, form: { date, homeId: ids.red, awayId: ids.blue,
        raceTo: '3', gamesCount: '5', venueId: ui.venue, table: '2', queue: '1', status: 'Upcoming', homeScore: '0', awayScore: '0' } });
      const [m] = await write(ctx, 'organiser', team);
      const mm = mapMatchRow(m, ui.teams);
      assert.equal(m.home_team, 'Test Team Red');
      assert.equal(m.away_team, 'Test Team Blue');
      assert.deepEqual([mm.homeId, mm.awayId, mm.raceTo, mm.gamesCount, mm.venueId, mm.table, mm.queue, mm.status],
        [ids.red, ids.blue, 3, 5, ui.venue, 2, 1, 'Upcoming']);
      assert.equal(toDateTimeLocal(mm.date), date);

      const one = buildFixtureWrite({ ...ui, isChallenge: true, form: { date, playerAId: ids.p.a, playerBId: ids.p.b,
        raceTo: '', venueId: '', table: '', queue: '', status: 'In Progress', scoreA: '0', scoreB: '0' } });
      const [c] = await write(ctx, 'owner', one);
      const cc = mapChallengeRow(c);
      assert.equal(c.race_to, null);
      assert.deepEqual([cc.playerAId, cc.playerBId, cc.raceTo, cc.venueId, cc.table, cc.queue, cc.status],
        [ids.p.a, ids.p.b, null, '', 0, 0, 'In Progress']);
    });
  });

  test('players and outsiders cannot create or edit fixtures (insert refused; update matches 0 rows)', async () => {
    await inTx(db, async ctx => {
      const one = buildFixtureWrite({ ...ui, isChallenge: true, form: { date: hourAgo(), playerAId: ids.p.a,
        playerBId: ids.p.b, raceTo: '5', venueId: ui.venue, table: '1', queue: '1', status: 'Upcoming' } });
      for (const user of ['player.a', 'outsider']) {
        await assert.rejects(write(ctx, user, one), /row-level security/, user);
      }
      const [c] = await write(ctx, 'organiser', one);
      for (const user of ['player.a', 'player.b', 'outsider']) {
        assert.deepEqual(await write(ctx, user, { table: 'challenges', values: { status: 'In Progress' } },
          { id: c.id, league: ids.la }), [], user);
      }
      assert.equal((await ctx.priv(d => d.query('select status from public.challenges where id = $1', [c.id]))).rows[0].status, 'Upcoming');
    });
  });

  test('Start match saves In Progress; Finished can never be written directly', async () => {
    await inTx(db, async ctx => {
      const one = buildFixtureWrite({ ...ui, isChallenge: true, form: { date: hourAgo(), playerAId: ids.p.a,
        playerBId: ids.p.b, raceTo: '5', venueId: ui.venue, table: '1', queue: '1', status: 'Upcoming' } });
      const [c] = await write(ctx, 'organiser', one);
      const [started] = await write(ctx, 'organiser', { table: 'challenges', values: { status: 'In Progress' } }, { id: c.id, league: ids.la });
      assert.equal(mapChallengeRow(started).status, 'In Progress');
      await assert.rejects(write(ctx, 'organiser', { table: 'challenges', values: { status: 'Finished' } }, { id: c.id, league: ids.la }),
        /marked finished only when its result is approved/);
      await assert.rejects(write(ctx, 'organiser', { table: 'challenges', values: { ...one.values, status: 'Finished' } }),
        /marked finished only when its result is approved/);
    });
  });

  test('with a result awaiting confirmation: untouched locked columns are not sent, so other edits still save', async () => {
    await inTx(db, async ctx => {
      const one = buildFixtureWrite({ ...ui, isChallenge: true, form: { date: hourAgo(), playerAId: ids.p.a,
        playerBId: ids.p.b, raceTo: '5', venueId: ui.venue, table: '1', queue: '1', status: 'Upcoming' } });
      const [c] = await write(ctx, 'organiser', one);
      await submit1v1(ctx, 'player.a', c.id, 5, 3);
      const current = mapChallengeRow(c);
      const form = { date: toDateTimeLocal(current.date), playerAId: current.playerAId, playerBId: current.playerBId,
        raceTo: String(current.raceTo), venueId: current.venueId, table: String(current.table), queue: String(current.queue),
        status: current.status, scoreA: String(current.scoreA), scoreB: String(current.scoreB) };

      assert.equal(buildFixtureWrite({ ...ui, isChallenge: true, form, current }).unchanged, true);
      const edit = buildFixtureWrite({ ...ui, isChallenge: true, form: { ...form, table: '4', queue: '2' }, current });
      assert.deepEqual(edit.values, { table_number: '4', queue: 2 });
      const [saved] = await write(ctx, 'organiser', edit, { id: c.id, league: ids.la });
      assert.deepEqual([saved.table_number, saved.queue, saved.status, saved.race_to], ['4', 2, 'Upcoming', 5]);

      // The workflow owns score, status and race-to now; the database explains why.
      const start = buildFixtureWrite({ ...ui, isChallenge: true, form: { ...form, status: 'In Progress' }, current });
      await assert.rejects(write(ctx, 'organiser', start, { id: c.id, league: ids.la }), /set by the result workflow/);
      const race = buildFixtureWrite({ ...ui, isChallenge: true, form: { ...form, raceTo: '7' }, current });
      await assert.rejects(write(ctx, 'organiser', race, { id: c.id, league: ids.la }), /result history/);
    });
  });

  test('an approved (Finished) fixture can still be edited with Finished unchanged', async () => {
    await inTx(db, async ctx => {
      const one = buildFixtureWrite({ ...ui, isChallenge: true, form: { date: hourAgo(), playerAId: ids.p.a,
        playerBId: ids.p.b, raceTo: '5', venueId: ui.venue, table: '1', queue: '1', status: 'Upcoming' } });
      const [c] = await write(ctx, 'organiser', one);
      await approved1v1(ctx, c.id, 5, 3);
      const row = (await ctx.priv(d => d.query('select * from public.challenges where id = $1', [c.id]))).rows[0];
      const current = mapChallengeRow(row);
      assert.equal(current.status, 'Finished');
      const edit = buildFixtureWrite({ ...ui, isChallenge: true, current, form: { date: toDateTimeLocal(current.date),
        playerAId: current.playerAId, playerBId: current.playerBId, raceTo: '5', venueId: current.venueId, table: '1',
        queue: '3', status: 'Finished', scoreA: String(current.scoreA), scoreB: String(current.scoreB) } });
      assert.deepEqual(edit.values, { queue: 3 });
      const [saved] = await write(ctx, 'organiser', edit, { id: c.id, league: ids.la });
      assert.deepEqual([saved.queue, mapChallengeRow(saved).status, saved.score_a, saved.score_b], [3, 'Finished', 5, 3]);
    });
  });
});

describe('F2 on the Staging shape: blank or missing selections survive an unrelated edit', () => {
  test('a fixture with no venue and a deleted away team keeps both when only the queue is edited', async () => {
    const db = await buildDb({ migrations: [...RESULTS, ...HARDENING] });
    const ids = await seedIds(db);
    const ui = await uiContext(db, ids);
    await inTx(db, async ctx => {
      const team = buildFixtureWrite({ ...ui, isChallenge: false, form: { date: hourAgo(), homeId: ids.red, awayId: ids.blue,
        raceTo: '3', gamesCount: '5', venueId: ui.venue, table: '2', queue: '1', status: 'Upcoming' } });
      const [m] = await write(ctx, 'organiser', team);
      // As if the away team had been deleted (FK ON DELETE SET NULL) and the venue removed.
      await ctx.priv(d => d.query("update public.matches set away_team_id = null, away_team = 'Gone FC', venue_id = null where id = $1", [m.id]));
      const row = (await ctx.priv(d => d.query('select * from public.matches where id = $1', [m.id]))).rows[0];
      const current = mapMatchRow(row, ui.teams);
      assert.deepEqual([current.awayId, current.venueId], ['', '']);
      // The edit form now leaves these blank (it no longer substitutes the first team or venue).
      const form = { date: toDateTimeLocal(current.date), homeId: current.homeId, awayId: '', venueId: '', raceTo: '3',
        gamesCount: '5', table: '2', queue: '4', status: current.status, homeScore: '0', awayScore: '0' };
      const edit = buildFixtureWrite({ ...ui, isChallenge: false, form, current });
      assert.deepEqual(edit.values, { queue: 4 });
      const [saved] = await write(ctx, 'organiser', edit, { id: m.id, league: ids.la });
      assert.deepEqual([saved.queue, saved.away_team_id, saved.away_team, saved.venue_id, saved.home_team_id],
        [4, null, 'Gone FC', null, ids.red]);
    });
  });
});

describe('Live shape (baseline + 0001, no results workflow): deployment gate', () => {
  test('1v1 fixtures save; team fixtures need 0002 (race_to, games_count) before this frontend reaches Live', async () => {
    const db = await buildDb({ migrations: [MIGRATION_0001] });
    const la = (await db.query("select id from public.leagues where legacy_id = 'seed:A:league'")).rows[0].id;
    const ui = await uiContext(db, { la });
    const tid = name => ui.teams.find(t => t.name === name).id;
    const pid = name => ui.players.find(p => p.name === name).id;
    await inTx(db, async ctx => {
      const one = buildFixtureWrite({ ...ui, isChallenge: true, form: { date: hourAgo(), playerAId: pid('Test Player A'),
        playerBId: pid('Test Player B'), raceTo: '5', venueId: ui.venue, table: '1', queue: '1', status: 'Upcoming' } });
      const [c] = await write(ctx, 'organiser', one);
      assert.equal(mapChallengeRow(c).raceTo, 5);
      const team = buildFixtureWrite({ ...ui, isChallenge: false, form: { date: hourAgo(), homeId: tid('Test Team Red'),
        awayId: tid('Test Team Blue'), raceTo: '3', gamesCount: '5', venueId: ui.venue, table: '2', queue: '1', status: 'Upcoming' } });
      await assert.rejects(write(ctx, 'organiser', team), /column "(race_to|games_count)" of relation "matches" does not exist/);
    });
  });
});
