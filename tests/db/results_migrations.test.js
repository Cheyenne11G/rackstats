// Migrations 0002–0005 and their rollbacks: guards, data safety of 0004,
// nothing callable between 0003 and 0004, exact grants, the full rollback
// chain (schema identical to the 0001 state apart from the archived audit
// log), rollback guards, re-applying, and the staging seed on a migrated DB.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, RESULTS, MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004, MIGRATION_0005,
  DOWN_0002, DOWN_0003, DOWN_0004, DOWN_0005
} from '../helpers/db.js';
import { seedIds, newChallenge, approved1v1, submit1v1 } from '../helpers/results.js';
import { schemaSnapshot } from '../helpers/schema.js';

const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];
const exists = async (db, rel) => (await one(db, 'select to_regclass($1) is not null as e', [rel])).e;
// Row counts plus a full content hash of every table that exists.
const DATA_TABLES = ['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges', 'subscriptions',
  'match_result_submissions', 'match_result_games', 'match_result_player_stats', 'match_result_responses',
  'player_opening_stats', 'result_audit_log'];
async function dataCounts(db) {
  const out = {};
  for (const t of DATA_TABLES) {
    if (!(await exists(db, `public.${t}`))) continue;
    const r = await one(db, `select count(*)::int as n, coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h
                               from public.${t} x`);
    out[t] = r.n;
    out[`${t}#hash`] = r.h;
  }
  return out;
}

describe('migration guards (abort with nothing changed)', () => {
  test('0002 refuses without 0001, with a race_to = 0 challenge, or with existing submissions', async () => {
    const bare = await buildDb();
    assert.match(await expectAbort(bare, MIGRATION_0002), /migration 0001 has not been applied/);
    assert.equal(await exists(bare, 'public.match_result_games'), false);

    const db = await buildDb({ migrations: [MIGRATION_0001] });
    await db.query("update public.challenges set race_to = 0 where legacy_id = 'seed:A:challenge:01-vs-02'");
    assert.match(await expectAbort(db, MIGRATION_0002), /1 challenge\(s\) have race_to <= 0/);
    assert.equal(await exists(db, 'public.match_result_games'), false);
    await db.query("update public.challenges set race_to = 5 where legacy_id = 'seed:A:challenge:01-vs-02'");

    // A submission made with the BASELINE function.
    const s = await seedIds(db);
    const c = (await one(db, "select id from public.challenges where legacy_id = 'seed:A:challenge:a-vs-b-race5'")).id;
    await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: s.u.a, role: 'authenticated' })]);
    await db.query('select public.submit_match_result($1, null, $2, 5, 3)', [s.la, c]);
    await db.query("select set_config('request.jwt.claims', '', false)");
    assert.match(await expectAbort(db, MIGRATION_0002), /1 result submission\(s\) already exist/);
    assert.equal(await exists(db, 'public.match_result_games'), false);
  });

  test('each migration refuses to run twice or out of order', async () => {
    const db1 = await buildDb({ migrations: [MIGRATION_0001] });
    assert.match(await expectAbort(db1, MIGRATION_0003), /0002 has not been applied/);
    assert.match(await expectAbort(db1, MIGRATION_0004), /0003 has not been applied/);

    const db = await buildDb({ migrations: RESULTS });
    assert.match(await expectAbort(db, MIGRATION_0002), /0002 has already been applied/);
    assert.match(await expectAbort(db, MIGRATION_0003), /0003 has already been applied/);
    assert.match(await expectAbort(db, MIGRATION_0004), /0004 has already been applied/);
  });

  // F3: whole-schema proof, not just the error message.
  test('applying 0002 a second time aborts and leaves the schema and data exactly unchanged', async () => {
    const db = await buildDb({ migrations: RESULTS });
    const schemaBefore = await schemaSnapshot(db, { dropArchived: false });
    const dataBefore = await dataCounts(db);
    assert.match(await expectAbort(db, MIGRATION_0002), /0002 has already been applied/);
    assert.deepEqual(await schemaSnapshot(db, { dropArchived: false }), schemaBefore);
    assert.deepEqual(await dataCounts(db), dataBefore);
  });

  // F3: a failure AFTER earlier statements have already run must undo them all.
  test('a failure part-way through 0002 leaves no partial changes', async () => {
    const db = await buildDb({ migrations: [MIGRATION_0001] });
    // Passes every guard, but collides with an index 0002 creates near its end,
    // after it has already altered challenges, matches, players and submissions.
    await db.exec('create index mrs_supersedes_idx on public.venues (name)');
    const schemaBefore = await schemaSnapshot(db, { dropArchived: false });
    const dataBefore = await dataCounts(db);
    assert.match(await expectAbort(db, MIGRATION_0002), /relation "mrs_supersedes_idx" already exists/);
    assert.deepEqual(await schemaSnapshot(db, { dropArchived: false }), schemaBefore);
    assert.deepEqual(await dataCounts(db), dataBefore);
    assert.equal((await one(db, "select column_default as d from information_schema.columns where table_name = 'challenges' and column_name = 'race_to'")).d, '0');
  });

  test('a failure part-way through 0004 leaves no partial changes (no opening rows, audit rows, triggers, policies or grants)', async () => {
    const db = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003] });
    // Collides with a trigger 0004 creates after the backfill and earlier triggers.
    await db.exec(`create function public.zz_noop() returns trigger language plpgsql as $$ begin return old; end $$;
                   create trigger leagues_before_delete before delete on public.leagues for each row execute function public.zz_noop();`);
    const schemaBefore = await schemaSnapshot(db, { dropArchived: false });
    const dataBefore = await dataCounts(db);
    assert.match(await expectAbort(db, MIGRATION_0004), /trigger "leagues_before_delete" for relation "leagues" already exists/);
    assert.deepEqual(await schemaSnapshot(db, { dropArchived: false }), schemaBefore);
    assert.deepEqual(await dataCounts(db), dataBefore);
    assert.equal(dataBefore.player_opening_stats, 0);
    assert.equal(dataBefore.result_audit_log, 0);
  });

  test('0004 refuses NULL totals and refuses result functions owned by an API role', async () => {
    const db = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003] });
    await db.query("update public.players set played = null where legacy_id = 'seed:A:player:01'");
    assert.match(await expectAbort(db, MIGRATION_0004), /1 player\(s\) have NULL totals/);
    assert.equal((await one(db, 'select count(*)::int as n from public.player_opening_stats')).n, 0);
    await db.query("update public.players set played = 0 where legacy_id = 'seed:A:player:01'");

    await db.query('alter function public._recompute_player_totals(uuid[]) owner to service_role');
    assert.match(await expectAbort(db, MIGRATION_0004), /owned by API role service_role/);
    await db.query('alter function public._recompute_player_totals(uuid[]) owner to postgres');
    await db.exec(MIGRATION_0004);
  });
});

