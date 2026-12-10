// Test helper: a throwaway in-memory PostgreSQL 17 (PGlite) with minimal
// Supabase stand-ins, so RLS policies and RPCs can be tested locally.
// No network. Never connects to any Supabase project.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const repoFile = rel => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

export const BASELINE = repoFile('supabase/migrations/0000_baseline.sql');
export const MIGRATION_0001 = repoFile('supabase/migrations/0001_organisers_can_view_league_members.sql');
export const MIGRATION_0002 = repoFile('supabase/migrations/0002_results_schema.sql');
export const MIGRATION_0003 = repoFile('supabase/migrations/0003_results_functions.sql');
export const MIGRATION_0004 = repoFile('supabase/migrations/0004_results_enable.sql');
export const MIGRATION_0005 = repoFile('supabase/migrations/0005_results_audit_privacy.sql');
// Hardening (0007–0009) and players column privacy (0010). 0006 is retired
// (never-applied draft, replaced by 0010).
export const MIGRATION_0007 = repoFile('supabase/migrations/0007_revoke_elevated_table_privileges.sql');
export const MIGRATION_0008 = repoFile('supabase/migrations/0008_function_privileges.sql');
export const MIGRATION_0009 = repoFile('supabase/migrations/0009_default_privileges.sql');
export const MIGRATION_0010 = repoFile('supabase/migrations/0010_players_column_privacy.sql');
// Players archive visibility (0011): SELECT (archived_at) only; requires 0002 and 0010.
export const MIGRATION_0011 = repoFile('supabase/migrations/0011_players_archive_visibility.sql');
// Subscriptions and payments (0012): requires 0003 (rackstats_private).
export const MIGRATION_0012 = repoFile('supabase/migrations/0012_subscriptions_billing.sql');
export const DOWN_0002 = repoFile('supabase/rollback/0002_down.sql');
export const DOWN_0003 = repoFile('supabase/rollback/0003_down.sql');
export const DOWN_0004 = repoFile('supabase/rollback/0004_down.sql');
export const DOWN_0005 = repoFile('supabase/rollback/0005_down.sql');
export const DOWN_0007 = repoFile('supabase/rollback/0007_down.sql');
export const DOWN_0008 = repoFile('supabase/rollback/0008_down.sql');
export const DOWN_0009 = repoFile('supabase/rollback/0009_down.sql');
export const DOWN_0010 = repoFile('supabase/rollback/0010_down.sql');
export const DOWN_0011 = repoFile('supabase/rollback/0011_down.sql');
export const DOWN_0012 = repoFile('supabase/rollback/0012_down.sql');
export const MIGRATION_0013 = repoFile('supabase/migrations/0013_audit_log_sequence_privileges.sql');
export const DOWN_0013 = repoFile('supabase/rollback/0013_down.sql');
export const MIGRATION_0014 = repoFile('supabase/migrations/0014_billing_grace_from_period_end.sql');
export const DOWN_0014 = repoFile('supabase/rollback/0014_down.sql');
export const MIGRATION_0015 = repoFile('supabase/migrations/0015_my_game_and_organiser_hub.sql');
export const DOWN_0015 = repoFile('supabase/rollback/0015_down.sql');
export const MIGRATION_0016 = repoFile('supabase/migrations/0016_account_avatars.sql');
export const DOWN_0016 = repoFile('supabase/rollback/0016_down.sql');
export const MIGRATION_0017 = repoFile('supabase/migrations/0017_competitions.sql');
export const DOWN_0017 = repoFile('supabase/rollback/0017_down.sql');
export const MIGRATION_0018 = repoFile('supabase/migrations/0018_league_imports.sql');
export const DOWN_0018 = repoFile('supabase/rollback/0018_down.sql');
export const MIGRATION_0019 = repoFile('supabase/migrations/0019_competition_events_hardening.sql');
export const DOWN_0019 = repoFile('supabase/rollback/0019_down.sql');
export const MIGRATION_0020 = repoFile('supabase/migrations/0020_imported_result_verification.sql');
export const DOWN_0020 = repoFile('supabase/rollback/0020_down.sql');
// PROPOSED (not in LIVE_SEQUENCE until approved): import history outlives its league / fixture / account.
export const MIGRATION_0021 = repoFile('supabase/migrations/0021_import_history_retention.sql');
export const DOWN_0021 = repoFile('supabase/rollback/0021_down.sql');
// The result workflow, in order (requires 0001 first).
export const RESULTS = [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003, MIGRATION_0004, MIGRATION_0005];
// Privilege hardening, independent of the result workflow (H1, H3, H4).
export const HARDENING = [MIGRATION_0007, MIGRATION_0008, MIGRATION_0009];
// The full Live sequence (Phases A, B, D, E) in the approved order. 0019 fixes
// 0017 and is applied straight after it, before 0018; 0020 follows 0018
// (docs/LIVE_LAUNCH.md).
export const LIVE_SEQUENCE = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016, MIGRATION_0017, MIGRATION_0019, MIGRATION_0018, MIGRATION_0020];
export const SEED = repoFile('supabase/seed/staging_seed.sql');

