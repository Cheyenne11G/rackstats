// Plan v4 §4: exact read visibility (D14) for every result table and the
// result_player_lines view, per reader, before and after league deletion.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS } from '../helpers/db.js';
import { seedIds, addLinkedUser, newChallenge, newMatch, submit1v1, submitTeam, respond, review, game } from '../helpers/results.js';

let db;
before(async () => { db = await buildDb({ migrations: RESULTS }); });

// v1: approved 1v1 (A vs B); v2: disputed 1v1 (A vs C); v3: pending team (Red vs Green).
async function scenario(ctx) {
  const s = await seedIds(ctx.db);
  const c = await addLinkedUser(ctx, 'player.c', { league: s.la, team: s.green });
  const ch1 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
  const v1 = await submit1v1(ctx, 'player.a', ch1, 5, 3, [{ pots_made: 3, shots_taken: 4 }]);
  await respond(ctx, 'player.b', v1, 'confirmed');
  await review(ctx, 'organiser', v1, 'approve');
  const ch2 = await newChallenge(ctx, { league: s.la, a: s.p.a, b: c.pid });
  const v2 = await submit1v1(ctx, 'player.a', ch2, 5, 1, [{ pots_made: 2, shots_taken: 3 }]);
  await respond(ctx, 'player.c', v2, 'disputed', 'Wrong score entirely');
  const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.green, raceTo: 3 });
  const v3 = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.a, s.p.p04, 3, 0)]);
  const leagueAPlayers = (await ctx.priv(d => d.query('select array_agg(id) as ids from public.players where league_id = $1', [s.la]))).rows[0].ids;
  return { s, c, v1, v2, v3, ids: [v1, v2, v3], leagueAPlayers };
}

const runAs = (ctx, who, fn) => (who === 'anon' || who === 'service_role' ? ctx.asRole(who, fn) : ctx.as(who, fn));
const count = async (ctx, who, sql, params) => (await runAs(ctx, who, d => d.query(sql, params))).rows[0].n;

async function visibility(ctx, who, sc) {
  const ids = sc.ids;
  return {
    versions: await count(ctx, who, 'select count(*)::int as n from public.match_result_submissions where id = any($1::uuid[])', [ids]),
    games: await count(ctx, who, 'select count(*)::int as n from public.match_result_games where submission_id = any($1::uuid[])', [ids]),
    stats: await count(ctx, who, 'select count(*)::int as n from public.match_result_player_stats where submission_id = any($1::uuid[])', [ids]),
    responses: await count(ctx, who, 'select count(*)::int as n from public.match_result_responses where submission_id = any($1::uuid[])', [ids]),
    opening: await count(ctx, who, 'select count(*)::int as n from public.player_opening_stats where player_id = any($1::uuid[])', [sc.leagueAPlayers]),
    lines: await count(ctx, who, 'select count(*)::int as n from public.result_player_lines where submission_id = any($1::uuid[])', [ids])
  };
}

