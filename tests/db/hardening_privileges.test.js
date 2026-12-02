// Hardening migrations 0007 (H1 elevated table privileges), 0008 (H3 function
// privileges / search_path) and 0009 (H4 default privileges for postgres).
// Live shape = baseline + 0001 (Live has not applied 0002–0005).
// Staging shape = baseline + 0001–0005.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, leagueId, userId, privilegeSnapshot, RESULTS, HARDENING,
  MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004, MIGRATION_0005,
  MIGRATION_0007, MIGRATION_0008, MIGRATION_0009, DOWN_0007, DOWN_0008, DOWN_0009
} from '../helpers/db.js';
import { seedIds, newChallenge, approved1v1 } from '../helpers/results.js';

const LIVE = [MIGRATION_0001];
const SHAPES = [['Live shape', LIVE], ['Staging shape', RESULTS]];
const TABLES8 = ['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges', 'match_result_submissions'];
const denied = /permission denied/;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];
const diff = (a, b) => ({ removed: a.filter(x => !b.includes(x)), added: b.filter(x => !a.includes(x)) });

describe('0007 elevated table privileges (H1)', () => {
  for (const [shape, migs] of SHAPES) {
    test(`${shape}: removes exactly MAINTAIN x8 and REFERENCES/TRIGGER on match_result_submissions; re-run aborts; rollback restores`, async () => {
      const db = await buildDb({ migrations: migs });
      const before = await privilegeSnapshot(db);
      await db.exec(MIGRATION_0007);
      const after = await privilegeSnapshot(db);
      const d = diff(before, after);
      assert.deepEqual(d.added, []);
      assert.deepEqual(d.removed.sort(), [
        ...TABLES8.map(t => `table public.${t} authenticated MAINTAIN grantable=false`),
        'table public.match_result_submissions authenticated REFERENCES grantable=false',
        'table public.match_result_submissions authenticated TRIGGER grantable=false'
      ].sort());
      for (const t of TABLES8) assert.equal((await one(db, `select has_table_privilege('authenticated', 'public.${t}', 'MAINTAIN') v`)).v, false, t);
      for (const p of ['REFERENCES', 'TRIGGER'])
        assert.equal((await one(db, `select has_table_privilege('authenticated', 'public.match_result_submissions', '${p}') v`)).v, false, p);
      // subscriptions (H2) untouched
      assert.ok(after.includes('table public.subscriptions anon MAINTAIN grantable=false'));
      assert.ok(after.includes('table public.subscriptions authenticated MAINTAIN grantable=false'));

      assert.match(await expectAbort(db, MIGRATION_0007), /does not hold the expected privileges/);
      assert.deepEqual(await privilegeSnapshot(db), after);
      await db.exec(DOWN_0007);
      assert.deepEqual(await privilegeSnapshot(db), before);
      assert.match(await expectAbort(db, DOWN_0007), /0007 is not applied/);
      assert.deepEqual(await privilegeSnapshot(db), before);
    });
  }

  // PostgreSQL 17 LOCK rules: SELECT allows only ACCESS SHARE; INSERT allows up to
  // ROW EXCLUSIVE; any other mode (e.g. SHARE ROW EXCLUSIVE) needs MAINTAIN,
  // UPDATE, DELETE or TRUNCATE. On league_members and match_result_submissions
  // authenticated holds none of UPDATE/DELETE/TRUNCATE/INSERT, so there MAINTAIN
  // is the only privilege that allows this lock: the lock is an independent test
  // of MAINTAIN only on those two tables (not on players/teams/venues/matches/
  // challenges/leagues, where UPDATE or DELETE also allow it).
  test('independent LOCK test on league_members and match_result_submissions: allowed before 0007, refused after', async () => {
    const db = await buildDb({ migrations: RESULTS });
    const lockAs = d => inTx(db, async ctx => {
      for (const t of ['league_members', 'match_result_submissions']) {
        for (const p of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'])
          assert.equal((await one(db, `select has_table_privilege('authenticated', 'public.${t}', '${p}') v`)).v, false, `${t} ${p} must be absent for this test to isolate MAINTAIN`);
        await d(ctx, t);
      }
    });
    await lockAs(async (ctx, t) => ctx.as('owner', x => x.query(`lock table public.${t} in share row exclusive mode`)));
    await db.exec(MIGRATION_0007);
    await lockAs(async (ctx, t) => assert.rejects(ctx.as('owner', x => x.query(`lock table public.${t} in share row exclusive mode`)), denied, t));
  });

  test('aborts on a partially different starting state, nothing changed', async () => {
    const db = await buildDb({ migrations: LIVE });
    await db.exec('revoke maintain on public.players from authenticated');
    const before = await privilegeSnapshot(db);
    assert.match(await expectAbort(db, MIGRATION_0007), /players MAINTAIN/);
    assert.deepEqual(await privilegeSnapshot(db), before);
  });
});

describe('0008 function privileges and search_path (H3)', () => {
  for (const [shape, migs] of SHAPES) {
    test(`${shape}: EXECUTE matrix, search_path, unchanged bodies; re-run aborts; rollback restores`, async () => {
      const db = await buildDb({ migrations: migs });
      const before = await privilegeSnapshot(db);
      const body = async () => (await db.query(`select md5(string_agg(prosrc || prosecdef::text || proowner::text, '|' order by oid)) h from pg_proc
        where oid in ('public.is_league_member(uuid)'::regprocedure, 'public.generate_league_invite_code()'::regprocedure)`)).rows[0].h;
      const b0 = await body();
      await db.exec(MIGRATION_0008);
      const ex = async (role, fn) => (await one(db, `select has_function_privilege($1, $2, 'EXECUTE') v`, [role, fn])).v;
      assert.equal(await ex('anon', 'public.is_league_member(uuid)'), false);
      assert.equal(await ex('authenticated', 'public.is_league_member(uuid)'), true);
      assert.equal(await ex('service_role', 'public.is_league_member(uuid)'), true);
      assert.equal(await ex('anon', 'public.generate_league_invite_code()'), false);
      assert.equal(await ex('authenticated', 'public.generate_league_invite_code()'), false);
      assert.equal(await ex('service_role', 'public.generate_league_invite_code()'), true);
      assert.deepEqual((await one(db, `select proconfig from pg_proc where oid = 'public.generate_league_invite_code()'::regprocedure`)).proconfig, ['search_path=""']);
      assert.equal(await body(), b0, 'function bodies, security and owners unchanged');
      const d = diff(before, await privilegeSnapshot(db));
      assert.deepEqual(d.removed.sort(), [
        'config generate_league_invite_code() none',
        'function generate_league_invite_code() PUBLIC EXECUTE',
        'function generate_league_invite_code() anon EXECUTE',
        'function generate_league_invite_code() authenticated EXECUTE',
        'function is_league_member(uuid) anon EXECUTE'
      ]);
      assert.deepEqual(d.added, ['config generate_league_invite_code() search_path=""']);

      const after = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, MIGRATION_0008), /already has configuration settings/);
      assert.deepEqual(await privilegeSnapshot(db), after);
      await db.exec(DOWN_0008);
      assert.deepEqual(await privilegeSnapshot(db), before);
      assert.equal(await body(), b0);
      assert.match(await expectAbort(db, DOWN_0008), /0008 is not applied/);
    });
  }

  // Exact ACL entries (grantee, grantor, privilege, grant option) of both functions.
  const fnAcl = async db => (await db.query(`select p.proname::text fn,
      case when x.grantee = 0 then 'PUBLIC' else x.grantee::regrole::text end grantee,
      x.grantor::regrole::text grantor, x.privilege_type priv, x.is_grantable
    from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
   where p.oid in ('public.is_league_member(uuid)'::regprocedure, 'public.generate_league_invite_code()'::regprocedure)
   order by 1, 2`)).rows;
  const row = (fn, grantee) => ({ fn, grantee, grantor: 'postgres', priv: 'EXECUTE', is_grantable: false });
  const ORIGINAL = [
    ...['PUBLIC', 'anon', 'authenticated', 'postgres', 'service_role'].map(g => row('generate_league_invite_code', g)),
    ...['anon', 'authenticated', 'postgres', 'service_role'].map(g => row('is_league_member', g))];

  for (const [shape, migs] of SHAPES) {
    test(`${shape}: exact function ACLs before, after 0008 and after 0008_down (is_league_member never had PUBLIC)`, async () => {
      const db = await buildDb({ migrations: migs });
      const sortRows = r => [...r].sort((a, b) => (a.fn + a.grantee).localeCompare(b.fn + b.grantee));
      assert.deepEqual(sortRows(await fnAcl(db)), sortRows(ORIGINAL));
      await db.exec(MIGRATION_0008);
      assert.deepEqual(sortRows(await fnAcl(db)), sortRows([
        ...['postgres', 'service_role'].map(g => row('generate_league_invite_code', g)),
        ...['authenticated', 'postgres', 'service_role'].map(g => row('is_league_member', g))]));
      await db.exec(DOWN_0008);
      assert.deepEqual(sortRows(await fnAcl(db)), sortRows(ORIGINAL), 'rollback restores the exact original ACL entries');
    });
  }

  test('aborts if the starting ACL is not the audited one (e.g. PUBLIC can execute is_league_member), nothing changed', async () => {
    for (const setup of ['grant execute on function public.is_league_member(uuid) to public',
                         'revoke execute on function public.generate_league_invite_code() from public',
                         'grant execute on function public.is_league_member(uuid) to authenticated with grant option']) {
      const db = await buildDb({ migrations: LIVE });
      await db.exec(setup);
      const before = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, MIGRATION_0008), /privileges differ from the audited state/, setup);
      assert.deepEqual(await privilegeSnapshot(db), before);
    }
  });

  // An empty ACL ('{}', every privilege revoked, even from the owner) makes
  // aclexplode return no rows. The exact-ACL guards must reject it themselves
  // (compared as an empty array), not rely on a later effective-EXECUTE check.
  const EMPTY = fn => `revoke all on function ${fn} from postgres, public, anon, authenticated, service_role`;
  const ILM = 'public.is_league_member(uuid)', GEN = 'public.generate_league_invite_code()';
  const proacl = async (db, fn) => (await one(db, `select proacl::text a from pg_proc where oid = '${fn}'::regprocedure`)).a;

  test('empty ACL: the 0008 guard itself rejects it, nothing changed', async () => {
    for (const [fn, msg] of [[ILM, /^ABORTED: is_league_member\(uuid\) privileges differ from the audited state \(\{\}\)/],
                             [GEN, /^ABORTED: generate_league_invite_code\(\) privileges differ from the audited state \(\{\}\)/]]) {
      const db = await buildDb({ migrations: LIVE });
      await db.exec(EMPTY(fn));
      assert.equal(await proacl(db, fn), '{}', 'simulated an empty ACL');
      const before = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, MIGRATION_0008), msg, fn);
      assert.deepEqual(await privilegeSnapshot(db), before);
    }
  });

  test('empty ACL: the 0008_down guard itself rejects it, nothing changed', async () => {
    for (const [fn, msg] of [[ILM, /^ABORTED: migration 0008 is not applied, or privileges changed since \(\{\} and /],
                             [GEN, /^ABORTED: migration 0008 is not applied, or privileges changed since \(.+ and \{\}\)/]]) {
      const db = await buildDb({ migrations: [...LIVE, MIGRATION_0008] });
      await db.exec(EMPTY(fn));
      assert.equal(await proacl(db, fn), '{}', 'simulated an empty ACL');
      const before = await privilegeSnapshot(db);
      assert.match(await expectAbort(db, DOWN_0008), msg, fn);
      assert.deepEqual(await privilegeSnapshot(db), before);
    }
  });

  test('create_league still generates invite codes, join_league_by_code works, service_role insert uses the default', async () => {
    const db = await buildDb({ migrations: [...LIVE, MIGRATION_0008] });
    await inTx(db, async ctx => {
      const created = (await ctx.as('outsider', d => d.query("select * from public.create_league('H3 league', '2026 Season')"))).rows[0];
      assert.match(created.invite_code, /^[0-9A-F]{8}$/);
      const joined = await ctx.as('player.a', d => d.query('select public.join_league_by_code($1) as id', [created.invite_code.toLowerCase()]));
      assert.equal(joined.rows[0].id, created.id);
      const seen = await ctx.as('player.a', d => d.query('select id from public.leagues where id = $1', [created.id]));
      assert.equal(seen.rows.length, 1, 'leagues policy (is_league_member) still works for authenticated');
      const owner = await userId(db, 'owner');
      const svc = await ctx.asRole('service_role', d => d.query("insert into public.leagues (user_id, name) values ($1, 'svc') returning invite_code", [owner]));
      assert.match(svc.rows[0].invite_code, /^[0-9A-F]{8}$/);
      await assert.rejects(ctx.asRole('anon', d => d.query('select public.is_league_member(gen_random_uuid())')), denied);
      await assert.rejects(ctx.asRole('anon', d => d.query('select public.generate_league_invite_code()')), denied);
      await assert.rejects(ctx.as('owner', d => d.query('select public.generate_league_invite_code()')), denied);
    });
  });
});

