// Plan v4 §1–§3 (D13, R1): league deletion with full audit snapshots, player
// archive instead of delete, fixtures/teams with history, and the append-only
// audit log.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS } from '../helpers/db.js';
import {
  seedIds, addLinkedUser, newChallenge, newMatch, submit1v1, submitTeam, myStats, respond, withdraw, review, correct,
  reverse, setOpening, archivePlayer, restorePlayer, approved1v1, version, game, assertInvariant
} from '../helpers/results.js';

let db;
before(async () => { db = await buildDb({ migrations: RESULTS }); });

// League A with every kind of history.
async function richHistory(ctx) {
  const s = await seedIds(ctx.db);
  const c = await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
  const ch = n => newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, date: new Date(Date.now() - n * 3600e3).toISOString() });
  const v1 = await approved1v1(ctx, await ch(9), 5, 3);
  const corr = await correct(ctx, 'owner', v1, 5, 4);
  await respond(ctx, 'player.a', corr, 'confirmed');
  await respond(ctx, 'player.b', corr, 'confirmed');
  await review(ctx, 'organiser', corr, 'approve');                      // v1 superseded, corr approved
  const rv = await approved1v1(ctx, await ch(8), 2, 5);
  await reverse(ctx, 'organiser', rv);                                  // reversed
  const rj = await submit1v1(ctx, 'player.a', await ch(7), 5, 0);
  await review(ctx, 'organiser', rj, 'reject', { reason: 'Not a league night match' });
  const wd = await submit1v1(ctx, 'player.a', await ch(6), 5, 1);
  await withdraw(ctx, 'player.a', wd);
  const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.green, raceTo: 3 });
  const tm = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.a, c.pid, 3, 1)], [{ game_no: 1, pots_made: 4, shots_taken: 6 }]);
  await myStats(ctx, 'player.c', tm, 1, { pots_made: 2, shots_taken: 5 });
  await respond(ctx, 'player.c', tm, 'confirmed');
  await review(ctx, 'owner', tm, 'approve');
  await archivePlayer(ctx, 'owner', c.pid);
  await setOpening(ctx, 'owner', s.p.b, { played: 2, wins: 1, losses: 1 });
  return { s, c, tm, versions: [v1, corr, rv, rj, wd, tm] };
}

const q = (ctx, sql, p = []) => ctx.priv(async d => (await d.query(sql, p)).rows);
const n = async (ctx, sql, p = []) => (await q(ctx, sql, p))[0].n;

