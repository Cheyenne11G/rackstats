// Official totals = opening + approved results (plan v4 §2, §6): exact totals
// for 1v1 and team fixtures (D6), opening stats for every new player (R2),
// audited opening-stat editing (D7) with safeguard S1, drift detection, and a
// randomised sequence checked against an independent JavaScript model.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDb, inTx, RESULTS } from '../helpers/db.js';
import {
  seedIds, addLinkedUser, newChallenge, newMatch, submit1v1, submitTeam, myStats, respond, withdraw,
  review, correct, reverse, setOpening, approved1v1, playerRow, openingRow, assertInvariant, game, ZERO
} from '../helpers/results.js';

let db;
before(async () => { db = await buildDb({ migrations: RESULTS }); });

describe('totals from approved results', () => {
  test('1v1: exact totals, stats and form for both players', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 5 });
      const id = await submit1v1(ctx, 'player.a', c, 5, 3,
        [{ golden_breaks: 1, run_out_bnf: 1, successful_breaks: 3, dry_breaks: 1, pots_made: 30, shots_taken: 41 }]);
      await myStats(ctx, 'player.b', id, null, { successful_breaks: 2, dry_breaks: 2, pots_made: 18, shots_taken: 35 });
      await respond(ctx, 'player.b', id, 'confirmed');
      await review(ctx, 'organiser', id, 'approve');
      assert.deepEqual(await playerRow(ctx, s.p.a), { ...ZERO, played: 1, wins: 1, frames_won: 5, frames_lost: 3,
        golden_breaks: 1, run_out_bnf: 1, dry_breaks: 1, successful_breaks: 3, pots_made: 30, shots_taken: 41, form: ['W'] });
      assert.deepEqual(await playerRow(ctx, s.p.b), { ...ZERO, played: 1, losses: 1, frames_won: 3, frames_lost: 5,
        dry_breaks: 2, successful_breaks: 2, pots_made: 18, shots_taken: 35, form: ['L'] });
      await assertInvariant(ctx);
    });
  });

  test('team: a player in two games counts two games; frames summed; form per game in game order', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3, gamesCount: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 2, 1,
        [game(1, s.p.a, s.p.b, 3, 1), game(2, s.p.p01, s.p.p02, 3, 2), game(3, s.p.a, s.p.p03, 0, 3)],
        [{ game_no: 1, golden_breaks: 1, successful_breaks: 2, pots_made: 12, shots_taken: 15 },
         { game_no: 3, dry_breaks: 1, pots_made: 2, shots_taken: 9 }]);
      await myStats(ctx, 'player.b', id, 1, { successful_breaks: 1, pots_made: 5, shots_taken: 12 });
      await respond(ctx, 'player.b', id, 'confirmed');
      await review(ctx, 'owner', id, 'approve'); // organiser is on Red (D5)
      assert.deepEqual(await playerRow(ctx, s.p.a), { ...ZERO, played: 2, wins: 1, losses: 1, frames_won: 3, frames_lost: 4,
        golden_breaks: 1, successful_breaks: 2, dry_breaks: 1, pots_made: 14, shots_taken: 24, form: ['W', 'L'] });
      assert.deepEqual(await playerRow(ctx, s.p.p01), { ...ZERO, played: 1, wins: 1, frames_won: 3, frames_lost: 2, form: ['W'] });
      assert.deepEqual(await playerRow(ctx, s.p.b), { ...ZERO, played: 1, losses: 1, frames_won: 1, frames_lost: 3,
        successful_breaks: 1, pots_made: 5, shots_taken: 12, form: ['L'] });
      assert.deepEqual(await playerRow(ctx, s.p.p03), { ...ZERO, played: 1, wins: 1, frames_won: 3, form: ['W'] });
      const f = await ctx.priv(d => d.query('select home_score, away_score, status from public.matches where id = $1', [m]));
      assert.deepEqual(f.rows[0], { home_score: 2, away_score: 1, status: 'Finished' });
      // "not recorded" markers (D9)
      const lines = (await ctx.priv(d => d.query(
        'select game_no, player_id, stats_recorded from public.result_player_lines where submission_id = $1 order by game_no, side desc', [id]))).rows;
      assert.deepEqual(lines.map(l => [l.game_no, l.player_id === s.p.a ? 'a' : l.player_id === s.p.b ? 'b' : 'x', l.stats_recorded]),
        [[1, 'a', true], [1, 'b', true], [2, 'x', false], [2, 'x', false], [3, 'a', true], [3, 'x', false]]);
      await assertInvariant(ctx);
    });
  });

  test('a team move after approval does not change totals; recomputation is idempotent', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const m = await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3 });
      const id = await submitTeam(ctx, 'player.a', m, 1, 0, [game(1, s.p.a, s.p.b, 3, 1)]);
      await respond(ctx, 'player.b', id, 'confirmed');
      await review(ctx, 'owner', id, 'approve');
      const before = await playerRow(ctx, s.p.a);
      await ctx.as('organiser', d => d.query('update public.players set team_id = $1 where id = $2', [s.green, s.p.a]));
      await ctx.priv(d => d.query('select public._recompute_player_totals($1::uuid[])', [[s.p.a, s.p.b]]));
      await ctx.priv(d => d.query('select public._recompute_player_totals($1::uuid[])', [[s.p.a, s.p.b]]));
      assert.deepEqual(await playerRow(ctx, s.p.a), before);
      await assertInvariant(ctx);
    });
  });

  test('verify_player_totals reports drift and recomputation repairs it', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await ctx.priv(d => d.query('update public.players set wins = 99 where id = $1', [s.p.a])); // owner-only path (plan §10)
      const drift = (await ctx.priv(d => d.query('select field, stored, expected from public.verify_player_totals()'))).rows;
      assert.deepEqual(drift, [{ field: 'wins', stored: '99', expected: '0' }]);
      await ctx.priv(d => d.query('select public._recompute_player_totals($1::uuid[])', [[s.p.a]]));
      await assertInvariant(ctx);
    });
  });
});