describe('0009 default privileges for postgres (H4)', () => {
  test('changes only postgres defaults for anon/authenticated/PUBLIC; existing objects unchanged; re-run aborts; rollback restores', async () => {
    const db = await buildDb({ migrations: LIVE });
    const before = await privilegeSnapshot(db);
    await db.exec(MIGRATION_0009);
    const after = await privilegeSnapshot(db);
    const d = diff(before, after);
    assert.ok(d.removed.length > 0 && d.removed.every(x => /^default postgres public [rSf] (anon|authenticated) /.test(x)), JSON.stringify(d.removed));
    assert.deepEqual(d.added, ['default postgres (all schemas) f postgres EXECUTE'], 'global function default now owner-only (no PUBLIC)');
    assert.ok(after.some(x => /^default postgres public r service_role /.test(x)), 'service_role defaults kept');
    assert.deepEqual(before.filter(x => !x.startsWith('default ')), after.filter(x => !x.startsWith('default ')), 'existing objects unchanged');

    assert.match(await expectAbort(db, MIGRATION_0009), /already applied/);
    assert.deepEqual(await privilegeSnapshot(db), after);
    await db.exec(DOWN_0009);
    assert.deepEqual(await privilegeSnapshot(db), before);
    assert.match(await expectAbort(db, DOWN_0009), /0009 is not applied/);
  });

  // GLOBAL default ACL entries (defaclnamespace = 0) of postgres granting anon or
  // authenticated anything on tables (r), sequences (S) or functions (f).
  const globalApiDefaults = async db => (await db.query(`select d.defaclobjtype::text t, x.grantee::regrole::text g, x.privilege_type p
    from pg_default_acl d, aclexplode(d.defaclacl) x
   where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype in ('r', 'S', 'f')
     and x.grantee in ('anon'::regrole, 'authenticated'::regrole)`)).rows;

  test('global-default guard: proceeds when postgres has no global default grants to anon/authenticated', async () => {
    for (const migs of [LIVE, RESULTS]) {
      const db = await buildDb({ migrations: migs });
      assert.deepEqual(await globalApiDefaults(db), [], 'precondition: no global grants to the API roles');
      await db.exec(MIGRATION_0009);
      assert.equal((await one(db, `select count(*)::int n from pg_default_acl d, aclexplode(d.defaclacl) x
        where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
          and x.grantee in ('anon'::regrole, 'authenticated'::regrole)`)).n, 0, 'migration applied');
    }
  });

  for (const [type, label, grant] of [['r', 'tables', 'select on tables'], ['S', 'sequences', 'usage on sequences'], ['f', 'functions', 'execute on functions']]) {
    for (const role of ['anon', 'authenticated']) {
      test(`global-default guard: aborts before any change on a global ${label} grant to ${role}`, async () => {
        const db = await buildDb({ migrations: LIVE });
        await db.exec(`alter default privileges for role postgres grant ${grant} to ${role}`);
        assert.deepEqual((await globalApiDefaults(db)).filter(r => r.t === type && r.g === role).length, 1, 'simulated the global grant');
        const before = await privilegeSnapshot(db);
        const msg = await expectAbort(db, MIGRATION_0009);
        assert.match(msg, /^ABORTED: postgres has GLOBAL default privileges \(all schemas\) granting API roles: /);
        assert.match(msg, new RegExp(`${label} -> ${role} ${grant.split(' ')[0].toUpperCase()}`));
        assert.deepEqual(await privilegeSnapshot(db), before, 'nothing changed (object and default privileges)');
      });
    }
  }

  test('objects created after 0009 get no anon/authenticated/PUBLIC privileges; service_role keeps its default', async () => {
    const db = await buildDb({ migrations: [...LIVE, MIGRATION_0009] });
    await inTx(db, async ctx => {
      await ctx.priv(d => d.exec(`create table public.h4_t (id int); create sequence public.h4_s;
        create function public.h4_f() returns int language sql as 'select 1';`));
      const r = await ctx.priv(d => d.query(`select
        has_table_privilege('anon', 'public.h4_t', 'SELECT') a_t, has_table_privilege('authenticated', 'public.h4_t', 'SELECT') u_t,
        has_table_privilege('service_role', 'public.h4_t', 'SELECT') s_t,
        has_sequence_privilege('anon', 'public.h4_s', 'USAGE') a_s, has_sequence_privilege('authenticated', 'public.h4_s', 'USAGE') u_s,
        has_function_privilege('anon', 'public.h4_f()', 'EXECUTE') a_f, has_function_privilege('authenticated', 'public.h4_f()', 'EXECUTE') u_f,
        has_function_privilege('service_role', 'public.h4_f()', 'EXECUTE') s_f`));
      assert.deepEqual(r.rows[0], { a_t: false, u_t: false, s_t: true, a_s: false, u_s: false, a_f: false, u_f: false, s_f: true });
    });
  });

  test('0002–0005 applied after 0009 grant everything they need: identical privileges except the unneeded audit-sequence grants to anon/authenticated', async () => {
    const work = [MIGRATION_0002, MIGRATION_0003, MIGRATION_0004, MIGRATION_0005];
    const without = await buildDb({ migrations: [...LIVE, ...work] });
    const withH4 = await buildDb({ migrations: [...LIVE, MIGRATION_0009, ...work] });
    const objects = async db => (await privilegeSnapshot(db)).filter(x => !x.startsWith('default '));
    const a = await objects(without), b = await objects(withH4);
    assert.ok(a.length > 300, `compared ${a.length} privilege entries`);
    // Only difference: the sequence behind result_audit_log.id no longer inherits
    // the old default grants to anon/authenticated. Nothing needs them: audit rows
    // are written only by the SECURITY DEFINER _result_log (proved below).
    assert.deepEqual(b.filter(x => !a.includes(x)), []);
    assert.deepEqual(a.filter(x => !b.includes(x)), ['anon', 'authenticated'].flatMap(r =>
      ['SELECT', 'UPDATE', 'USAGE'].map(p => `table public.result_audit_log_id_seq ${r} ${p} grantable=false`)));
    // and the result workflow (which writes audit rows) runs end to end
    await inTx(withH4, async ctx => {
      const s = await seedIds(ctx.db);
      const ch = await newChallenge(ctx, { league: s.la, a: s.p.a, b: s.p.b });
      await approved1v1(ctx, ch, 5, 3);
      const lines = await ctx.as('player.b', d => d.query('select count(*)::int n from public.result_player_lines where fixture_id = $1', [ch]));
      assert.equal(lines.rows[0].n, 2);
      const audit = await ctx.priv(d => d.query('select count(*)::int n from public.result_audit_log where fixture_id = $1', [ch]));
      assert.ok(audit.rows[0].n > 0, 'audit rows written without sequence grants to API roles');
    });
  });
});

