-- =============================================================================
-- RackStats — 0009_default_privileges.sql   (hardening H4)
-- =============================================================================
-- PURPOSE
--   Changes the DEFAULT privileges of role postgres (the SQL Editor role that
--   runs RackStats migrations), so that FUTURE objects it creates are no longer
--   automatically granted to the API roles:
--     * schema public, tables:    revoke ALL from anon, authenticated
--     * schema public, sequences: revoke ALL from anon, authenticated
--     * schema public, functions: revoke ALL from anon, authenticated
--     * all schemas, functions:   revoke the built-in EXECUTE for PUBLIC
--
-- DEFAULT PRIVILEGES vs EXISTING OBJECTS
--   Default privileges are applied only when an object is CREATED. This
--   migration does not change the privileges of any existing table, sequence,
--   view or function (the self-check verifies that). After it, every new
--   object needs explicit GRANTs in its migration; 0002–0005 already grant
--   explicitly (verified by tests/db/hardening_privileges.test.js).
--
-- NOT CHANGED: service_role defaults; defaults of any other creator role
-- (including supabase_admin, which this role cannot change).
--
-- GUARD: aborts if postgres has GLOBAL (all-schemas) default privileges that
-- grant anon or authenticated anything on tables, sequences or functions;
-- those would survive the schema-level revokes and are out of scope here.
--
-- ENVIRONMENTS: Live and Staging. Must be run as postgres (or a member of it).
-- ROLLBACK: supabase/rollback/0009_down.sql. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_missing text;
  v_global  text;
begin
  if to_regrole('postgres') is null or not pg_has_role(current_user, 'postgres', 'MEMBER') then
    raise exception 'ABORTED: must be run as postgres (or a member of postgres). Nothing was changed.';
  end if;
  -- Starting state: postgres's defaults in public grant to anon and authenticated
  -- for tables (r), sequences (S) and functions (f).
  select string_agg(o.t || ' -> ' || g, ', ' order by o.t, g) into v_missing
    from (values ('r'), ('S'), ('f')) o(t), unnest(array['anon', 'authenticated']) g
   where not exists (select 1 from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
                      where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
                        and d.defaclobjtype::text = o.t and x.grantee = g::regrole);
  if v_missing is not null then
    raise exception 'ABORTED: default privileges differ from the audited state (missing: %). Is 0009 already applied? Nothing was changed.', v_missing;
  end if;
  -- PUBLIC must still get EXECUTE on new functions (built-in default, or an explicit global entry).
  if exists (select 1 from pg_catalog.pg_default_acl d
              where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f'
                and not exists (select 1 from aclexplode(d.defaclacl) x where x.grantee = 0 and x.privilege_type = 'EXECUTE')) then
    raise exception 'ABORTED: PUBLIC already lacks default EXECUTE on functions (is 0009 already applied?). Nothing was changed.';
  end if;
  -- GLOBAL defaults (defaclnamespace = 0, i.e. all schemas) that grant anon or
  -- authenticated anything on future tables, sequences or functions would keep
  -- applying after the schema-level revokes below. This migration does not
  -- handle them, so it refuses to run and names each such grant.
  select string_agg(case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' else 'functions' end
                    || ' -> ' || x.grantee::regrole::text || ' ' || x.privilege_type, ', '
                    order by d.defaclobjtype, x.grantee::regrole::text, x.privilege_type)
    into v_global
    from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
   where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0
     and d.defaclobjtype in ('r', 'S', 'f')
     and x.grantee in ('anon'::regrole, 'authenticated'::regrole);
  if v_global is not null then
    raise exception 'ABORTED: postgres has GLOBAL default privileges (all schemas) granting API roles: %. Remove them in a separate, reviewed change first. Nothing was changed.', v_global;
  end if;
end
$guard$;

-- Before-state: default ACL entries, and a fingerprint of every existing object's privileges.
create temporary table _m0009_defaults on commit drop as
select d.defaclrole, d.defaclnamespace, d.defaclobjtype::text as objtype, x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x;
create temporary table _m0009_objects on commit drop as
select md5(coalesce((select string_agg(oid::text || '=' || coalesce(relacl::text, ''), ',' order by oid) from pg_catalog.pg_class where relpersistence <> 't'), '')
        || coalesce((select string_agg(oid::text || '=' || coalesce(proacl::text, ''), ',' order by oid) from pg_catalog.pg_proc), '')
        || coalesce((select string_agg(oid::text || '=' || coalesce(nspacl::text, ''), ',' order by oid) from pg_catalog.pg_namespace), '')) as h;

alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
alter default privileges for role postgres revoke execute on functions from public;

do $check$
begin
  if exists (select 1 from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
              where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
                and d.defaclobjtype in ('r', 'S', 'f') and x.grantee in ('anon'::regrole, 'authenticated'::regrole)) then
    raise exception 'ABORTED: self-check failed (anon/authenticated still in postgres default privileges). Nothing was changed.';
  end if;
  if not exists (select 1 from pg_catalog.pg_default_acl d
                  where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f'
                    and not exists (select 1 from aclexplode(d.defaclacl) x where x.grantee = 0)) then
    raise exception 'ABORTED: self-check failed (PUBLIC default EXECUTE on functions not removed). Nothing was changed.';
  end if;
  -- Every default entry for other grantees (service_role, other creators) is unchanged.
  if exists ((select * from _m0009_defaults where not (defaclrole = 'postgres'::regrole and
                ((defaclnamespace = 'public'::regnamespace and objtype in ('r', 'S', 'f') and grantee in ('anon'::regrole, 'authenticated'::regrole))
                 or (defaclnamespace = 0 and objtype = 'f'))))
             except all
             (select d.defaclrole, d.defaclnamespace, d.defaclobjtype::text, x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
               where not (d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f')))
     or exists ((select d.defaclrole, d.defaclnamespace, d.defaclobjtype::text, x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
                  where not (d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f'))
                except all
                (select * from _m0009_defaults where not (defaclrole = 'postgres'::regrole and
                   ((defaclnamespace = 'public'::regnamespace and objtype in ('r', 'S', 'f') and grantee in ('anon'::regrole, 'authenticated'::regrole))
                    or (defaclnamespace = 0 and objtype = 'f'))))) then
    raise exception 'ABORTED: self-check failed (another default privilege changed). Nothing was changed.';
  end if;
  -- No existing object's privileges changed.
  if (select h from _m0009_objects) <>
     md5(coalesce((select string_agg(oid::text || '=' || coalesce(relacl::text, ''), ',' order by oid) from pg_catalog.pg_class where relpersistence <> 't'), '')
      || coalesce((select string_agg(oid::text || '=' || coalesce(proacl::text, ''), ',' order by oid) from pg_catalog.pg_proc), '')
      || coalesce((select string_agg(oid::text || '=' || coalesce(nspacl::text, ''), ',' order by oid) from pg_catalog.pg_namespace), '')) then
    raise exception 'ABORTED: self-check failed (privileges of existing objects changed). Nothing was changed.';
  end if;
end
$check$;

commit;
