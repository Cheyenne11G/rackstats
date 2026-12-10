// Migration 0020: verifying imported historical results through the normal
// result workflow. Imported rows never change; every decision is an
// append-only action; only an approved version changes fixtures and totals.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot, LIVE_SEQUENCE, MIGRATION_0020, DOWN_0020,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016,
  MIGRATION_0017, MIGRATION_0018, MIGRATION_0019
} from '../helpers/db.js';
import { seedIds, newChallenge, respond, review, withdraw } from '../helpers/results.js';
import { readFileSync } from 'node:fs';

const VERIFY = readFileSync(new URL('../../supabase/checks/verify_0020.sql', import.meta.url), 'utf8');

const BEFORE = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015,
  MIGRATION_0016, MIGRATION_0017, MIGRATION_0019, MIGRATION_0018];
const refused = (p, re) => assert.rejects(p, e => { assert.match(e.message, re); return true; });
const as = (ctx, who, sql, params = []) => (who === 'anon' ? ctx.asRole('anon', d => d.query(sql, params)) : ctx.as(who, d => d.query(sql, params)));
const one = async (ctx, who, sql, params) => (await as(ctx, who, sql, params)).rows[0]?.r;
const priv = async (ctx, sql, params = []) => (await ctx.priv(d => d.query(sql, params))).rows;

const importResults = async (ctx, league, rows) => {
  const r = await one(ctx, 'owner', 'select public.import_apply($1, $2, $3, $4, $5::jsonb, $6) r', [league, 'results', 'csv', null, JSON.stringify(rows), null]);
  const ids = await priv(ctx, 'select id from public.league_import_results where import_id = $1 order by home_name, away_name, played_on', [r.import_id]);
  return { summary: r, ids: ids.map(x => x.id) };
};
const AB = { home: 'Test Player A', away: 'Test Player B', date: '2026-01-15', home_score: 3, away_score: 1 };
const link = (ctx, who, id, ch) => one(ctx, who, 'select public.organiser_link_imported_result($1, $2) r', [id, ch]);
const submit = (ctx, who, id, { ch = null, race = null, note = null } = {}) =>
  one(ctx, who, 'select public.organiser_submit_imported_result($1, $2, $3, $4) r', [id, ch, race, note]);
const dismiss = (ctx, who, id, reason) => one(ctx, who, 'select public.organiser_dismiss_imported_result($1, $2) r', [id, reason]);
const list = (ctx, who, league) => one(ctx, who, 'select public.league_imported_results($1) r', [league]);
const stateOf = async (ctx, league, id) => (await list(ctx, 'organiser', league)).find(x => x.id === id);
const totals = (ctx, ids) => priv(ctx, 'select id, played, wins, losses, frames_won, frames_lost from public.players where id = any($1) order by id', [ids]);
const version = async (ctx, id) => (await priv(ctx, 'select challenge_id, home_score, away_score, status, created_via, required_sides, submitted_by_player_id from public.match_result_submissions where id = $1', [id]))[0];
const auditActions = async (ctx, ch) => (await priv(ctx, 'select action from public.result_audit_log where fixture_id = $1 order by id', [ch])).map(x => x.action);