describe('0004 data safety and enable order', () => {
  test('nothing is callable between 0003 and 0004; 0004 changes no existing values', async () => {
    const db = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003] });
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      const c = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await assert.rejects(submit1v1(ctx, 'player.a', c, 5, 3), /permission denied/);
      await assert.rejects(ctx.asRole('service_role', d => d.query('select public.verify_player_totals()')), /permission denied/);
    });
    const before = (await db.query('select * from public.players order by id')).rows;
    await db.exec(MIGRATION_0004);
    assert.deepEqual((await db.query('select * from public.players order by id')).rows, before);
    const n = await one(db, `select (select count(*) from public.players)::int as players,
      (select count(*) from public.player_opening_stats)::int as opening,
      (select count(*) from public.result_audit_log where action = 'opening_stats_initialised')::int as audit`);
    assert.deepEqual(n, { players: before.length, opening: before.length, audit: before.length });
    assert.equal((await db.query('select * from public.verify_player_totals()')).rows.length, 0);
  });
});

describe('grants', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: RESULTS }); });

  test('new tables and the view: SELECT for authenticated and service_role only', async () => {
    for (const t of ['match_result_games', 'match_result_player_stats', 'match_result_responses', 'player_opening_stats',
                     'result_audit_log', 'result_player_lines']) {
      const rows = (await db.query(`select pg_get_userbyid(a.grantee) as who, a.privilege_type as p
        from pg_class c cross join lateral aclexplode(c.relacl) a
        where c.oid = $1::regclass and a.grantee <> c.relowner order by 1, 2`, [`public.${t}`])).rows;
      assert.deepEqual(rows, [{ who: 'authenticated', p: 'SELECT' }, { who: 'service_role', p: 'SELECT' }], t);
    }
  });

  test('match_result_submissions: no write privilege for any API role', async () => {
    const rows = (await db.query(`select pg_get_userbyid(a.grantee) as who, a.privilege_type as p
      from pg_class c cross join lateral aclexplode(c.relacl) a
      where c.oid = 'public.match_result_submissions'::regclass and a.grantee <> c.relowner
        and a.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')`)).rows;
    assert.deepEqual(rows, []);
  });

  test('function execute: user-facing → authenticated only; guard helpers → API roles; internals → nobody', async () => {
    const can = async (role, fn) => (await one(db, 'select has_function_privilege($1, $2, \'EXECUTE\') as c', [role, fn])).c;
    const userFacing = ['public.submit_match_result(uuid, uuid, integer, integer, jsonb, jsonb)', 'public.submit_my_result_stats(uuid, integer, jsonb)',
      'public.respond_to_match_result(uuid, text, text)', 'public.withdraw_match_result(uuid, text)',
      'public.organiser_review_match_result(uuid, text, boolean, text)', 'public.organiser_correct_match_result(uuid, integer, integer, jsonb, jsonb, text)',
      'public.organiser_reverse_match_result(uuid, text)', 'public.organiser_set_opening_stats(uuid, jsonb, text)',
      'public.organiser_archive_player(uuid, text)', 'public.organiser_restore_player(uuid, text)'];
    for (const fn of userFacing) {
      assert.deepEqual([await can('authenticated', fn), await can('anon', fn), await can('service_role', fn)], [true, false, false], fn);
    }
    for (const fn of ['rackstats_private.is_trusted_writer()', 'rackstats_private.fixture_has_history(text, uuid)',
                      'rackstats_private.fixture_has_active_version(text, uuid)', 'rackstats_private.player_has_history(uuid)']) {
      assert.deepEqual([await can('authenticated', fn), await can('anon', fn), await can('service_role', fn)], [true, true, true], fn);
    }
    assert.deepEqual([await can('authenticated', 'rackstats_private.can_view_fixture_results(text, uuid)'),
                      await can('anon', 'rackstats_private.can_view_fixture_results(text, uuid)')], [true, false]);
    for (const fn of ['public._recompute_player_totals(uuid[])', 'public.verify_player_totals()', 'public._is_fixture_participant(text, uuid, uuid)',
                      'public._result_log(uuid, text, uuid, uuid, text, text, uuid[], jsonb)', 'rackstats_private.team_has_history(uuid)',
                      'public._trg_players_guard()', 'public._result_audit_log_immutable()']) {
      for (const role of ['anon', 'authenticated', 'service_role']) assert.equal(await can(role, fn), false, `${role} ${fn}`);
    }
  });
});

