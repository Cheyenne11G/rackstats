-- =============================================================================
-- RackStats — 0008_function_privileges.sql   (hardening H3)
-- =============================================================================
-- STARTING ACLs (0000_baseline.sql section 6 and the Live audit, check 5.3).
-- The guard requires exactly these (grantee, grantor, privilege, grant
-- option), so the rollback can restore them exactly:
--   is_league_member(uuid):        owner, anon, authenticated, service_role
--                                  (NO PUBLIC: the baseline revoked it)
--   generate_league_invite_code(): owner, PUBLIC, anon, authenticated, service_role
-- RESULTING ACLs:
--   is_league_member(uuid):        owner, authenticated, service_role
--   generate_league_invite_code(): owner, service_role
--
-- PURPOSE
--   1. public.is_league_member(uuid): revoke EXECUTE from anon (and from
--      PUBLIC, which holds none in the audited state; listed defensively).
--      Keeps authenticated (every RLS policy that calls it is TO authenticated,
--      and policies run with the caller's privileges) and service_role.
--      anon has no table access, so it never evaluates those policies.
--   2. public.generate_league_invite_code(): fix search_path to '' and revoke
--      EXECUTE from PUBLIC, anon and authenticated. Its only caller is the
--      leagues.invite_code column default; leagues rows are inserted only by
--      create_league (SECURITY DEFINER, runs as the function owner).
--      service_role keeps EXECUTE: it holds INSERT on leagues, and an insert
--      without invite_code evaluates this default as the inserting role.
--      With search_path '' the body still resolves: its only table reference
--      is schema-qualified (public.leagues) and gen_random_uuid, upper, substr
--      and replace are in pg_catalog, which is always searched.
--
-- NOT CHANGED: function bodies, owners, SECURITY DEFINER/INVOKER, every other
-- function and every table privilege.
--
-- ENVIRONMENTS: Live baseline and Staging (the guard checks the functions'
-- actual state). ROLLBACK: supabase/rollback/0008_down.sql.
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_ilm text[];
  v_gen text[];
begin
  if to_regprocedure('public.is_league_member(uuid)') is null
     or to_regprocedure('public.generate_league_invite_code()') is null then
    raise exception 'ABORTED: is_league_member(uuid) or generate_league_invite_code() not found. Nothing was changed.';
  end if;
  if not (select prosecdef from pg_catalog.pg_proc where oid = 'public.is_league_member(uuid)'::regprocedure)
     or (select prosecdef from pg_catalog.pg_proc where oid = 'public.generate_league_invite_code()'::regprocedure) then
    raise exception 'ABORTED: unexpected SECURITY DEFINER/INVOKER setting. Nothing was changed.';
  end if;
  if (select proconfig from pg_catalog.pg_proc where oid = 'public.generate_league_invite_code()'::regprocedure) is not null then
    raise exception 'ABORTED: generate_league_invite_code() already has configuration settings (is 0008 already applied?). Nothing was changed.';
  end if;

  -- Exact ACL entries as 'grantee<-grantor PRIVILEGE[ WITH GRANT OPTION]';
  -- 'owner' = the function owner, 'PUBLIC' = grantee 0.
  -- COALESCE: an empty ACL ('{}') yields no rows; compare it as an empty array,
  -- never as NULL (a NULL comparison would let the IF fall through).
  select coalesce(array_agg((case when x.grantee = 0 then 'PUBLIC' when x.grantee = p.proowner then 'owner' else x.grantee::regrole::text end)
                   || '<-' || (case when x.grantor = p.proowner then 'owner' else x.grantor::regrole::text end)
                   || ' ' || x.privilege_type || case when x.is_grantable then ' WITH GRANT OPTION' else '' end), '{}'::text[])
    into v_ilm
    from pg_catalog.pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
   where p.oid = 'public.is_league_member(uuid)'::regprocedure;
  select coalesce(array_agg((case when x.grantee = 0 then 'PUBLIC' when x.grantee = p.proowner then 'owner' else x.grantee::regrole::text end)
                   || '<-' || (case when x.grantor = p.proowner then 'owner' else x.grantor::regrole::text end)
                   || ' ' || x.privilege_type || case when x.is_grantable then ' WITH GRANT OPTION' else '' end), '{}'::text[])
    into v_gen
    from pg_catalog.pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
   where p.oid = 'public.generate_league_invite_code()'::regprocedure;

  if not (v_ilm @> array['owner<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']
          and v_ilm <@ array['owner<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']) then
    raise exception 'ABORTED: is_league_member(uuid) privileges differ from the audited state (%). Is 0008 already applied? Nothing was changed.', v_ilm;
  end if;
  if not (v_gen @> array['owner<-owner EXECUTE', 'PUBLIC<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']
          and v_gen <@ array['owner<-owner EXECUTE', 'PUBLIC<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']) then
    raise exception 'ABORTED: generate_league_invite_code() privileges differ from the audited state (%). Nothing was changed.', v_gen;
  end if;
end
$guard$;

create temporary table _m0008_before on commit drop as
select p.oid, p.prosrc, p.prosecdef, p.proowner, p.provolatile
  from pg_catalog.pg_proc p
 where p.oid in ('public.is_league_member(uuid)'::regprocedure, 'public.generate_league_invite_code()'::regprocedure);

revoke execute on function public.is_league_member(uuid) from public, anon;
alter function public.generate_league_invite_code() set search_path = '';
revoke execute on function public.generate_league_invite_code() from public, anon, authenticated;

do $check$
declare
  v_ilm text[];
  v_gen text[];
begin
  select coalesce(array_agg((case when x.grantee = 0 then 'PUBLIC' when x.grantee = p.proowner then 'owner' else x.grantee::regrole::text end)
                   || '<-' || (case when x.grantor = p.proowner then 'owner' else x.grantor::regrole::text end)
                   || ' ' || x.privilege_type || case when x.is_grantable then ' WITH GRANT OPTION' else '' end), '{}'::text[])
    into v_ilm
    from pg_catalog.pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
   where p.oid = 'public.is_league_member(uuid)'::regprocedure;
  select coalesce(array_agg((case when x.grantee = 0 then 'PUBLIC' when x.grantee = p.proowner then 'owner' else x.grantee::regrole::text end)
                   || '<-' || (case when x.grantor = p.proowner then 'owner' else x.grantor::regrole::text end)
                   || ' ' || x.privilege_type || case when x.is_grantable then ' WITH GRANT OPTION' else '' end), '{}'::text[])
    into v_gen
    from pg_catalog.pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
   where p.oid = 'public.generate_league_invite_code()'::regprocedure;

  -- Exact resulting ACLs.
  if not (v_ilm @> array['owner<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']
          and v_ilm <@ array['owner<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE'])
     or not (v_gen @> array['owner<-owner EXECUTE', 'service_role<-owner EXECUTE']
             and v_gen <@ array['owner<-owner EXECUTE', 'service_role<-owner EXECUTE']) then
    raise exception 'ABORTED: self-check failed (resulting privileges are % and %). Nothing was changed.', v_ilm, v_gen;
  end if;
  -- Effective EXECUTE (also covers inherited grants).
  if has_function_privilege('anon', 'public.is_league_member(uuid)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.is_league_member(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.is_league_member(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.generate_league_invite_code()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.generate_league_invite_code()', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.generate_league_invite_code()', 'EXECUTE') then
    raise exception 'ABORTED: self-check failed (effective EXECUTE privileges). Nothing was changed.';
  end if;
  if (select proconfig from pg_catalog.pg_proc where oid = 'public.generate_league_invite_code()'::regprocedure)
       is distinct from array['search_path=""'] then
    raise exception 'ABORTED: self-check failed (search_path). Nothing was changed.';
  end if;
  -- Bodies, owners, security and volatility unchanged.
  if exists (select 1 from _m0008_before b join pg_catalog.pg_proc p on p.oid = b.oid
              where (p.prosrc, p.prosecdef, p.proowner, p.provolatile) is distinct from (b.prosrc, b.prosecdef, b.proowner, b.provolatile)) then
    raise exception 'ABORTED: self-check failed (function definition changed). Nothing was changed.';
  end if;
  -- The function still works with the empty search_path (read-only call).
  if public.generate_league_invite_code() !~ '^[0-9A-F]{8}$' then
    raise exception 'ABORTED: self-check failed (generate_league_invite_code() no longer returns a code). Nothing was changed.';
  end if;
end
$check$;

commit;