describe('0020 security', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('only the league\'s owner and organisers can list, link, submit or dismiss; anon cannot call at all', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      for (const who of ['player.a', 'player.b', 'outsider']) {
        await refused(submit(ctx, who, id, { race: 3 }), /Imported result not found/);
        await refused(link(ctx, who, id, null), /Imported result not found/);
        await refused(dismiss(ctx, who, id, 'Not a real result at all'), /Imported result not found/);
        await refused(list(ctx, who, s.la), /Only league owners and organisers/);
      }
      for (const sql of ['select public.league_imported_results($1)', 'select public.organiser_submit_imported_result($1, null, 3, null)',
        'select public.organiser_dismiss_imported_result($1, \'reason given here\')']) {
        await refused(as(ctx, 'anon', sql, [sql.includes('league_imported') ? s.la : id]), /permission denied/);
      }
      await refused(as(ctx, 'organiser', 'select rackstats_private.import_result_state($1)', [id]), /permission denied/);
      assert.equal((await list(ctx, 'owner', s.la)).length, 1);
      assert.equal((await list(ctx, 'organiser', s.la))[0].state, 'unverified');
    });
  });

  test('the decisions table: no API access, service_role read-only, append-only even for the owner', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      await dismiss(ctx, 'organiser', id, 'Duplicate of a result already entered');
      await refused(as(ctx, 'organiser', 'select * from public.league_import_result_actions'), /permission denied/);
      await refused(as(ctx, 'organiser', "insert into public.league_import_result_actions (league_id, result_id, action, reason, actor_user_id) values ($1, $2, 'dismissed', 'x', $3)", [s.la, id, s.u.organiser]), /permission denied/);
      assert.equal((await ctx.asRole('service_role', d => d.query('select count(*)::int n from public.league_import_result_actions'))).rows[0].n, 1);
      await refused(ctx.asRole('service_role', d => d.query('delete from public.league_import_result_actions')), /permission denied/);
      await refused(ctx.priv(d => d.query("update public.league_import_result_actions set reason = 'changed'")), /append-only/);
      await refused(ctx.priv(d => d.query('delete from public.league_import_result_actions')), /append-only/);
      await refused(ctx.priv(d => d.query('truncate public.league_import_result_actions')), /append-only/);
      await refused(ctx.priv(d => d.query("update public.league_import_results set home_score = 9")), /append-only/);
    });
  });

  test('0018 import history: service_role read-only and TRUNCATE blocked for everyone', async () => {
    await inTx(db, async ctx => {
      for (const t of ['league_imports', 'league_import_results']) {
        assert.deepEqual((await ctx.priv(d => d.query(`select has_table_privilege('service_role', 'public.${t}', 'SELECT') r,
          has_table_privilege('service_role', 'public.${t}', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') w`))).rows[0], { r: true, w: false }, t);
        await refused(ctx.asRole('service_role', d => d.query(`truncate public.${t} cascade`)), /permission denied/);
        await refused(ctx.priv(d => d.query(`truncate public.${t} cascade`)), /append-only/);
      }
    });
  });

  test('team historical results stay read-only', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [{ home: 'Test Team Red', away: 'Test Team Blue', type: 'team', date: '2026-01-15', home_score: 4, away_score: 2 }]);
      await refused(submit(ctx, 'organiser', id, { race: 4 }), /Team historical results are read-only/);
      await refused(link(ctx, 'organiser', id, null), /Team historical results are read-only/);
    });
  });
});