describe('league deletion (plan v4 §2)', () => {
  test('deleting a league with full history succeeds and the audit log keeps a complete snapshot', async () => {
    await inTx(db, async ctx => {
      const { s, tm, versions } = await richHistory(ctx);
      await assertInvariant(ctx);
      const auditBefore = await q(ctx, 'select * from public.result_audit_log order by id');
      const playerCount = await n(ctx, 'select count(*)::int as n from public.players where league_id = $1', [s.la]);
      const versionCount = await n(ctx, 'select count(*)::int as n from public.match_result_submissions where league_id = $1', [s.la]);
      assert.equal(versionCount, versions.length);

      await ctx.priv(d => d.query('delete from public.leagues where id = $1', [s.la]));

      // Every earlier audit row survives unchanged.
      const auditAfter = await q(ctx, 'select * from public.result_audit_log where id <= $1 order by id', [auditBefore.at(-1).id]);
      assert.deepEqual(auditAfter, auditBefore);
      // One snapshot per version, including child rows.
      const snaps = await q(ctx, "select submission_id, details from public.result_audit_log where action = 'submission_deleted' and league_id = $1", [s.la]);
      assert.deepEqual(snaps.map(r => r.submission_id).sort(), [...versions].sort());
      const team = snaps.find(r => r.submission_id === tm).details;
      assert.equal(team.games.length, 1);
      assert.equal(team.stats.length, 2);
      assert.equal(team.responses.length, 1);
      assert.equal(team.submission.status, 'approved');
      // League snapshot with every player's opening stats.
      const ld = await q(ctx, "select details, participant_user_ids from public.result_audit_log where action = 'league_deleted' and league_id = $1", [s.la]);
      assert.equal(ld.length, 1);
      assert.deepEqual(ld[0].participant_user_ids, []);
      assert.equal(ld[0].details.players.length, playerCount);
      assert.ok(ld[0].details.players.every(p => p.opening && p.opening.player_id === p.player.id));
      assert.equal(ld[0].details.players.find(p => p.player.id === s.p.b).opening.wins, 1);
      assert.equal(ld[0].details.counts.result_versions, versionCount);
      // No orphans anywhere.
      for (const t of ['match_result_submissions', 'match_result_games', 'match_result_player_stats', 'match_result_responses',
                       'players', 'challenges', 'matches', 'teams', 'venues', 'league_members']) {
        assert.equal(await n(ctx, `select count(*)::int as n from public.${t} where league_id = $1`, [s.la]), 0, t);
      }
      assert.equal(await n(ctx, 'select count(*)::int as n from public.player_opening_stats o where not exists (select 1 from public.players p where p.id = o.player_id)'), 0);
      // No per-player delete rows during a league deletion (covered by league_deleted).
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action = 'player_deleted' and league_id = $1", [s.la]), 0);
      await assertInvariant(ctx);
    });
  });

  test('service_role can delete a league too, with the same snapshots', async () => {
    await inTx(db, async ctx => {
      const { s, versions } = await richHistory(ctx);
      await ctx.asRole('service_role', d => d.query('delete from public.leagues where id = $1', [s.la]));
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action = 'submission_deleted' and league_id = $1", [s.la]), versions.length);
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action = 'league_deleted' and league_id = $1", [s.la]), 1);
    });
  });

  test('app users cannot delete a league (no DELETE policy)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const r = await ctx.as('owner', d => d.query('delete from public.leagues where id = $1', [s.la]));
      assert.equal(r.affectedRows, 0);
      assert.equal(await n(ctx, 'select count(*)::int as n from public.leagues where id = $1', [s.la]), 1);
    });
  });

  test('a failure part-way through a league deletion rolls back everything, including audit rows', async () => {
    await inTx(db, async ctx => {
      const { s, versions } = await richHistory(ctx);
      await ctx.priv(d => d.exec(`
        create function public.zz_boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$;
        create trigger zz_boom before delete on public.venues for each row execute function public.zz_boom();`));
      await assert.rejects(ctx.priv(d => d.query('delete from public.leagues where id = $1', [s.la])), /boom/);
      assert.equal(await n(ctx, 'select count(*)::int as n from public.match_result_submissions where league_id = $1', [s.la]), versions.length);
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action in ('league_deleted', 'submission_deleted')"), 0);
    });
  });
});

