// Plan v4 §3: protection against direct service_role writes.
// Proves that SECURITY INVOKER guards see the real API caller (service_role,
// authenticated, anon) and reject protected writes, while the trusted
// SECURITY DEFINER result functions run as the database owner and can
// recompute totals. The stub gives service_role BYPASSRLS and Supabase's
// default table grants, as on Supabase.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS } from '../helpers/db.js';
import { seedIds, newChallenge, newMatch, submit1v1, approved1v1, setOpening, game, submitTeam, playerRow, assertInvariant } from '../helpers/results.js';

let db;
before(async () => { db = await buildDb({ migrations: RESULTS }); });

// A probe trigger that fires BEFORE the guard (trigger names fire in
// alphabetical order: a_probe < players_guard_write) and records what an
// invoker-security trigger sees. Created inside the rolled-back transaction.
async function installProbe(ctx) {
  await ctx.priv(d => d.exec(`
    create table public.zz_probe (who text, trusted boolean, op text);
    create function public.zz_probe_fn() returns trigger language plpgsql security invoker set search_path = '' as $$
    begin
      insert into public.zz_probe values (current_user, rackstats_private.is_trusted_writer(), tg_op);
      return new;
    end $$;
    create trigger a_probe before update on public.players for each row execute function public.zz_probe_fn();`));
}
const probeRows = ctx => ctx.priv(async d => (await d.query('select who, trusted, op from public.zz_probe')).rows);

describe('who the guards see', () => {
  test('service_role is a real API role here: BYPASSRLS and UPDATE privilege on players', async () => {
    const r = (await db.query(`select rolbypassrls,
        has_table_privilege('service_role', 'public.players', 'UPDATE') as upd,
        has_table_privilege('service_role', 'public.players', 'TRUNCATE') as trunc
      from pg_roles where rolname = 'service_role'`)).rows[0];
    assert.deepEqual(r, { rolbypassrls: true, upd: true, trunc: true });
  });

  test('is_trusted_writer() is false for anon, authenticated and service_role and true only for the owner', async () => {
    await inTx(db, async ctx => {
      const q = 'select current_user::text as who, rackstats_private.is_trusted_writer() as trusted';
      assert.deepEqual((await ctx.asRole('service_role', d => d.query(q))).rows[0], { who: 'service_role', trusted: false });
      assert.deepEqual((await ctx.asRole('anon', d => d.query(q))).rows[0], { who: 'anon', trusted: false });
      assert.deepEqual((await ctx.as('organiser', d => d.query(q))).rows[0], { who: 'authenticated', trusted: false });
      assert.deepEqual((await ctx.priv(d => d.query(q))).rows[0], { who: 'postgres', trusted: true });
    });
  });

  test('the SECURITY INVOKER guard sees service_role as the caller and rejects its protected write', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await installProbe(ctx);
      // Unprotected field: allowed. The probe shows what the guard saw.
      await ctx.asRole('service_role', d => d.query("update public.players set name = 'Renamed by service role' where id = $1", [s.p.a]));
      assert.deepEqual(await probeRows(ctx), [{ who: 'service_role', trusted: false, op: 'UPDATE' }]);
      // Protected field: rejected by the guard (not a privilege error).
      await assert.rejects(
        ctx.asRole('service_role', d => d.query('update public.players set wins = wins + 1 where id = $1', [s.p.a])),
        /Official totals are calculated from approved results/);
      assert.equal((await playerRow(ctx, s.p.a)).wins, 0);
    });
  });

  test('trusted SECURITY DEFINER functions run as the owner and are allowed to recompute totals', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await installProbe(ctx);
      await setOpening(ctx, 'organiser', s.p.a, { played: 4, wins: 3, losses: 1 }); // called by authenticated
      const rows = await probeRows(ctx);
      assert.ok(rows.length >= 1);
      assert.ok(rows.every(r => r.who === 'postgres' && r.trusted === true), JSON.stringify(rows));
      assert.equal((await playerRow(ctx, s.p.a)).wins, 3);
      await assertInvariant(ctx);
    });
  });

  test('every result function is owned by the role that owns the tables; guards are INVOKER, writers DEFINER', async () => {
    const rows = (await db.query(`
      select n.nspname || '.' || p.proname as fn, p.prosecdef, pg_get_userbyid(p.proowner) as owner
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'rackstats_private')`)).rows;
    const by = Object.fromEntries(rows.map(r => [r.fn, r]));
    const tableOwner = (await db.query("select pg_get_userbyid(relowner) as o from pg_class where oid = 'public.players'::regclass")).rows[0].o;
    for (const fn of ['public._trg_players_guard', 'public._trg_fixture_guard', 'public._trg_block_truncate', 'rackstats_private.is_trusted_writer']) {
      assert.equal(by[fn].prosecdef, false, fn + ' must be SECURITY INVOKER');
    }
    for (const fn of ['public._recompute_player_totals', 'public.organiser_review_match_result', 'public._trg_players_after_insert',
                      'public._trg_league_before_delete', 'rackstats_private.player_has_history']) {
      assert.equal(by[fn].prosecdef, true, fn + ' must be SECURITY DEFINER');
    }
    assert.ok(rows.every(r => r.owner === tableOwner), 'all functions owned by the table owner');
  });

  test('the set of trusted SECURITY DEFINER functions is exactly the expected list', async () => {
    const rows = (await db.query(`
      select n.nspname || '.' || p.proname as fn
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('public', 'rackstats_private') and p.prosecdef
         and p.proowner = (select relowner from pg_class where oid = 'public.players'::regclass)
       order by 1`)).rows.map(r => r.fn);
    const expected = [
      // baseline (unchanged)
      'public.create_league', 'public.has_league_role', 'public.is_league_member', 'public.join_league_by_code',
      'public.remove_league_member', 'public.update_league_member_role',
      // 0003
      'public._fixture', 'public._fixture_state', 'public._insert_games', 'public._is_fixture_participant',
      'public._line_frames', 'public._put_stats_line', 'public._recompute_player_totals', 'public._result_log',
      'public._set_fixture_result', 'public._trg_fixture_before_delete', 'public._trg_league_before_delete',
      'public._trg_players_after_insert', 'public._trg_players_before_delete', 'public._trg_submission_before_delete',
      'public._trg_team_before_delete', 'public._validate_games', 'public._version_participants', 'public._version_player_ids',
      'public.organiser_archive_player', 'public.organiser_correct_match_result', 'public.organiser_restore_player',
      'public.organiser_reverse_match_result', 'public.organiser_review_match_result', 'public.organiser_set_opening_stats',
      'public.respond_to_match_result', 'public.submit_match_result', 'public.submit_my_result_stats',
      'public.verify_player_totals', 'public.withdraw_match_result',
      'rackstats_private.can_view_fixture_results', 'rackstats_private.fixture_has_active_version',
      'rackstats_private.fixture_has_history', 'rackstats_private.player_has_history', 'rackstats_private.team_has_history'
    ].sort();
    assert.deepEqual(rows, expected);
  });
});