describe('0020 verification through the normal workflow', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('unmatched result: submit creates a past fixture and a version needing BOTH players; nothing official changes yet', async () => {
    await inTx(db, async ctx => {
      const before = await totals(ctx, [s.p.a, s.p.b]);
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      const imported = await priv(ctx, 'select * from public.league_import_results where id = $1', [id]);
      assert.equal(imported[0].challenge_id, null, 'no matching fixture');
      await refused(submit(ctx, 'organiser', id), /Set the race-to value for the new fixture/);
      await refused(submit(ctx, 'organiser', id, { race: 5 }), /winner must reach the race-to value of 5/);
      const vid = await submit(ctx, 'organiser', id, { race: 3, note: 'From the 2025 paper score sheets' });
      const v = await version(ctx, vid);
      assert.deepEqual({ ...v, challenge_id: undefined }, { challenge_id: undefined, home_score: 3, away_score: 1, status: 'pending_confirmation',
        created_via: 'organiser_import', required_sides: ['home', 'away'], submitted_by_player_id: null });
      const ch = (await priv(ctx, "select player_a_id, player_b_id, race_to, status, score_a, score_b, match_date::date::text d from public.challenges where id = $1", [v.challenge_id]))[0];
      assert.deepEqual(ch, { player_a_id: s.p.a, player_b_id: s.p.b, race_to: 3, status: 'Upcoming', score_a: 0, score_b: 0, d: '2026-01-15' });
      assert.deepEqual(await totals(ctx, [s.p.a, s.p.b]), before, 'totals unchanged until approval');
      assert.deepEqual(await priv(ctx, 'select * from public.league_import_results where id = $1', [id]), imported, 'imported row unchanged');
      const st = await stateOf(ctx, s.la, id);
      assert.equal(st.state, 'awaiting_confirmation');
      assert.equal(st.submission_id, vid);
      const audit = (await priv(ctx, "select action, actor_role, reason, details from public.result_audit_log where submission_id = $1", [vid]))[0];
      assert.equal(audit.action, 'submitted');
      assert.equal(audit.reason, 'From the 2025 paper score sheets');
      assert.equal(audit.details.source, 'historical_import');
      assert.equal(audit.details.import_result_id, id);
      assert.equal(audit.details.fixture_created, true);
      // Already in the workflow: no second submission, link or dismissal.
      await refused(submit(ctx, 'organiser', id, { race: 3 }), /already in the result workflow/);
      await refused(dismiss(ctx, 'organiser', id, 'Changed my mind about it'), /not in the result workflow/);
    });
  });

  test('both players confirm, an organiser approves: fixture finished, totals and standings updated, full audit trail', async () => {
    await inTx(db, async ctx => {
      const before = await totals(ctx, [s.p.a, s.p.b]);
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      const vid = await submit(ctx, 'organiser', id, { race: 3 });
      await respond(ctx, 'player.a', vid, 'confirmed');
      assert.equal((await version(ctx, vid)).status, 'pending_confirmation', 'one side is not enough');
      await refused(review(ctx, 'owner', vid, 'approve'), /needs an explicit override/);
      await respond(ctx, 'player.b', vid, 'confirmed');
      assert.equal((await stateOf(ctx, s.la, id)).state, 'confirmed');
      await review(ctx, 'owner', vid, 'approve');
      const v = await version(ctx, vid);
      assert.equal(v.status, 'approved');
      const ch = (await priv(ctx, 'select status, score_a, score_b from public.challenges where id = $1', [v.challenge_id]))[0];
      assert.deepEqual(ch, { status: 'Finished', score_a: 3, score_b: 1 });
      const after = await totals(ctx, [s.p.a, s.p.b]);
      const a0 = before.find(x => x.id === s.p.a), a1 = after.find(x => x.id === s.p.a);
      const b0 = before.find(x => x.id === s.p.b), b1 = after.find(x => x.id === s.p.b);
      assert.deepEqual([a1.played - a0.played, a1.wins - a0.wins, a1.frames_won - a0.frames_won, a1.frames_lost - a0.frames_lost], [1, 1, 3, 1]);
      assert.deepEqual([b1.played - b0.played, b1.losses - b0.losses, b1.frames_won - b0.frames_won], [1, 1, 1]);
      assert.deepEqual(await auditActions(ctx, v.challenge_id), ['submitted', 'confirmed', 'confirmed', 'approved']);
      assert.equal((await stateOf(ctx, s.la, id)).state, 'verified');
      await refused(submit(ctx, 'organiser', id), /already verified/);
      assert.equal((await priv(ctx, 'select count(*)::int n from public.verify_player_totals()'))[0].n, 0, 'no drift');
    });
  });

  test('dispute: approval needs the existing override with a reason; the override is audited', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      const vid = await submit(ctx, 'organiser', id, { race: 3 });
      await respond(ctx, 'player.a', vid, 'confirmed');
      await respond(ctx, 'player.b', vid, 'disputed', 'It was 3-2');
      assert.equal((await stateOf(ctx, s.la, id)).state, 'disputed');
      await refused(review(ctx, 'owner', vid, 'approve'), /needs an explicit override/);
      await refused(review(ctx, 'owner', vid, 'approve', { override: true, reason: 'short' }), /at least 10 characters/);
      await review(ctx, 'owner', vid, 'approve', { override: true, reason: 'Checked the original paper score sheet' });
      const v = await version(ctx, vid);
      assert.equal(v.status, 'approved');
      const last = (await priv(ctx, 'select action, reason from public.result_audit_log where submission_id = $1 order by id desc limit 1', [vid]))[0];
      assert.deepEqual(last, { action: 'approved_override', reason: 'Checked the original paper score sheet' });
      assert.equal((await stateOf(ctx, s.la, id)).state, 'verified');
    });
  });

  test('self-override: the submitting organiser cannot override-approve a disputed import; another owner or organiser can', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      const vid = await submit(ctx, 'organiser', id, { race: 3 });
      await respond(ctx, 'player.a', vid, 'confirmed');
      await respond(ctx, 'player.b', vid, 'disputed', 'It was 3-2');
      await refused(review(ctx, 'organiser', vid, 'approve', { override: true, reason: 'I checked the paper score sheet myself' }),
        /You submitted this imported result, so another owner or organiser must approve it with an override/);
      assert.equal((await version(ctx, vid)).status, 'disputed', 'nothing changed');
      assert.deepEqual(await auditActions(ctx, (await version(ctx, vid)).challenge_id), ['submitted', 'confirmed', 'disputed']);
      await review(ctx, 'owner', vid, 'approve', { override: true, reason: 'Checked the original paper score sheet' });
      assert.equal((await version(ctx, vid)).status, 'approved');
    });
  });

  test('self-override rule: unconfirmed counts too; a result BOTH players confirmed can still be approved by its submitter; rejection is allowed', async () => {
    await inTx(db, async ctx => {
      const { ids: [one, two, three] } = await importResults(ctx, s.la, [AB, { ...AB, date: '2026-01-16' }, { ...AB, date: '2026-01-17' }]);
      const v1 = await submit(ctx, 'organiser', one, { race: 3 });
      await refused(review(ctx, 'organiser', v1, 'approve', { override: true, reason: 'Nobody has replied for two weeks' }), /another owner or organiser/);
      const v2 = await submit(ctx, 'organiser', two, { race: 3 });
      await respond(ctx, 'player.a', v2, 'confirmed');
      await respond(ctx, 'player.b', v2, 'confirmed');
      await review(ctx, 'organiser', v2, 'approve');
      assert.equal((await version(ctx, v2)).status, 'approved');
      const v3 = await submit(ctx, 'organiser', three, { race: 3 });
      await respond(ctx, 'player.b', v3, 'disputed', 'Never played');
      await review(ctx, 'organiser', v3, 'reject', { reason: 'Disputed and cannot be checked' });
      assert.equal((await stateOf(ctx, s.la, three)).state, 'returned');
    });
  });

  test('link to an existing fixture: scores follow the fixture\'s player order; bad fixtures are refused', async () => {
    await inTx(db, async ctx => {
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 4, date: '2026-02-01T19:00:00Z' });
      const other = await newChallenge(ctx, { league: s.la, a: s.p.p01, b: s.p.p02, raceTo: 4, date: '2026-02-01T19:00:00Z' });
      const outside = await newChallenge(ctx, { league: s.lb, a: s.p.out01, b: s.p.out02, raceTo: 4, date: '2026-02-01T19:00:00Z' });
      const cancelled = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 4, date: '2026-02-03T19:00:00Z', status: 'Cancelled' });
      const future = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 4, date: '2030-01-01T19:00:00Z' });
      const { summary, ids: [id] } = await importResults(ctx, s.la, [{ home: 'Test Player B', away: 'Test Player A', date: '2026-02-01', home_score: 2, away_score: 4 }]);
      assert.equal(summary.imported[0].matched_fixture, true, 'exactly one fixture on that date: linked at import');
      await refused(link(ctx, 'organiser', id, other), /different players/);
      await refused(link(ctx, 'organiser', id, outside), /not found in this league/);
      await refused(link(ctx, 'organiser', id, cancelled), /cancelled/);
      await link(ctx, 'organiser', id, future);
      assert.equal((await stateOf(ctx, s.la, id)).state, 'linked');
      await refused(submit(ctx, 'organiser', id), /scheduled in the future/);
      await link(ctx, 'organiser', id, ch);
      await refused(submit(ctx, 'organiser', id, { race: 5 }), /That fixture is race to 4/);
      const vid = await submit(ctx, 'organiser', id);
      const v = await version(ctx, vid);
      assert.deepEqual([v.challenge_id, v.home_score, v.away_score], [ch, 4, 2], 'B 2–4 A stored as A 4 – B 2');
      assert.equal((await priv(ctx, 'select count(*)::int n from public.challenges where league_id = $1', [s.la]))[0].n, 3 + 4, 'no fixture created');
      await refused(link(ctx, 'organiser', id, ch), /already in the result workflow/);
    });
  });

  test('a linked fixture that is later deleted is ignored: the result can be submitted on a new fixture', async () => {
    await inTx(db, async ctx => {
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-01-20T19:00:00Z' });
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      await link(ctx, 'organiser', id, ch);
      await ctx.priv(d => d.query('delete from public.challenges where id = $1', [ch]));
      const st = await stateOf(ctx, s.la, id);
      assert.deepEqual([st.state, st.challenge_id], ['linked', null]);
      const vid = await submit(ctx, 'organiser', id, { race: 3 });
      const v = await version(ctx, vid);
      assert.notEqual(v.challenge_id, ch);
      assert.equal(v.status, 'pending_confirmation');
    });
  });

  test('linked fixture without race-to: submit asks for it and sets ONLY that fixture\'s race_to', async () => {
    await inTx(db, async ctx => {
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: null, date: '2026-01-20T19:00:00Z' });
      const cols = 'league_id, player_a_id, player_b_id, match_date, status, score_a, score_b, venue_id, table_number, queue';
      const before = (await priv(ctx, `select ${cols} from public.challenges where id = $1`, [ch]))[0];
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      await link(ctx, 'organiser', id, ch);
      await refused(submit(ctx, 'organiser', id), /Set the race-to value for this fixture/);
      await refused(submit(ctx, 'organiser', id, { race: 100 }), /between 1 and 99/);
      await refused(submit(ctx, 'organiser', id, { race: 5 }), /winner must reach the race-to value of 5/);
      assert.equal((await priv(ctx, 'select race_to from public.challenges where id = $1', [ch]))[0].race_to, null, 'refused attempts change nothing');
      const vid = await submit(ctx, 'organiser', id, { race: 3 });
      assert.equal((await version(ctx, vid)).challenge_id, ch);
      assert.equal((await priv(ctx, 'select race_to from public.challenges where id = $1', [ch]))[0].race_to, 3);
      assert.deepEqual((await priv(ctx, `select ${cols} from public.challenges where id = $1`, [ch]))[0], before, 'no other fixture data changed');
    });
  });

  test('no-draw rule: an imported draw cannot be submitted (any race-to), stays unverified and can be dismissed', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [{ ...AB, home_score: 2, away_score: 2 }]);
      await refused(submit(ctx, 'organiser', id, { race: 2 }), /cannot end in a draw/);
      await refused(submit(ctx, 'organiser', id, { race: 3 }), /cannot end in a draw/);
      assert.equal((await stateOf(ctx, s.la, id)).state, 'unverified');
      assert.equal((await priv(ctx, "select count(*)::int n from public.match_result_submissions where created_via = 'organiser_import'"))[0].n, 0);
      assert.equal((await priv(ctx, 'select count(*)::int n from public.challenges where league_id = $1', [s.la]))[0].n, 3, 'no fixture left behind');
      await dismiss(ctx, 'organiser', id, 'A draw cannot be verified');
      assert.equal((await stateOf(ctx, s.la, id)).state, 'dismissed');
    });
  });

  test('my_import_submissions: only the caller\'s own open import versions; other organisers, players and anon get nothing', async () => {
    await inTx(db, async ctx => {
      const mine = (who, league = s.la) => one(ctx, who, 'select public.my_import_submissions($1) r', [league]);
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      const vid = await submit(ctx, 'organiser', id, { race: 3 });
      assert.deepEqual(await mine('organiser'), [vid]);
      assert.deepEqual(await mine('owner'), [], 'another organiser: not theirs');
      assert.deepEqual(await mine('player.a'), [], 'players: nothing');
      assert.deepEqual(await mine('outsider'), []);
      await refused(as(ctx, 'anon', 'select public.my_import_submissions($1)', [s.la]), /permission denied/);
      await refused(ctx.asRole('service_role', d => d.query('select public.my_import_submissions($1)', [s.la])), /permission denied/);
      await respond(ctx, 'player.b', vid, 'disputed', 'It was 3-2');
      assert.deepEqual(await mine('organiser'), [vid], 'still open while disputed');
      await review(ctx, 'organiser', vid, 'reject', { reason: 'Disputed and cannot be checked' });
      assert.deepEqual(await mine('organiser'), [], 'closed versions are not listed');
    });
  });

  test('my_import_submissions is per league: an organiser of League A gets nothing from League B, and League B\'s owner nothing from A', async () => {
    await inTx(db, async ctx => {
      const mine = (who, league) => one(ctx, who, 'select public.my_import_submissions($1) r', [league]);
      // League B (owned by the outsider): an open import version submitted there.
      const rB = await one(ctx, 'outsider', 'select public.import_apply($1, $2, $3, $4, $5::jsonb, $6) r', [s.lb, 'results', 'csv', null,
        JSON.stringify([{ home: 'Test Outsider Player 01', away: 'Test Outsider Player 02', date: '2026-01-15', home_score: 3, away_score: 1 }]), null]);
      const idB = (await priv(ctx, 'select id from public.league_import_results where import_id = $1', [rB.import_id]))[0].id;
      const vB = await submit(ctx, 'outsider', idB, { race: 3 });
      // League A: an open import version submitted by League A's organiser.
      const { ids: [idA] } = await importResults(ctx, s.la, [AB]);
      const vA = await submit(ctx, 'organiser', idA, { race: 3 });
      assert.deepEqual(await mine('outsider', s.lb), [vB]);
      assert.deepEqual(await mine('organiser', s.la), [vA]);
      for (const who of ['organiser', 'owner', 'player.a']) assert.deepEqual(await mine(who, s.lb), [], `${who} → League B`);
      assert.deepEqual(await mine('outsider', s.la), [], 'League B owner → League A');
    });
  });

  test('a fixture with an open or approved result cannot take an imported result', async () => {
    await inTx(db, async ctx => {
      const { ids: [first, second] } = await importResults(ctx, s.la, [AB, { ...AB, home_score: 1, away_score: 3, home: 'Test Player A', away: 'Test Player B', date: '2026-01-16' }]);
      const vid = await submit(ctx, 'organiser', first, { race: 3 });
      const { challenge_id: ch } = await version(ctx, vid);
      await refused(link(ctx, 'organiser', second, ch), /already has a result/);
      await refused(submit(ctx, 'organiser', second, { ch }), /already has a result/);
    });
  });

  test('unmatched with an existing fixture that day: no duplicate fixture is created', async () => {
    await inTx(db, async ctx => {
      await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-01-15T18:00:00Z' });
      await newChallenge(ctx, { league: s.la, a: s.p.b, b: s.p.a, raceTo: 3, date: '2026-01-15T21:00:00Z' });
      const { summary, ids: [id] } = await importResults(ctx, s.la, [AB]);
      assert.equal(summary.imported[0].matched_fixture, false, 'two fixtures that day: not linked automatically');
      assert.equal((await stateOf(ctx, s.la, id)).imported_challenge_id, null);
      await refused(submit(ctx, 'organiser', id, { race: 3 }), /already exists on that date; link it instead/);
    });
  });

  test('rejected or withdrawn: the result returns and can be submitted again or dismissed', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      const v1 = await submit(ctx, 'organiser', id, { race: 3 });
      await review(ctx, 'owner', v1, 'reject', { reason: 'Players say this score is wrong' });
      assert.equal((await stateOf(ctx, s.la, id)).state, 'returned');
      const v2 = await submit(ctx, 'organiser', id);
      assert.equal((await version(ctx, v2)).challenge_id, (await version(ctx, v1)).challenge_id, 'same fixture reused');
      await withdraw(ctx, 'organiser', v2, 'Entered too early');
      assert.equal((await stateOf(ctx, s.la, id)).state, 'returned');
      await dismiss(ctx, 'organiser', id, 'Players could not agree on it');
      const st = await stateOf(ctx, s.la, id);
      assert.deepEqual([st.state, st.reason], ['dismissed', 'Players could not agree on it']);
      await refused(submit(ctx, 'organiser', id), /was dismissed/);
    });
  });

  test('dismiss needs a reason; name problems are refused clearly', async () => {
    await inTx(db, async ctx => {
      const { ids: [id] } = await importResults(ctx, s.la, [AB]);
      await refused(dismiss(ctx, 'organiser', id, 'no'), /A dismissal needs a reason of at least 10/);
      await ctx.priv(d => d.query("insert into public.players (league_id, name) values ($1, 'test player b')", [s.la]));
      await refused(submit(ctx, 'organiser', id, { race: 3 }), /More than one active player is called Test Player B/);
    });
  });
});