describe('players: archive instead of delete (D13)', () => {
  test('a player with any history cannot be deleted by any role — approved, reversed, rejected-only or as a challenge player', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
      const d = await addLinkedUser(ctx, 'player.d', { league: s.la, team: s.green });
      const e = await addLinkedUser(ctx, 'player.e', { league: s.la, team: s.green });
      const rv = await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      await reverse(ctx, 'organiser', rv);                                         // a, b: only reversed history
      const rj = await submit1v1(ctx, 'player.c', await newChallenge(ctx, { league: s.la, a: c.pid, b: d.pid }), 5, 2);
      await review(ctx, 'organiser', rj, 'reject', { reason: 'Rejected for this test case' }); // c, d: only rejected
      await submit1v1(ctx, 'player.a', await newChallenge(ctx, { league: s.la, a: s.p.a, b: e.pid }), 5, 2); // e: never acted
      for (const pid of [s.p.b, c.pid, d.pid, e.pid]) {
        const del = 'delete from public.players where id = $1';
        await assert.rejects(ctx.priv(x => x.query(del, [pid])), /Archive the player instead/);
        await assert.rejects(ctx.asRole('service_role', x => x.query(del, [pid])), /Archive the player instead/);
        await assert.rejects(ctx.as('organiser', x => x.query(del, [pid])), /Archive the player instead/);
      }
    });
  });

  test('a player without history can be deleted; the snapshot keeps their opening stats', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await setOpening(ctx, 'organiser', s.p.p05, { played: 8, wins: 5, losses: 3, frames_won: 30, frames_lost: 20 });
      await ctx.as('organiser', d => d.query('delete from public.players where id = $1', [s.p.p05]));
      const rows = await q(ctx, "select details from public.result_audit_log where action = 'player_deleted'");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].details.player.id, s.p.p05);
      assert.equal(rows[0].details.opening.wins, 5);
      assert.equal(await n(ctx, 'select count(*)::int as n from public.player_opening_stats where player_id = $1', [s.p.p05]), 0);
    });
  });

  test('archive and restore are audited; direct edits to archive fields are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await assert.rejects(archivePlayer(ctx, 'player.a', s.p.b), /Only league owners and organisers/);
      await assert.rejects(archivePlayer(ctx, 'organiser', s.p.b, 'short'), /at least 10/);
      await archivePlayer(ctx, 'organiser', s.p.b);
      await assert.rejects(archivePlayer(ctx, 'organiser', s.p.b), /already archived/);
      await assert.rejects(ctx.as('organiser', d => d.query('update public.players set archived_at = null, archived_by = null, archive_reason = null where id = $1', [s.p.b])),
        /organiser_archive_player or organiser_restore_player/);
      await restorePlayer(ctx, 'owner', s.p.b);
      const acts = (await q(ctx, "select action, actor_role from public.result_audit_log where action in ('player_archived', 'player_restored') order by id"))
        .map(r => `${r.action}:${r.actor_role}`);
      assert.deepEqual(acts, ['player_archived:organiser', 'player_restored:owner']);
    });
  });

  test('archived players stay in totals and can still be part of corrections of past results', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const v = await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const tm = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 1)]);
      await respond(ctx, 'player.b', tm, 'confirmed');
      await review(ctx, 'owner', tm, 'approve');
      await archivePlayer(ctx, 'owner', s.p.b);
      await archivePlayer(ctx, 'owner', s.p.p01);
      const c1 = await correct(ctx, 'owner', v, 5, 4);
      await respond(ctx, 'player.a', c1, 'confirmed');
      await respond(ctx, 'player.b', c1, 'confirmed');
      await review(ctx, 'organiser', c1, 'approve');
      const c2 = await correct(ctx, 'owner', tm, 1, 0, { games: [game(1, s.p.p01, s.p.p02, 3, 2)] });
      await review(ctx, 'owner', c2, 'reject', { reason: 'Original was right' });
      assert.equal((await version(ctx, c1)).status, 'approved');
      await assertInvariant(ctx);
    });
  });

  test('rejoining by invite code does not duplicate or un-archive; removing a member keeps the player row', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await ctx.as('owner', d => d.query('select public.remove_league_member($1, $2)', [s.la, s.u.b]));
      assert.equal(await n(ctx, 'select count(*)::int as n from public.players where id = $1', [s.p.b]), 1);
      await archivePlayer(ctx, 'owner', s.p.b);
      const code = (await q(ctx, 'select invite_code from public.leagues where id = $1', [s.la]))[0].invite_code;
      await ctx.as('player.b', d => d.query('select public.join_league_by_code($1)', [code]));
      const rows = await q(ctx, 'select id, archived_at from public.players where league_id = $1 and user_id = $2', [s.la, s.u.b]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, s.p.b);
      assert.notEqual(rows[0].archived_at, null);
    });
  });
});

