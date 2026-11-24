// A comparable snapshot of the schema (public, rackstats_private): columns,
// constraints, indexes, views, policies, triggers, functions and privileges.
// Used to prove that the rollback chain restores the 0001 schema exactly.
const SNAPSHOT_SQL = `
with rels as (
  select c.oid, n.nspname, c.relname, c.relkind
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public', 'rackstats_private') and c.relkind in ('r', 'v', 'i', 'S')
)
select jsonb_build_object(
  'schemas', (select coalesce(jsonb_agg(nspname order by nspname), '[]') from pg_namespace
               where nspname in ('public', 'rackstats_private')),
  'relations', (select coalesce(jsonb_agg(x order by x), '[]') from (select nspname || '.' || relname || ':' || relkind::text as x from rels) s),
  'columns', (select coalesce(jsonb_agg(x order by x), '[]') from (
     select r.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
            || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') as x
       from rels r join pg_attribute a on a.attrelid = r.oid
       left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where r.relkind in ('r', 'v') and a.attnum > 0 and not a.attisdropped) s),
  'constraints', (select coalesce(jsonb_agg(x order by x), '[]') from (
     select r.relname || '.' || con.conname || ' ' || pg_get_constraintdef(con.oid) as x
       from pg_constraint con join rels r on r.oid = con.conrelid) s),
  'indexes', (select coalesce(jsonb_agg(indexdef order by indexdef), '[]') from pg_indexes where schemaname = 'public'),
  'views', (select coalesce(jsonb_agg(viewname || ': ' || definition order by viewname), '[]') from pg_views where schemaname = 'public'),
  'policies', (select coalesce(jsonb_agg(x order by x), '[]') from (select tablename || '.' || policyname || ' ' || permissive || ' ' || cmd || ' ' || roles::text
                 || ' using=' || coalesce(qual, '') || ' check=' || coalesce(with_check, '') as x
               from pg_policies where schemaname = 'public') s),
  'rls', (select coalesce(jsonb_agg(x order by x), '[]') from (select r.relname || ' rls=' || c.relrowsecurity as x
            from rels r join pg_class c on c.oid = r.oid where r.relkind = 'r') s),
  'triggers', (select coalesce(jsonb_agg(x order by x), '[]') from (select pg_get_triggerdef(t.oid) as x
                 from pg_trigger t join rels r on r.oid = t.tgrelid where not t.tgisinternal) s),
  'functions', (select coalesce(jsonb_agg(x order by x), '[]') from (
     select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') definer=' || p.prosecdef
            || ' config=' || coalesce(p.proconfig::text, '') || ' owner=' || pg_get_userbyid(p.proowner)
            || ' src=' || md5(p.prosrc) as x
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'rackstats_private')) s),
  'function_acl', (select coalesce(jsonb_agg(x order by x), '[]') from (
     select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') '
            || case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end || ' ' || a.privilege_type as x
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where n.nspname in ('public', 'rackstats_private')) s),
  'table_acl', (select coalesce(jsonb_agg(x order by x), '[]') from (
     select r.relname || ' ' || case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end || ' ' || a.privilege_type as x
       from rels r join pg_class c on c.oid = r.oid
       cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      where r.relkind in ('r', 'v')) s),
  'schema_acl', (select coalesce(jsonb_agg(x order by x), '[]') from (
     select n.nspname || ' ' || case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end || ' ' || a.privilege_type as x
       from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
      where n.nspname in ('public', 'rackstats_private')) s)
) as snapshot`;

const ARCHIVED = /result_audit_log_archived_\d{14}/;

// Snapshot with the archived audit-log objects removed (they are expected to
// remain after a rollback and are checked separately).
export async function schemaSnapshot(db, { dropArchived = true } = {}) {
  const snap = (await db.query(SNAPSHOT_SQL)).rows[0].snapshot;
  if (!dropArchived) return snap;
  for (const k of Object.keys(snap)) snap[k] = snap[k].filter(x => !ARCHIVED.test(x));
  return snap;
}
