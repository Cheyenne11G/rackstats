// Players without a team (1v1 players): organisers add and edit them through
// the same table policies and column grants as before; teams are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, LIVE_SEQUENCE } from '../helpers/db.js';
import { seedIds } from '../helpers/results.js';

test('an organiser adds a player with No team and moves a team player to No team; team rows and other rosters do not change', async () => {
  const db = await buildDb({ migrations: LIVE_SEQUENCE });
  const s = await seedIds(db);
  await inTx(db, async ctx => {
    const teams = async () => (await ctx.priv(d => d.query('select id, name, played, wins, losses, points from public.teams where league_id = $1 order by id', [s.la]))).rows;
    const roster = async team => (await ctx.priv(d => d.query('select id from public.players where team_id = $1 order by id', [team]))).rows.map(r => r.id);
    const [teams0, blue0] = [await teams(), await roster(s.blue)];
    const added = await ctx.as('organiser', async d => (await d.query(
      'insert into public.players (league_id, team_id, name) values ($1, null, $2) returning id, team_id, played', [s.la, 'Solo Player'])).rows[0]);
    assert.equal(added.team_id, null);
    assert.equal(added.played, 0);
    const red0 = await roster(s.red);
    assert.ok(red0.includes(s.p.a));
    const moved = await ctx.as('organiser', async d => (await d.query(
      'update public.players set name = $2, team_id = null where id = $1 returning team_id', [s.p.a, 'Test Player A'])).rows[0]);
    assert.equal(moved.team_id, null);
    assert.deepEqual(await roster(s.red), red0.filter(id => id !== s.p.a), 'only that player left the team');
    assert.deepEqual(await roster(s.blue), blue0);
    assert.deepEqual(await teams(), teams0, 'hand-entered team standings unchanged');
    // Players can still not add players, with or without a team.
    await assert.rejects(ctx.as('player.b', d => d.query('insert into public.players (league_id, team_id, name) values ($1, null, $2)', [s.la, 'Sneaky'])));
  });
});