describe('fixtures and teams with history (D13)', () => {
  test('a fixture with any version — even only rejected — cannot be deleted by any role; one without history can', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3);
      await review(ctx, 'organiser', id, 'reject', { reason: 'Rejected so only history remains' });
      const del = 'delete from public.challenges where id = $1';
      await assert.rejects(ctx.priv(d => d.query(del, [c])), /Cancel it instead/);
      await assert.rejects(ctx.asRole('service_role', d => d.query(del, [c])), /Cancel it instead/);
      await assert.rejects(ctx.as('organiser', d => d.query(del, [c])), /Cancel it instead/);
      await ctx.as('organiser', d => d.query("update public.challenges set status = 'cancelled' where id = $1", [c]));
      const fresh = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await ctx.as('organiser', d => d.query(del, [fresh]));
      assert.equal(await n(ctx, 'select count(*)::int as n from public.challenges where id = $1', [fresh]), 0);
    });
  });

  test('a team with fixture history cannot be deleted; a team without can', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]);
      await assert.rejects(ctx.as('organiser', d => d.query('delete from public.teams where id = $1', [s.blue])), /fixtures with result history/);
      await assert.rejects(ctx.priv(d => d.query('delete from public.teams where id = $1', [s.red])), /fixtures with result history/);
      await ctx.as('organiser', d => d.query('delete from public.teams where id = $1', [s.green]));
    });
  });
});

describe('audit log is append-only for every role', () => {
  test('UPDATE, DELETE and TRUNCATE are refused even for the database owner', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      await assert.rejects(ctx.priv(d => d.query("update public.result_audit_log set reason = 'edited'")), /append-only: UPDATE/);
      await assert.rejects(ctx.priv(d => d.query('delete from public.result_audit_log')), /append-only: DELETE/);
      await assert.rejects(ctx.priv(d => d.query('truncate public.result_audit_log')), /append-only: TRUNCATE/);
      const fks = await n(ctx, "select count(*)::int as n from pg_constraint where conrelid = 'public.result_audit_log'::regclass and contype = 'f'");
      assert.equal(fks, 0);
    });
  });
});