describe('0020 import matching', () => {
  test('import_apply links only when exactly one fixture matches (team fixtures too)', async () => {
    const db = await buildDb({ migrations: LIVE_SEQUENCE });
    const s = await seedIds(db);
    await inTx(db, async ctx => {
      await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-03-01T18:00:00Z' });
      await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-03-01T21:00:00Z' });
      const single = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b, raceTo: 3, date: '2026-03-02T18:00:00Z' });
      const { ids } = await importResults(ctx, s.la, [{ ...AB, date: '2026-03-01' }, { ...AB, date: '2026-03-02' }]);
      const rows = await priv(ctx, 'select played_on::text d, challenge_id from public.league_import_results where id = any($1) order by played_on', [ids]);
      assert.deepEqual(rows, [{ d: '2026-03-01', challenge_id: null }, { d: '2026-03-02', challenge_id: single }]);
    });
  });
});

describe('0020 migration', () => {
  test('adds only its own objects; rollback removes the feature exactly but KEEPS the import-history protection; re-runnable', async () => {
    const d = await buildDb({ migrations: BEFORE });
    const fn = async () => (await d.query("select pg_get_functiondef('public.import_apply(uuid,text,text,uuid,jsonb,text)'::regprocedure) f")).rows[0].f;
    const con = async () => (await d.query("select string_agg(conname || ':' || pg_get_constraintdef(oid), ' | ' order by conname) c from pg_constraint where conrelid = 'public.match_result_submissions'::regclass")).rows[0].c;
    const trg = async () => (await d.query("select string_agg(tgname, ',' order by tgname) t from pg_trigger where tgrelid = 'public.match_result_submissions'::regclass and not tgisinternal")).rows[0].t;
    const protectedHistory = async () => {
      for (const t of ['league_imports', 'league_import_results']) {
        const p = (await d.query(`select has_table_privilege('service_role', 'public.${t}', 'SELECT') r,
          has_table_privilege('service_role', 'public.${t}', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') w,
          (select count(*)::int from pg_trigger where tgrelid = 'public.${t}'::regclass and tgname = '${t}_no_truncate' and tgenabled = 'O') trg`)).rows[0];
        assert.deepEqual(p, { r: true, w: false, trg: 1 }, t);
      }
      await d.exec('begin');
      try {
        await d.exec("set local role service_role");
        await assert.rejects(d.query('truncate public.league_imports cascade'), /permission denied/);
      } finally { await d.exec('rollback'); }
      await assert.rejects(d.query('truncate public.league_import_results cascade'), /append-only/, 'blocked even for the owner');
    };
    const snap = await privilegeSnapshot(d);
    const gap = snap.filter(x => /^table public\.league_import(s|_results) service_role (INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN) /.test(x));
    assert.ok(gap.length >= 6, 'before 0020, 0018 left service_role write access (the gap)');
    const [fn0, con0, trg0] = [await fn(), await con(), await trg()];
    await d.exec(MIGRATION_0020);
    const after = await privilegeSnapshot(d);
    for (const x of after.filter(y => !snap.includes(y))) assert.match(x, /league_import_result_actions|imported_result|import_result|import_check_fixture|_league_import_actions_immutable|_trg_import_no_self_override|my_import_submissions/, x);
    assert.deepEqual(snap.filter(y => !after.includes(y)), gap, 'only the gap is removed');
    assert.notEqual(await fn(), fn0);
    await protectedHistory();
    assert.match(await expectAbort(d, MIGRATION_0020), /already exists/);
    await d.exec(DOWN_0020);
    // Everything of the feature is gone; the protection stays.
    assert.deepEqual(await privilegeSnapshot(d), snap.filter(x => !gap.includes(x)), 'privileges = before 0020 minus the gap');
    assert.equal(await fn(), fn0, 'import_apply restored exactly');
    assert.equal(await con(), con0, 'constraints restored exactly');
    assert.equal(await trg(), trg0, 'self-override trigger removed');
    assert.equal((await d.query("select to_regclass('public.league_import_result_actions') r")).rows[0].r, null);
    await protectedHistory();
    await d.exec(DOWN_0020);
    assert.deepEqual(await privilegeSnapshot(d), snap.filter(x => !gap.includes(x)), 're-runnable');
    await protectedHistory();
    await d.exec(MIGRATION_0020);
    assert.deepEqual(await privilegeSnapshot(d), after, '0020 applies again after its rollback');
    await protectedHistory();
  });

  test('rollback refuses once a decision exists (here: an import submitted for verification)', async () => {
    const d = await buildDb({ migrations: LIVE_SEQUENCE });
    const s = await seedIds(d);
    const organiser = s.u.organiser;
    await d.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: organiser, role: 'authenticated' })]);
    await d.exec('set role authenticated');
    const { rows: [{ r }] } = await d.query("select public.import_apply($1, 'results', 'csv', null, $2::jsonb, null) r", [s.la, JSON.stringify([AB])]);
    const id = (await d.query('select id from public.league_import_results where import_id = $1', [r.import_id])).rows[0].id;
    await d.query('select public.organiser_submit_imported_result($1, null, 3, null)', [id]);
    await d.exec('reset role');
    await d.query("select set_config('request.jwt.claims', '', false)");
    assert.match(await expectAbort(d, DOWN_0020), /decisions on imported results exist/);
    assert.equal((await d.query("select count(*)::int n from public.match_result_submissions where created_via = 'organiser_import'")).rows[0].n, 1, 'nothing changed');
  });

  test('supabase/checks/verify_0020.sql: every row OK after 0020; read-only and error-free before it', async () => {
    const after = await buildDb({ migrations: LIVE_SEQUENCE });
    const rows = (await after.query(VERIFY)).rows;
    assert.ok(rows.length >= 25);
    assert.deepEqual(rows.filter(r => r.status !== 'OK').map(r => `${r.check_name}: ${r.result}`), []);
    const before = await buildDb({ migrations: BEFORE });
    const missing = (await before.query(VERIFY)).rows;
    assert.ok(missing.some(r => r.status === 'MISSING') && missing.some(r => r.result === 'OLD VERSION'));
  });

  test('aborts without 0018', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016, MIGRATION_0017, MIGRATION_0019] });
    assert.match(await expectAbort(d, MIGRATION_0020), /0018/);
  });
});