describe('read visibility matrix (D14)', () => {
  test('owners, organisers, participants, other players, outsiders and service_role see exactly the intended rows', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const nA = sc.leagueAPlayers.length;
      const all = { versions: 3, games: 1, stats: 2, responses: 2, opening: nA, lines: 2 };
      const expected = {
        owner: all,
        organiser: all,
        'player.a': all,                                                                   // participant in v1, v2, v3
        'player.c': all,                                                                   // v2 opponent; v3 via Green team
        'player.b': { versions: 1, games: 0, stats: 1, responses: 1, opening: nA, lines: 2 }, // approved v1 only
        outsider: { versions: 0, games: 0, stats: 0, responses: 0, opening: 0, lines: 0 },
        service_role: all                                                                  // BYPASSRLS, read-only
      };
      for (const [who, exp] of Object.entries(expected)) {
        assert.deepEqual(await visibility(ctx, who, sc), exp, who);
      }
    });
  });

  test('anon has no access to any result table or the view', async () => {
    await inTx(db, async ctx => {
      for (const t of ['match_result_submissions', 'match_result_games', 'match_result_player_stats', 'match_result_responses',
                       'player_opening_stats', 'result_audit_log', 'result_player_lines']) {
        await assert.rejects(ctx.asRole('anon', d => d.query(`select 1 from public.${t} limit 1`)), /permission denied/, t);
      }
    });
  });

  test('a removed member loses the result tables but keeps the audit rows that list them', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const before = await count(ctx, 'player.c', 'select count(*)::int as n from public.result_audit_log where submission_id = $1', [sc.v2]);
      assert.ok(before >= 2);
      await ctx.as('owner', d => d.query('select public.remove_league_member($1, $2)', [sc.s.la, sc.c.uid]));
      assert.deepEqual(await visibility(ctx, 'player.c', sc), { versions: 0, games: 0, stats: 0, responses: 0, opening: 0, lines: 0 });
      assert.equal(await count(ctx, 'player.c', 'select count(*)::int as n from public.result_audit_log where submission_id = $1', [sc.v2]), before);
    });
  });

  test('audit rows: admins see the league, players only rows that list them', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const total = (await ctx.priv(d => d.query('select count(*)::int as n from public.result_audit_log where league_id = $1', [sc.s.la]))).rows[0].n;
      const q = 'select count(*)::int as n from public.result_audit_log where league_id = $1';
      assert.equal(await count(ctx, 'owner', q, [sc.s.la]), total);
      assert.equal(await count(ctx, 'organiser', q, [sc.s.la]), total);
      const forB = (await ctx.priv(d => d.query('select count(*)::int as n from public.result_audit_log where league_id = $1 and $2 = any(participant_user_ids)', [sc.s.la, sc.s.u.b]))).rows[0].n;
      assert.equal(await count(ctx, 'player.b', q, [sc.s.la]), forB);
      assert.equal(await count(ctx, 'player.b', 'select count(*)::int as n from public.result_audit_log where submission_id = any($1::uuid[])', [[sc.v2, sc.v3]]), 0);
      assert.equal(await count(ctx, 'outsider', q, [sc.s.la]), 0);
    });
  });

  test('after league deletion: participants keep their audit rows, admins lose access, league_deleted is privileged only', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      const mine = 'select count(*)::int as n from public.result_audit_log where league_id = $1 and submission_id is not null';
      const aBefore = await count(ctx, 'player.a', mine, [sc.s.la]);
      await ctx.priv(d => d.query('delete from public.leagues where id = $1', [sc.s.la]));
      const aAfter = await count(ctx, 'player.a', mine, [sc.s.la]);
      assert.equal(aAfter, aBefore + 3, 'previous rows plus one submission_deleted snapshot per version');
      // The organiser is on the Red roster, so (F1) is listed on v3 only: submitted + submission_deleted.
      assert.equal(await count(ctx, 'organiser', mine, [sc.s.la]), 2, 'organiser keeps only the v3 rows (Red roster)');
      assert.equal(await count(ctx, 'organiser', 'select count(*)::int as n from public.result_audit_log where submission_id = any($1::uuid[])', [[sc.v1, sc.v2]]), 0);
      assert.equal(await count(ctx, 'owner', 'select count(*)::int as n from public.result_audit_log where league_id = $1', [sc.s.la]), 0);
      const del = "select count(*)::int as n from public.result_audit_log where league_id = $1 and action = 'league_deleted'";
      for (const who of ['owner', 'organiser', 'player.a', 'player.b']) assert.equal(await count(ctx, who, del, [sc.s.la]), 0, who);
      assert.equal(await count(ctx, 'service_role', del, [sc.s.la]), 1);
    });
  });
});

describe('integrity of league scoping', () => {
  test('a child row cannot point at a version or player of another league (composite foreign keys)', async () => {
    await inTx(db, async ctx => {
      const sc = await scenario(ctx);
      await assert.rejects(ctx.priv(d => d.query(
        `insert into public.match_result_games (submission_id, league_id, game_no, home_player_id, away_player_id, home_frames, away_frames)
         values ($1, $2, 2, $3, $4, 3, 0)`, [sc.v3, sc.s.lb, sc.s.p.a, sc.s.p.p04])), /mrg_submission_fkey/);
      await assert.rejects(ctx.priv(d => d.query(
        `insert into public.match_result_games (submission_id, league_id, game_no, home_player_id, away_player_id, home_frames, away_frames)
         values ($1, $2, 2, $3, $4, 3, 0)`, [sc.v3, sc.s.la, sc.s.p.a, sc.s.p.out01])), /mrg_away_player_fkey/);
    });
  });

  test('only SELECT policies exist on the result tables', async () => {
    const rows = (await db.query(`select tablename, policyname, cmd, roles::text as roles from pg_policies
      where schemaname = 'public' and tablename in ('match_result_submissions', 'match_result_games', 'match_result_player_stats',
        'match_result_responses', 'player_opening_stats', 'result_audit_log') order by tablename, policyname`)).rows;
    assert.deepEqual(rows.map(r => `${r.tablename}: ${r.policyname} [${r.cmd} ${r.roles}]`), [
      'match_result_games: Visible with parent result version [SELECT {authenticated}]',
      'match_result_player_stats: Visible with parent result version [SELECT {authenticated}]',
      'match_result_responses: Visible with parent result version [SELECT {authenticated}]',
      'match_result_submissions: Admins and participants see all result versions [SELECT {authenticated}]',
      'match_result_submissions: Members see approved results [SELECT {authenticated}]',
      'player_opening_stats: Visible with player [SELECT {authenticated}]',
      'result_audit_log: Read result audit [SELECT {authenticated}]'
    ]);
  });
});
