// Helpers for the match-result workflow tests (migrations 0002–0004).
// Everything runs inside inTx(...) and is rolled back. Fixture set-up uses
// ctx.priv (the database owner), like an admin preparing data; every workflow
// action runs as the real user through the real functions.
import assert from 'node:assert/strict';
import { email } from './db.js';

const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (db, sql, params = []) => (await db.query(sql, params)).rows;

// IDs from the staging seed (League A / B). Must be called as the owner role.
export async function seedIds(db) {
  const L = tag => one(db, 'select id from public.leagues where legacy_id = $1', [tag]).then(r => r.id);
  const T = tag => one(db, 'select id from public.teams where legacy_id = $1', [tag]).then(r => r.id);
  const P = tag => one(db, 'select id from public.players where legacy_id = $1', [tag]).then(r => r.id);
  const U = name => one(db, 'select id from auth.users where email = $1', [email(name)]).then(r => r.id);
  return {
    la: await L('seed:A:league'), lb: await L('seed:B:league'),
    red: await T('seed:A:team:red'), blue: await T('seed:A:team:blue'), green: await T('seed:A:team:green'),
    p: {
      organiser: await P('seed:A:player:organiser'), a: await P('seed:A:player:a'), b: await P('seed:A:player:b'),
      p01: await P('seed:A:player:01'), p02: await P('seed:A:player:02'), p03: await P('seed:A:player:03'),
      p04: await P('seed:A:player:04'), p05: await P('seed:A:player:05'),
      out01: await P('seed:B:player:01'), out02: await P('seed:B:player:02')
    },
    u: {
      owner: await U('owner'), organiser: await U('organiser'), a: await U('player.a'),
      b: await U('player.b'), outsider: await U('outsider')
    }
  };
}

// A new confirmed account that is a member of `league` with a linked player.
export async function addLinkedUser(ctx, name, { league, team = null, role = 'player' }) {
  return ctx.priv(async db => {
    const uid = (await one(db, 'insert into auth.users (email, email_confirmed_at) values ($1, now()) returning id', [email(name)])).id;
    await db.query('insert into public.league_members (league_id, user_id, role) values ($1, $2, $3)', [league, uid, role]);
    const pid = (await one(db, 'insert into public.players (league_id, user_id, name, team_id) values ($1, $2, $3, $4) returning id',
      [league, uid, name, team])).id;
    return { uid, pid };
  });
}

// Fixtures (created as the owner role). Default date: 1 hour ago.
export async function newChallenge(ctx, { league, a, b, raceTo = 5, date = null, status = 'Upcoming' }) {
  return ctx.priv(async db => (await one(db,
    `insert into public.challenges (league_id, player_a_id, player_b_id, race_to, match_date, status)
     values ($1, $2, $3, $4, coalesce($5::timestamptz, now() - interval '1 hour'), $6) returning id`,
    [league, a, b, raceTo, date, status])).id);
}
export async function newMatch(ctx, { league, home, away, raceTo = 3, gamesCount = null, date = null, status = 'scheduled' }) {
  return ctx.priv(async db => (await one(db,
    `insert into public.matches (league_id, home_team, away_team, home_team_id, away_team_id, race_to, games_count, match_date, status)
     values ($1, 'Home', 'Away', $2, $3, $4, $5, coalesce($6::timestamptz, now() - interval '1 hour'), $7) returning id`,
    [league, home, away, raceTo, gamesCount, date, status])).id);
}

const J = v => (v == null ? null : JSON.stringify(v));
const call = (ctx, user, sql, params) => ctx.as(user, async db => (await one(db, sql, params)).r);

// --- the real user-facing functions -----------------------------------------
export const submit1v1 = (ctx, user, challengeId, home, away, myStats = null) => call(ctx, user,
  'select public.submit_match_result(p_challenge_id => $1, p_home_score => $2, p_away_score => $3, p_my_stats => $4::jsonb) as r',
  [challengeId, home, away, J(myStats)]);
export const submitTeam = (ctx, user, matchId, home, away, games, myStats = null) => call(ctx, user,
  'select public.submit_match_result(p_match_id => $1, p_home_score => $2, p_away_score => $3, p_games => $4::jsonb, p_my_stats => $5::jsonb) as r',
  [matchId, home, away, J(games), J(myStats)]);