describe('opening stats for every player (R2)', () => {
  test('players created by joining, by an organiser and by the seed all get a zero opening row', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const n = await ctx.priv(async d => (await d.query(
        'select count(*)::int as p, (select count(*)::int from public.player_opening_stats) as o from public.players')).rows[0]);
      assert.equal(n.p, n.o);
      const code = await ctx.priv(async d => (await d.query('select invite_code from public.leagues where id = $1', [s.la])).rows[0].invite_code);
      await ctx.priv(d => d.query("insert into auth.users (email, email_confirmed_at) values ('joiner@rackstats.test', now())"));
      await ctx.as('joiner', d => d.query('select public.join_league_by_code($1)', [code]));
      const joined = await ctx.priv(async d => (await d.query(
        "select p.id from public.players p join auth.users u on u.id = p.user_id where u.email = 'joiner@rackstats.test'")).rows[0].id);
      const added = await ctx.as('organiser', async d => (await d.query(
        "insert into public.players (league_id, name, team_id) values ($1, 'Walk-in Player', $2) returning id", [s.la, s.red])).rows[0].id);
      for (const id of [joined, added]) {
        const o = await openingRow(ctx, id);
        assert.deepEqual([o.played, o.wins, o.frames_won, o.pots_made, o.form], [0, 0, 0, 0, []]);
        const log = (await ctx.priv(d => d.query(
          "select action from public.result_audit_log where details->>'player_id' = $1", [id]))).rows;
        assert.deepEqual(log, [{ action: 'opening_stats_initialised' }]);
      }
      await assertInvariant(ctx);
    });
  });

  test('API roles cannot create a player with non-zero totals; the owner role keeps them as the opening balance', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const ins = "insert into public.players (league_id, name, played, wins) values ($1, 'Imported', 12, 7) returning id";
      await assert.rejects(ctx.as('organiser', d => d.query(ins, [s.la])), /New players start at zero/);
      await assert.rejects(ctx.asRole('service_role', d => d.query(ins, [s.la])), /New players start at zero/);
      const id = await ctx.priv(async d => (await d.query(ins, [s.la])).rows[0].id);
      const o = await openingRow(ctx, id);
      assert.deepEqual([o.played, o.wins], [12, 7]);
      await assertInvariant(ctx);
    });
  });

  test('Edit player keeps working when totals are re-sent unchanged; changing them is refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const row = await playerRow(ctx, s.p.a);
      // Same shape as the frontend edit-player payload (src/RackStats.jsx).
      await ctx.as('organiser', d => d.query(
        `update public.players set name = 'Renamed A', team_id = $2, email = null, rank = 3, played = $3, wins = $4, losses = $5,
           frames_won = $6, frames_lost = $7, golden_breaks = $8, run_out_bnf = $9, dry_breaks = $10, successful_breaks = $11,
           pots_made = $12, shots_taken = $13 where id = $1`,
        [s.p.a, s.red, row.played, row.wins, row.losses, row.frames_won, row.frames_lost, row.golden_breaks,
         row.run_out_bnf, row.dry_breaks, row.successful_breaks, row.pots_made, row.shots_taken]));
      await assert.rejects(ctx.as('organiser', d => d.query('update public.players set wins = wins + 1 where id = $1', [s.p.a])),
        /Use opening stats to change/);
    });
  });
});