describe('0007 + 0008 + 0009 together', () => {
  for (const [shape, migs] of SHAPES) {
    test(`${shape}: apply in order, reverse rollback chain restores the exact starting privileges`, async () => {
      const db = await buildDb({ migrations: migs });
      const before = await privilegeSnapshot(db);
      for (const m of HARDENING) await db.exec(m);
      for (const d of [DOWN_0009, DOWN_0008, DOWN_0007]) await db.exec(d);
      assert.deepEqual(await privilegeSnapshot(db), before);
    });
  }

  test('Live shape: the current production app (5746dea) and the 0001 member list keep working; anon is refused; no MAINTAIN', async () => {
    const db = await buildDb({ migrations: [...LIVE, ...HARDENING] });
    await inTx(db, async ctx => {
      const la = await leagueId(db, 'seed:A:league');
      const p = await ctx.as('owner', d => d.query('select * from public.players where league_id = $1', [la]));
      assert.ok(p.rows.length > 0 && 'email' in p.rows[0], 'players select(*)');
      for (const t of ['teams', 'venues', 'matches', 'challenges']) await ctx.as('player.b', d => d.query(`select * from public.${t} where league_id = $1`, [la]));
      const team = (await ctx.as('organiser', d => d.query("insert into public.teams (league_id, name) values ($1, 'H team') returning *", [la]))).rows[0];
      assert.equal((await ctx.as('organiser', d => d.query("update public.teams set name = 'H team 2' where id = $1 returning *", [team.id]))).rows.length, 1);
      const pl = (await ctx.as('organiser', d => d.query("insert into public.players (league_id, team_id, name, email, rank) values ($1, $2, 'H', 'h@example.test', 1) returning *", [la, team.id]))).rows[0];
      assert.equal((await ctx.as('organiser', d => d.query("update public.players set name = 'H2', email = null where id = $1 returning *", [pl.id]))).rows.length, 1);
      assert.equal((await ctx.as('organiser', d => d.query('delete from public.players where id = $1 returning id', [pl.id]))).rows.length, 1);
      const venue = (await ctx.priv(d => d.query("insert into public.venues (league_id, name) values ($1, 'H venue') returning id", [la]))).rows[0].id;
      assert.equal((await ctx.as('organiser', d => d.query('delete from public.venues where id = $1 returning id', [venue]))).rows.length, 1);
      assert.equal((await ctx.as('organiser', d => d.query('delete from public.teams where id = $1 returning id', [team.id]))).rows.length, 1);
      const members = await ctx.as('organiser', d => d.query('select user_id, role from public.league_members where league_id = $1', [la]));
      assert.ok(members.rows.length > 1, 'organiser sees the full member list (0001)');
      const self = await ctx.as('player.b', d => d.query('select user_id from public.league_members where league_id = $1', [la]));
      assert.equal(self.rows.length, 1, 'a plain player still sees only their own membership');
      const created = (await ctx.as('outsider', d => d.query("select * from public.create_league('Combined', '2026 Season')"))).rows[0];
      assert.match(created.invite_code, /^[0-9A-F]{8}$/);
      await ctx.as('player.b', d => d.query('select public.join_league_by_code($1)', [created.invite_code]));
      await ctx.as('owner', d => d.query('select * from public.subscriptions'));
      for (const t of ['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges'])
        await assert.rejects(ctx.asRole('anon', d => d.query(`select 1 from public.${t} limit 1`)), denied, `anon ${t}`);
      await assert.rejects(ctx.asRole('anon', d => d.query('select public.is_league_member(gen_random_uuid())')), denied);
      await assert.rejects(ctx.asRole('anon', d => d.query("select public.create_league('x', 'y')")), denied);
      for (const t of TABLES8)
        assert.equal((await one(db, `select has_table_privilege('authenticated', 'public.${t}', 'MAINTAIN') v`)).v, false, `${t} MAINTAIN`);
    });
  });
});