export const myStats = (ctx, user, submissionId, gameNo, stats) => call(ctx, user,
  'select public.submit_my_result_stats($1, $2, $3::jsonb) as r', [submissionId, gameNo, J(stats)]);
export const respond = (ctx, user, submissionId, response, reason = null) => call(ctx, user,
  'select public.respond_to_match_result($1, $2, $3) as r', [submissionId, response, reason]);
export const withdraw = (ctx, user, submissionId, reason = null) => call(ctx, user,
  'select public.withdraw_match_result($1, $2) as r', [submissionId, reason]);
export const review = (ctx, user, submissionId, decision, { override = false, reason = null } = {}) => call(ctx, user,
  'select public.organiser_review_match_result($1, $2, $3, $4) as r', [submissionId, decision, override, reason]);
export const correct = (ctx, user, submissionId, home, away, { games = null, stats = null, reason = 'Organiser correction after review' } = {}) => call(ctx, user,
  'select public.organiser_correct_match_result($1, $2, $3, $4::jsonb, $5::jsonb, $6) as r',
  [submissionId, home, away, J(games), J(stats), reason]);
export const reverse = (ctx, user, submissionId, reason = 'Result entered against the wrong fixture') => call(ctx, user,
  'select public.organiser_reverse_match_result($1, $2) as r', [submissionId, reason]);
export const setOpening = (ctx, user, playerId, stats, reason = 'Imported from last season records') => call(ctx, user,
  'select public.organiser_set_opening_stats($1, $2::jsonb, $3) as r', [playerId, J(stats), reason]);
export const archivePlayer = (ctx, user, playerId, reason = 'Left the league this season') => call(ctx, user,
  'select public.organiser_archive_player($1, $2) as r', [playerId, reason]);
export const restorePlayer = (ctx, user, playerId, reason = 'Rejoined the league this season') => call(ctx, user,
  'select public.organiser_restore_player($1, $2) as r', [playerId, reason]);

// A 1v1 that goes all the way to approval: A submits, B confirms, approver approves.
export async function approved1v1(ctx, challengeId, home, away, { submitter = 'player.a', opponent = 'player.b', approver = 'organiser' } = {}) {
  const id = await submit1v1(ctx, submitter, challengeId, home, away);
  await respond(ctx, opponent, id, 'confirmed');
  await review(ctx, approver, id, 'approve');
  return id;
}

// --- owner-role reads ---------------------------------------------------------
export const version = (ctx, id) => ctx.priv(db => one(db, 'select * from public.match_result_submissions where id = $1', [id]));
export const playerRow = (ctx, id) => ctx.priv(db => one(db,
  `select played, wins, losses, frames_won, frames_lost, golden_breaks, run_out_bnf, dry_breaks,
          successful_breaks, pots_made, shots_taken, form from public.players where id = $1`, [id]));
export const openingRow = (ctx, id) => ctx.priv(db => one(db, 'select * from public.player_opening_stats where player_id = $1', [id]));
export const auditFor = (ctx, submissionId) => ctx.priv(db => all(db,
  'select * from public.result_audit_log where submission_id = $1 order by id', [submissionId]));
export const fixtureRow = (ctx, type, id) => ctx.priv(db => one(db,
  `select * from public.${type === 'challenge' ? 'challenges' : 'matches'} where id = $1`, [id]));

// The totals invariant (plan v4 §6): no drift for any player.
export async function assertInvariant(ctx) {
  const drift = await ctx.priv(db => all(db, 'select * from public.verify_player_totals()'));
  assert.deepEqual(drift, [], 'totals invariant violated: ' + JSON.stringify(drift));
}

export const ZERO = { played: 0, wins: 0, losses: 0, frames_won: 0, frames_lost: 0, golden_breaks: 0,
  run_out_bnf: 0, dry_breaks: 0, successful_breaks: 0, pots_made: 0, shots_taken: 0, form: [] };

export const game = (game_no, home_player_id, away_player_id, home_frames, away_frames) =>
  ({ game_no, home_player_id, away_player_id, home_frames, away_frames });