describe('opening-stat editing (D7) and safeguard S1', () => {
  test('an organiser edits another player: audited before/after, totals recomputed', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await setOpening(ctx, 'organiser', s.p.a, { played: 10, wins: 6, losses: 4, frames_won: 40, frames_lost: 30, form: ['W', 'L'] });
      assert.deepEqual(await playerRow(ctx, s.p.a), { ...ZERO, played: 10, wins: 6, losses: 4, frames_won: 40, frames_lost: 30, form: ['W', 'L'] });
      const log = (await ctx.priv(d => d.query(
        "select action, reason, actor_role, details from public.result_audit_log where action = 'opening_stats_changed'"))).rows;
      assert.equal(log.length, 1);
      assert.equal(log[0].actor_role, 'organiser');
      assert.equal(log[0].details.before.wins, 0);
      assert.equal(log[0].details.after.wins, 6);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 2);
      const a = await playerRow(ctx, s.p.a);
      assert.deepEqual([a.played, a.wins, a.frames_won, a.form], [11, 7, 45, ['W', 'L', 'W']]);
      await assertInvariant(ctx);
    });
  });

  test('S1: nobody edits the opening stats of their own linked player — organiser or owner', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.organiser, { wins: 5, played: 5 }), /your own player profile/);
      const own = await ctx.priv(async d => (await d.query(
        "insert into public.players (league_id, user_id, name) values ($1, $2, 'Owner Player') returning id", [s.la, s.u.owner])).rows[0].id);
      await assert.rejects(setOpening(ctx, 'owner', own, { wins: 5, played: 5 }), /your own player profile/);
      await setOpening(ctx, 'owner', s.p.organiser, { wins: 5, played: 5 }); // another admin can
      await setOpening(ctx, 'organiser', own, { wins: 1, played: 1 });
      assert.equal((await playerRow(ctx, s.p.organiser)).wins, 5);
      assert.equal((await playerRow(ctx, own)).wins, 1);
    });
  });

  test('players and outsiders cannot edit opening stats; invalid values and short reasons are refused', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await assert.rejects(setOpening(ctx, 'player.b', s.p.a, { wins: 1, played: 1 }), /Only league owners and organisers/);
      await assert.rejects(setOpening(ctx, 'outsider', s.p.a, { wins: 1, played: 1 }), /Only league owners and organisers/);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.a, { wins: -1 }), /whole number of 0 or more/);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.a, { wins: 1 }), /Wins plus losses cannot exceed/);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.a, { golden: 1 }), /Unknown opening statistic/);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.a, { golden_breaks: 2, successful_breaks: 2, frames_won: 1, frames_lost: 1 }), /Golden breaks \(2\) cannot exceed frames won \(1\)/);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.a, { form: ['W', 'D'] }), /list of "W" and "L"/);
      await assert.rejects(setOpening(ctx, 'organiser', s.p.a, { wins: 1, played: 1 }, 'short'), /at least 10/);
      await assertInvariant(ctx);
    });
  });
});