describe('service_role cannot break the totals invariant or protected fields', () => {
  test('players: totals, form, league, archive fields, account link (with history) and non-zero inserts are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      const sr = sql => ctx.asRole('service_role', d => d.query(sql, [s.p.a]));
      await assert.rejects(sr('update public.players set frames_won = 0 where id = $1'), /Official totals are calculated/);
      await assert.rejects(sr(`update public.players set form = '[]' where id = $1`), /Official totals are calculated/);
      await assert.rejects(sr('update public.players set league_id = (select id from public.leagues where legacy_id = \'seed:B:league\') where id = $1'), /moved to another league/);
      await assert.rejects(sr("update public.players set archived_at = now(), archived_by = user_id, archive_reason = 'x' where id = $1"), /organiser_archive_player/);
      await assert.rejects(sr('update public.players set user_id = null where id = $1'), /linked account cannot be changed/);
      await assert.rejects(ctx.asRole('service_role', d => d.query(
        "insert into public.players (league_id, name, golden_breaks) values ($1, 'Sneaky', 3)", [s.la])), /New players start at zero/);
      await assertInvariant(ctx);
    });
  });

  test('result tables: every direct write is refused (no write grants)', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const id = await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
      for (const role of ['service_role', 'authenticated']) {
        const run = sql => (role === 'service_role'
          ? ctx.asRole('service_role', d => d.query(sql, [id]))
          : ctx.as('organiser', d => d.query(sql, [id])));
        for (const sql of [
          "update public.match_result_submissions set status = 'rejected' where id = $1",
          'delete from public.match_result_submissions where id = $1',
          "insert into public.match_result_submissions (id) values ($1)",
          'update public.match_result_player_stats set pots_made = 0 where submission_id = $1',
          'delete from public.match_result_responses where submission_id = $1',
          'update public.match_result_games set home_frames = 0 where submission_id = $1',
          'update public.player_opening_stats set wins = 50 where player_id <> $1',
          'delete from public.result_audit_log where submission_id = $1'
        ]) {
          await assert.rejects(run(sql), /permission denied/, `${role}: ${sql}`);
        }
      }
      assert.equal((await ctx.priv(d => d.query('select status from public.match_result_submissions where id = $1', [id]))).rows[0].status, 'approved');
    });
  });

  test('fixtures: protected fields are refused for service_role once a result exists; finished is never set directly', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await assert.rejects(ctx.asRole('service_role', d => d.query("update public.challenges set status = 'Finished' where id = $1", [c])),
        /marked finished only/);
      await submit1v1(ctx, 'player.a', c, 5, 3);
      const sr = sql => ctx.asRole('service_role', d => d.query(sql, [c]));
      await assert.rejects(sr('update public.challenges set race_to = 9 where id = $1'), /result history/);
      await assert.rejects(sr('update public.challenges set score_a = 9 where id = $1'), /awaiting review or approved/);
      await sr("update public.challenges set table_number = '7' where id = $1");
    });
  });

  test('TRUNCATE is refused for service_role (guard on base tables, no privilege on result tables)', async () => {
    await inTx(db, async ctx => {
      for (const t of ['players', 'matches', 'challenges', 'teams', 'leagues']) {
        await assert.rejects(ctx.asRole('service_role', d => d.query(`truncate public.${t} cascade`)), /TRUNCATE is not allowed|permission denied/, t);
      }
      // Second layer: even with TRUNCATE granted on every table, the guard refuses.
      await ctx.priv(d => d.exec(`grant truncate on public.match_result_submissions, public.match_result_games,
        public.match_result_player_stats, public.match_result_responses, public.player_opening_stats to service_role`));
      for (const t of ['players', 'matches', 'challenges', 'teams', 'leagues', 'match_result_games']) {
        await assert.rejects(ctx.asRole('service_role', d => d.query(`truncate public.${t} cascade`)), /TRUNCATE is not allowed on public\./, t);
      }
      for (const t of ['match_result_submissions', 'match_result_games', 'match_result_player_stats', 'match_result_responses',
                       'player_opening_stats', 'result_audit_log']) {
        await assert.rejects(ctx.asRole('service_role', d => d.query(`truncate public.${t} cascade`)), /permission denied|not allowed|append-only/, t);
      }
    });
  });

  test('deleting a player, fixture or team with history is refused for service_role', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await submit1v1(ctx, 'player.a', c, 5, 3);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue });
      await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.p01, s.p.p02, 3, 0)]);
      await assert.rejects(ctx.asRole('service_role', d => d.query('delete from public.players where id = $1', [s.p.a])), /Archive the player instead/);
      await assert.rejects(ctx.asRole('service_role', d => d.query('delete from public.challenges where id = $1', [c])), /Cancel it instead/);
      await assert.rejects(ctx.asRole('service_role', d => d.query('delete from public.teams where id = $1', [s.red])), /fixtures with result history/);
    });
  });

  test('service_role cannot execute the result functions or internal helpers', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      for (const sql of [
        "select public.submit_match_result(p_challenge_id => gen_random_uuid(), p_home_score => 5, p_away_score => 0)",
        'select public._recompute_player_totals(array[gen_random_uuid()])',
        'select public.verify_player_totals()',
        "select rackstats_private.can_view_fixture_results('challenge', gen_random_uuid())"
      ]) {
        await assert.rejects(ctx.asRole('service_role', d => d.query(sql)), /permission denied/, sql);
      }
      assert.ok(s);
    });
  });

  test('service_role can still read everything and edit unprotected fields', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await submit1v1(ctx, 'player.a', c, 5, 3); // pending: hidden from non-participant players by RLS
      const n = (await ctx.asRole('service_role', d => d.query('select count(*)::int as n from public.match_result_submissions'))).rows[0].n;
      assert.equal(n, 1);
      await ctx.asRole('service_role', d => d.query("update public.players set name = 'X', rank = 4 where id = $1", [s.p.b]));
    });
  });

  test('the same refusals apply to authenticated and anon callers', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await assert.rejects(ctx.as('organiser', d => d.query('update public.players set wins = 5 where id = $1', [s.p.a])), /Official totals/);
      await assert.rejects(ctx.as('owner', d => d.query('update public.players set form = \'["W"]\' where id = $1', [s.p.a])), /Official totals/);
      await assert.rejects(ctx.asRole('anon', d => d.query('update public.players set wins = 5 where id = $1', [s.p.a])), /permission denied/);
      await assert.rejects(ctx.asRole('anon', d => d.query('truncate public.players')), /permission denied|TRUNCATE is not allowed/);
    });
  });
});

describe('baseline league functions do not touch official totals', () => {
  test('create_league, join_league_by_code, update_league_member_role and remove_league_member keep totals intact', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await setOpening(ctx, 'owner', s.p.a, { played: 3, wins: 2, losses: 1 });
      const before = await playerRow(ctx, s.p.a);
      await ctx.as('player.a', d => d.query("select public.create_league('Side League', '2026')"));
      const code = (await ctx.priv(d => d.query('select invite_code from public.leagues where id = $1', [s.la]))).rows[0].invite_code;
      await ctx.priv(d => d.query("insert into auth.users (email, email_confirmed_at) values ('newbie@rackstats.test', now())"));
      await ctx.as('newbie', d => d.query('select public.join_league_by_code($1)', [code]));
      await ctx.as('owner', d => d.query("select public.update_league_member_role($1, $2, 'organiser')", [s.la, s.u.a]));
      await ctx.as('owner', d => d.query('select public.remove_league_member($1, $2)', [s.la, s.u.b]));
      assert.deepEqual(await playerRow(ctx, s.p.a), before);
      await assertInvariant(ctx);
    });
  });
});