describe('audit snapshots never store email addresses (migration 0005)', () => {
  // Every players column except email must still be in a snapshot.
  const playerColumnsWithoutEmail = async ctx => (await q(ctx,
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'players' and column_name <> 'email' order by column_name`)).map(r => r.column_name);

  test('player_deleted: no email, every other player field, opening stats and audit metadata intact', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const x = await addLinkedUser(ctx, 'player.x', { league: s.la, team: s.green });   // linked account
      await setOpening(ctx, 'organiser', s.p.p05, { played: 8, wins: 5, losses: 3 });
      const cases = [
        { pid: s.p.p05, email: 'p05.private@example.test', participants: null },
        { pid: x.pid, email: 'player.x@rackstats.test', participants: [x.uid] }
      ];
      const cols = await playerColumnsWithoutEmail(ctx);
      for (const c of cases) {
        await q(ctx, 'update public.players set email = $2 where id = $1', [c.pid, c.email]);
        const [{ row, opening, user_id }] = await q(ctx, `select to_jsonb(p) - 'email' as row, p.user_id,
          (select to_jsonb(o) from public.player_opening_stats o where o.player_id = p.id) as opening
          from public.players p where p.id = $1`, [c.pid]);
        assert.equal((await q(ctx, 'select email from public.players where id = $1', [c.pid]))[0].email, c.email, 'email was set');

        await ctx.as('organiser', d => d.query('delete from public.players where id = $1', [c.pid]));

        const rows = await q(ctx, `select league_id, fixture_type, fixture_id, submission_id, actor_user_id, actor_role, reason,
          participant_user_ids, details from public.result_audit_log where action = 'player_deleted' and details->'player'->>'id' = $1`, [c.pid]);
        assert.equal(rows.length, 1);
        const r = rows[0];
        assert.equal(JSON.stringify(r).includes(c.email), false, 'email appears nowhere in the audit row');
        assert.equal('email' in r.details.player, false);
        assert.deepEqual(Object.keys(r.details).sort(), ['opening', 'player']);
        assert.deepEqual(Object.keys(r.details.player).sort(), cols);
        assert.deepEqual(r.details.player, row);
        assert.deepEqual(r.details.opening, opening);
        assert.deepEqual(r.participant_user_ids, c.participants ?? (user_id ? [user_id] : []));
        assert.deepEqual([r.league_id, r.fixture_type, r.fixture_id, r.submission_id, r.actor_user_id, r.actor_role, r.reason],
                         [s.la, null, null, null, s.u.organiser, 'organiser', null]);
      }
      assert.equal((await q(ctx, "select (details->'opening'->>'wins')::int as w from public.result_audit_log where action = 'player_deleted' and details->'player'->>'id' = $1", [s.p.p05]))[0].w, 5);
    });
  });

  test('league_deleted: no player email, every other player field, league, counts and opening stats intact', async () => {
    await inTx(db, async ctx => {
      const { s, versions } = await richHistory(ctx);   // includes an archived player and changed opening stats
      await q(ctx, "update public.players set email = 'private-' || id::text || '@example.test' where league_id = $1", [s.la]);
      const emails = (await q(ctx, 'select email from public.players where league_id = $1', [s.la])).map(r => r.email);
      assert.ok(emails.length > 0 && emails.every(e => e.endsWith('@example.test')));
      const expectedPlayers = (await q(ctx, `select jsonb_build_object('player', to_jsonb(p) - 'email',
          'opening', (select to_jsonb(o) from public.player_opening_stats o where o.player_id = p.id)) as j
        from public.players p where p.league_id = $1 order by p.id`, [s.la])).map(r => r.j);
      const [{ league, counts }] = await q(ctx, `select to_jsonb(l) as league, jsonb_build_object(
          'challenges', (select count(*) from public.challenges where league_id = l.id),
          'matches', (select count(*) from public.matches where league_id = l.id),
          'result_versions', (select count(*) from public.match_result_submissions where league_id = l.id),
          'players', (select count(*) from public.players where league_id = l.id)) as counts
        from public.leagues l where l.id = $1`, [s.la]);
      const cols = await playerColumnsWithoutEmail(ctx);

      await ctx.priv(d => d.query('delete from public.leagues where id = $1', [s.la]));

      const rows = await q(ctx, "select actor_role, participant_user_ids, details from public.result_audit_log where action = 'league_deleted' and league_id = $1", [s.la]);
      assert.equal(rows.length, 1);
      const r = rows[0];
      const text = JSON.stringify(r);
      for (const e of emails) assert.equal(text.includes(e), false, `email ${e} appears in the league_deleted row`);
      assert.deepEqual(Object.keys(r.details).sort(), ['counts', 'league', 'players']);
      assert.equal(r.details.players.length, expectedPlayers.length);
      for (const p of r.details.players) {
        assert.equal('email' in p.player, false);
        assert.deepEqual(Object.keys(p.player).sort(), cols);
      }
      assert.deepEqual(r.details.players, expectedPlayers);
      assert.deepEqual(r.details.league, league);
      assert.deepEqual(r.details.counts, counts);
      assert.deepEqual(r.participant_user_ids, []);
      assert.equal(r.actor_role, 'system');
      // The rest of the league deletion behaviour is unchanged.
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action = 'submission_deleted' and league_id = $1", [s.la]), versions.length);
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action = 'player_deleted' and league_id = $1", [s.la]), 0);
      assert.equal(await n(ctx, 'select count(*)::int as n from public.players where league_id = $1', [s.la]), 0);
      // No email address anywhere in the audit log.
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where details::text like '%@example.test%' or details::text like '%\"email\"%'"), 0);
    });
  });

  test('the history guard still blocks deleting a player with results, and writes no audit row', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      await assert.rejects(ctx.priv(d => d.query('delete from public.players where id = $1', [s.p.b])), /Archive the player instead/);
      assert.equal(await n(ctx, "select count(*)::int as n from public.result_audit_log where action = 'player_deleted'"), 0);
    });
  });
});