// ---------------------------------------------------------------------------
// Randomised sequence vs an independent model. The model never reads the
// database's derived data: it tracks which result each fixture currently has.
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('randomised approve / correct / reject / reverse sequence', () => {
  test('database totals always equal the independent model', async () => {
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const rnd = mulberry32(20261119);
      const pick = n => Math.floor(rnd() * n);
      const hours = h => new Date(Date.now() - h * 3600e3).toISOString();
      const opening = { played: 10, wins: 6, losses: 4, frames_won: 40, frames_lost: 30, form: ['W', 'L'] };
      await setOpening(ctx, 'owner', s.p.a, opening);

      const fx = [
        { type: 'challenge', id: await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 5, date: hours(5) }), race: 5, date: 5 },
        { type: 'challenge', id: await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: hours(4) }), race: 3, date: 4 },
        { type: 'match', id: await newMatch(ctx, { league: s.la, home: s.red, away: s.blue, raceTo: 3, date: hours(3) }), race: 3, date: 3 }
      ];
      for (const f of fx) { f.approved = null; f.approvedId = null; }

      const randomResult = f => {
        if (f.type === 'challenge') {
          const loser = pick(f.race);
          const homeWins = rnd() < 0.5;
          const k = pick(10);
          return { home: homeWins ? f.race : loser, away: homeWins ? loser : f.race, stats: { pots_made: k, shots_taken: k + 3 } };
        }
        const g = (no, h, a) => { const hw = rnd() < 0.5; const l = pick(f.race); return game(no, h, a, hw ? f.race : l, hw ? l : f.race); };
        const games = [g(1, s.p.a, s.p.b), g(2, s.p.p01, s.p.p02), g(3, s.p.a, s.p.p02)];
        const hw = games.filter(x => x.home_frames > x.away_frames).length;
        return { home: hw, away: games.length - hw, games };
      };
      const submitR = (f, r) => f.type === 'challenge'
        ? submit1v1(ctx, 'player.a', f.id, r.home, r.away, [r.stats])
        : submitTeam(ctx, 'player.a', f.id, r.home, r.away, r.games);
      const correctR = (f, id, r) => correct(ctx, 'owner', id, r.home, r.away, { games: r.games ?? null });

      for (let step = 0; step < 45; step++) {
        const f = fx[pick(fx.length)];
        const roll = pick(4);
        if (!f.approved) {
          const r = randomResult(f);
          const id = await submitR(f, r);
          if (roll === 0) { await respond(ctx, 'player.b', id, 'confirmed'); await review(ctx, 'owner', id, 'approve'); f.approved = r; f.approvedId = id; }
          else if (roll === 1) { await respond(ctx, 'player.b', id, 'disputed', 'Score is wrong'); await review(ctx, 'owner', id, 'approve', { override: true, reason: 'Organiser checked the scoresheet' }); f.approved = r; f.approvedId = id; }
          else if (roll === 2) { await review(ctx, 'owner', id, 'reject', { reason: 'Scoresheet does not match' }); }
          else { await withdraw(ctx, 'player.a', id, 'Submitted by mistake'); }
        } else {
          if (roll <= 1) {
            const r = randomResult(f);
            if (f.type === 'challenge') r.stats = f.approved.stats; // carried over by the correction
            const id = await correctR(f, f.approvedId, r);
            await respond(ctx, 'player.a', id, 'confirmed');
            await respond(ctx, 'player.b', id, 'confirmed');
            await review(ctx, 'owner', id, 'approve');
            f.approved = r; f.approvedId = id;
          } else if (roll === 2) {
            const id = await correctR(f, f.approvedId, randomResult(f));
            await review(ctx, 'owner', id, 'reject', { reason: 'Correction not supported' });
          } else {
            await reverse(ctx, 'owner', f.approvedId);
            f.approved = null; f.approvedId = null;
          }
        }

        // Model: opening + every currently approved result, form by fixture date then game.
        const model = new Map([s.p.a, s.p.b, s.p.p01, s.p.p02].map(p => [p, { ...ZERO, form: [] }]));
        Object.assign(model.get(s.p.a), { ...opening, golden_breaks: 0, run_out_bnf: 0, dry_breaks: 0, successful_breaks: 0, pots_made: 0, shots_taken: 0, form: [...opening.form] });
        const lines = [];
        for (const f2 of fx.filter(x => x.approved).sort((x, y) => y.date - x.date)) {
          if (f2.type === 'challenge') {
            const { home, away, stats } = f2.approved;
            lines.push({ p: s.p.a, fw: home, fl: away, pots: stats.pots_made, shots: stats.shots_taken });
            lines.push({ p: s.p.b, fw: away, fl: home, pots: 0, shots: 0 });
          } else {
            for (const g of f2.approved.games) {
              lines.push({ p: g.home_player_id, fw: g.home_frames, fl: g.away_frames, pots: 0, shots: 0 });
              lines.push({ p: g.away_player_id, fw: g.away_frames, fl: g.home_frames, pots: 0, shots: 0 });
            }
          }
        }
        for (const l of lines) {
          const m = model.get(l.p);
          m.played++; if (l.fw > l.fl) m.wins++; else m.losses++;
          m.frames_won += l.fw; m.frames_lost += l.fl; m.pots_made += l.pots; m.shots_taken += l.shots;
          m.form.push(l.fw > l.fl ? 'W' : 'L');
        }
        for (const [p, expected] of model) {
          assert.deepEqual(await playerRow(ctx, p), expected, `step ${step}, player ${p}`);
        }
      }
      await assertInvariant(ctx);
    });
  });
});