describe('rollback chain', () => {
  test('0005_down → 0004_down → 0003_down → 0002_down restores the 0001 schema exactly, archiving the audit log', async () => {
    const reference = await schemaSnapshot(await buildDb({ migrations: [MIGRATION_0001] }));
    const db = await buildDb({ migrations: RESULTS });
    await db.exec(DOWN_0005);
    await db.exec(DOWN_0004);
    await db.exec(DOWN_0003);
    await db.exec(DOWN_0002);
    const after = await schemaSnapshot(db);
    for (const k of Object.keys(reference)) assert.deepEqual(after[k], reference[k], k);

    const archived = (await one(db, "select relname from pg_class where relname ~ '^result_audit_log_archived_[0-9]{14}$'")).relname;
    const rows = (await one(db, `select count(*)::int as n from public.${archived}`)).n;
    assert.ok(rows > 0, 'archived audit rows kept');
    await assert.rejects(db.query(`delete from public.${archived}`), /append-only/);
    await db.exec('rollback').catch(() => {});
    const acl = (await db.query(`select pg_get_userbyid(a.grantee) as who from pg_class c cross join lateral aclexplode(c.relacl) a
      where c.relname = $1 and a.grantee <> c.relowner`, [archived])).rows;
    assert.deepEqual(acl, [], 'archived audit log has no API grants');

    // Re-apply after rollback and run a full workflow.
    await db.exec(MIGRATION_0002);
    await db.exec(MIGRATION_0003);
    await db.exec(MIGRATION_0004);
    await db.exec(MIGRATION_0005);
    await inTx(db, async ctx => {
      const s = await seedIds(ctx.db);
      await approved1v1(ctx, await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b }), 5, 3);
    });
  });

  test('rollbacks refuse to run out of order', async () => {
    const db = await buildDb({ migrations: RESULTS });
    assert.match(await expectAbort(db, DOWN_0003), /run 0004_down.sql first/);
    assert.match(await expectAbort(db, DOWN_0002), /run 0003_down.sql first/);
    await db.exec(DOWN_0004);
    assert.match(await expectAbort(db, DOWN_0004), /0004 is not applied/);
  });

  test('rollbacks refuse when result data, archived players or team race-to settings exist', async () => {
    // Committed data: a real submitted result.
    const withResult = await buildDb({ migrations: RESULTS });
    {
      const s = await seedIds(withResult);
      const set = async user => withResult.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: s.u[user], role: 'authenticated' })]);
      const cid = (await one(withResult, `insert into public.challenges (league_id, player_a_id, player_b_id, race_to, match_date)
        values ($1, $2, $3, 5, now() - interval '1 hour') returning id`, [s.la, s.p.a, s.p.b])).id;
      await set('a');
      const id = (await one(withResult, 'select public.submit_match_result(p_challenge_id => $1, p_home_score => 5, p_away_score => 3) as id', [cid])).id;
      assert.ok(id);
      await withResult.query("select set_config('request.jwt.claims', '', false)");
    }
    assert.match(await expectAbort(withResult, DOWN_0004), /1 result version\(s\) exist/);
    assert.equal(await exists(withResult, 'public.player_opening_stats'), true);
    assert.equal((await one(withResult, "select count(*)::int as n from pg_trigger where tgname = 'players_guard_write'")).n, 1);

    const withArchived = await buildDb({ migrations: RESULTS });
    await withArchived.query("update public.players set archived_at = now(), archived_by = user_id, archive_reason = 'test archive' where legacy_id = 'seed:A:player:b'");
    assert.match(await expectAbort(withArchived, DOWN_0004), /1 archived player\(s\) exist/);

    const withRace = await buildDb({ migrations: RESULTS });
    await withRace.query("update public.matches set race_to = 3 where legacy_id = 'seed:A:match:red-vs-blue'");
    assert.match(await expectAbort(withRace, DOWN_0004), /1 team fixture\(s\) have race_to or games_count set/);
  });
});