export const TEST_USERS = ['owner', 'organiser', 'player.a', 'player.b', 'outsider'];
export const email = name => `${name}@rackstats.test`;

// Mirrors Supabase: the real auth.uid() definition, the grants that
// anon/authenticated have on the auth schema, service_role's BYPASSRLS
// attribute, and Supabase's default privileges (new tables, views, functions
// and sequences in public are granted to anon, authenticated and service_role).
const SUPABASE_STUBS = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  create schema extensions; create schema auth; create schema storage;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text unique,
    email_confirmed_at timestamptz,
    raw_user_meta_data jsonb default '{}'
  );
  create function auth.uid() returns uuid language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  -- storage.objects as Supabase Storage keeps it: RLS on, the API roles hold
  -- table privileges, and only policies decide. (The storage API itself, which
  -- also enforces the bucket's size and type limits, is not emulated.)
  create table storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text,
    owner_id text, metadata jsonb, created_at timestamptz default now(), unique (bucket_id, name));
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
  grant all on storage.objects to anon, authenticated, service_role;
`;

// Builds: stubs → baseline → 5 confirmed test users → staging seed → optional
// migrations. With seed: 'after', the seed runs after the migrations instead
// (proves it still works on a migrated database); seed: false skips it.
export async function buildDb({ migrations = [], seed = 'before' } = {}) {
  const db = new PGlite({ extensions: { uuid_ossp, pgcrypto } });
  await db.exec(SUPABASE_STUBS);
  await db.exec(BASELINE);
  await db.exec(TEST_USERS.map(u =>
    `insert into auth.users (email, email_confirmed_at) values ('${email(u)}', now());`).join('\n'));
  if (seed === 'before') await db.exec(SEED);
  for (const m of migrations) await db.exec(m);
  if (seed === 'after') await db.exec(SEED);
  return db;
}

// Runs a migration script that is expected to abort; clears the aborted
// transaction afterwards and returns the error message.
export async function expectAbort(db, sql) {
  try {
    await db.exec(sql);
  } catch (err) {
    await db.exec('rollback').catch(() => {});
    return err.message;
  }
  throw new Error('expected the script to abort, but it succeeded');
}

// Runs fn(ctx) in ONE transaction that is always rolled back. Inside, each
// ctx.as / ctx.asRole / ctx.priv call runs in its own savepoint, so a call
// that fails (for example an expected permission error) is undone and the
// test can continue. ctx.as(user) = role authenticated with that user's JWT
// claims; ctx.asRole(role) = a bare API role (anon / service_role);
// ctx.priv = the database owner (postgres), like the dashboard SQL editor.
export async function inTx(db, fn) {
  await db.exec('begin');
  try {
    return await fn(makeCtx(db));
  } finally {
    await db.exec('rollback');
  }
}

function makeCtx(db) {
  let n = 0;
  const run = async (enter, fn) => {
    const sp = `sp_${++n}`;
    await db.exec(`savepoint ${sp}`);
    try {
      await enter();
      const out = await fn(db);
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claims', '', true)");
      await db.exec(`release savepoint ${sp}`);
      return out;
    } catch (err) {
      await db.exec(`rollback to savepoint ${sp}`);
      await db.exec(`release savepoint ${sp}`);
      throw err;
    }
  };
  return {
    db,
    as: (name, fn) => run(async () => {
      const id = await userId(db, name);
      await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })]);
      await db.exec('set local role authenticated');
    }, fn),
    asRole: (role, fn) => run(async () => {
      await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role })]);
      await db.exec(`set local role ${role}`);
    }, fn),
    priv: fn => run(async () => {}, fn)
  };
}

export async function leagueId(db, tag) {
  return (await db.query('select id from public.leagues where legacy_id = $1', [tag])).rows[0].id;
}
export async function userId(db, name) {
  return (await db.query('select id from auth.users where email = $1', [email(name)])).rows[0].id;
}

// Runs fn(tx) as the given test user (role `authenticated` + JWT claims) inside
// a transaction that is ALWAYS rolled back, so tests never change shared state.
export async function asUser(db, name, fn) {
  const id = await userId(db, name);
  await db.exec('begin');
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)",
      [JSON.stringify({ sub: id, role: 'authenticated' })]);
    await db.exec('set local role authenticated');
    return await fn(db);
  } finally {
    await db.exec('rollback');
  }
}

// Every privilege in public and rackstats_private as a sorted list of strings
// (order-insensitive): table, column, function, schema and default privileges,
// plus function search_path settings. Used to prove that a migration changes
// exactly what it should and that its rollback restores the previous state.
export async function privilegeSnapshot(db) {
  return (await db.query(`
    with g(oid, name) as (select 0::oid, 'PUBLIC' union all select oid, rolname::text from pg_roles)
    select 'table ' || n.nspname || '.' || c.relname || ' ' || g.name || ' ' || x.privilege_type || ' grantable=' || x.is_grantable as k
      from pg_class c join pg_namespace n on n.oid = c.relnamespace,
           aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x join g on g.oid = x.grantee
     where n.nspname in ('public', 'rackstats_private') and c.relkind in ('r', 'v', 'm', 'p', 'S')
    union all
    select 'column ' || c.relname || '.' || a.attname || ' ' || g.name || ' ' || x.privilege_type
      from pg_attribute a join pg_class c on c.oid = a.attrelid, aclexplode(a.attacl) x join g on g.oid = x.grantee
     where c.relnamespace = 'public'::regnamespace and a.attnum > 0
    union all
    select 'function ' || p.oid::regprocedure::text || ' ' || g.name || ' ' || x.privilege_type
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
           aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x join g on g.oid = x.grantee
     where n.nspname in ('public', 'rackstats_private')
    union all
    select 'config ' || p.oid::regprocedure::text || ' ' || coalesce(array_to_string(p.proconfig, ','), 'none')
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'rackstats_private')
    union all
    select 'schema ' || n.nspname || ' ' || g.name || ' ' || x.privilege_type
      from pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x join g on g.oid = x.grantee
     where n.nspname in ('public', 'rackstats_private')
    union all
    select 'default ' || d.defaclrole::regrole::text || ' ' || coalesce(nullif(d.defaclnamespace, 0)::regnamespace::text, '(all schemas)')
           || ' ' || d.defaclobjtype::text || ' ' || g.name || ' ' || x.privilege_type
      from pg_default_acl d, aclexplode(d.defaclacl) x join g on g.oid = x.grantee
    order by 1`)).rows.map(r => r.k);
}