describe('migration 0005 (audit privacy) and its rollback', () => {
  const FNS = ['public._trg_players_before_delete()', 'public._trg_league_before_delete()'];
  const props = async db => (await db.query(`select p.oid::regprocedure::text as fn, p.oid::int as oid, p.prosecdef, p.proconfig,
      pg_get_userbyid(p.proowner) as owner, p.proacl::text as acl, md5(p.prosrc) as src
    from pg_proc p where p.oid = any($1::regprocedure[]) order by 1`, [FNS])).rows;
  const withoutSrc = rows => rows.map(({ src, ...r }) => r);
  const triggers = async db => (await db.query(`select tgname, tgrelid::regclass::text as rel, tgfoid::regprocedure::text as fn
    from pg_trigger where not tgisinternal and tgfoid = any($1::regprocedure[]) order by 1`, [FNS])).rows;

  test('0005 refuses to run before 0003 or 0004, or twice; nothing changes when it refuses', async () => {
    const db2 = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002] });
    assert.match(await expectAbort(db2, MIGRATION_0005), /0003 has not been applied/);
    const db3 = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003] });
    const before3 = await props(db3);
    assert.match(await expectAbort(db3, MIGRATION_0005), /0004 has not been applied/);
    assert.deepEqual(await props(db3), before3);
    const db = await buildDb({ migrations: RESULTS });
    const before = await props(db);
    assert.match(await expectAbort(db, MIGRATION_0005), /0005 has already been applied/);
    assert.deepEqual(await props(db), before);
  });

  test('0005 changes only the two function bodies: same OIDs, definer, search_path, owner, ACL and triggers', async () => {
    const at4 = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004] });
    const snap4 = await schemaSnapshot(at4);
    const p4 = await props(at4);
    const t4 = await triggers(at4);
    await at4.exec(MIGRATION_0005);
    const snap5 = await schemaSnapshot(at4);
    const p5 = await props(at4);
    assert.deepEqual(withoutSrc(p5), withoutSrc(p4));
    for (let i = 0; i < p4.length; i++) assert.notEqual(p5[i].src, p4[i].src, `${p4[i].fn} body changed`);
    assert.deepEqual(await triggers(at4), t4);
    assert.equal(t4.length, 2);
    for (const r of p5) {
      assert.equal(r.prosecdef, true);
      assert.deepEqual(r.proconfig, ['search_path=""']);
      assert.equal(r.owner, (await one(at4, "select pg_get_userbyid(proowner) as o from pg_proc where oid = 'public._recompute_player_totals(uuid[])'::regprocedure")).o);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await one(at4, 'select has_function_privilege($1, $2, \'EXECUTE\') as c', [role, r.fn])).c, false, `${role} ${r.fn}`);
      }
    }
    // Everything else in the schema is identical.
    const strip = list => list.filter(x => !FNS.some(fn => x.startsWith(`${fn} `)));
    for (const k of Object.keys(snap4)) {
      if (k === 'functions') {
        assert.deepEqual(strip(snap5[k]), strip(snap4[k]), k);
        assert.equal(snap5[k].length, snap4[k].length);
      } else {
        assert.deepEqual(snap5[k], snap4[k], k);
      }
    }
  });

  test('0005_down restores the exact 0003 definitions and permissions, keeps data and audit rows, and can be re-applied', async () => {
    const reference = await buildDb({ migrations: [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004] });
    const refSnap = await schemaSnapshot(reference);
    const refDefs = (await reference.query('select pg_get_functiondef(oid) as d from pg_proc where oid = any($1::regprocedure[]) order by oid::regprocedure::text', [FNS])).rows;

    const db = await buildDb({ migrations: RESULTS });
    // Committed data, including a player_deleted row written under 0005.
    {
      const s = await seedIds(db);
      await db.query("update public.players set email = 'p05.private@example.test' where id = $1", [s.p.p05]);
      await db.query('delete from public.players where id = $1', [s.p.p05]);
    }
    const p5 = await props(db);
    const t5 = await triggers(db);
    const data5 = await dataCounts(db);
    await db.exec(DOWN_0005);
    assert.deepEqual(await schemaSnapshot(db), refSnap);
    const defs = (await db.query('select pg_get_functiondef(oid) as d from pg_proc where oid = any($1::regprocedure[]) order by oid::regprocedure::text', [FNS])).rows;
    assert.deepEqual(defs, refDefs);
    assert.deepEqual(withoutSrc(await props(db)), withoutSrc(p5), 'same OIDs, owner, definer, search_path and ACL');
    assert.deepEqual(await triggers(db), t5);
    assert.deepEqual(await dataCounts(db), data5, 'no data changed, audit rows kept');
    assert.match(await expectAbort(db, DOWN_0005), /0005 is not applied/);

    await db.exec(MIGRATION_0005);
    assert.deepEqual(await props(db), p5);
  });

  test('rollback order: 0005_down runs before 0004_down; 0005_down refuses once 0003 is rolled back', async () => {
    const db = await buildDb({ migrations: RESULTS });
    await db.exec(DOWN_0005);
    await db.exec(DOWN_0004);
    await db.exec(DOWN_0003);
    assert.match(await expectAbort(db, DOWN_0005), /0005 is not applied/);
    assert.match(await expectAbort(db, MIGRATION_0005), /0003 has not been applied/);
  });
});

describe('staging seed on a migrated database', () => {
  test('the seed script runs and passes its own self-check after 0002–0005', async () => {
    const db = await buildDb({ migrations: RESULTS, seed: 'after' });
    const n = await one(db, `select (select count(*) from public.players)::int as players,
      (select count(*) from public.player_opening_stats)::int as opening`);
    assert.equal(n.players, 10);
    assert.equal(n.opening, 10);
    assert.equal((await db.query('select * from public.verify_player_totals()')).rows.length, 0);
  });
});
