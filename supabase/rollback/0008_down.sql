-- =============================================================================
-- RackStats — rollback/0008_down.sql   (reverses 0008_function_privileges.sql)
-- =============================================================================
-- Restores the exact original ACLs (0000_baseline.sql section 6, required by
-- the 0008 guard) and removes the search_path setting:
--   is_league_member(uuid):        owner, anon, authenticated, service_role (no PUBLIC)
--   generate_league_invite_code(): owner, PUBLIC, anon, authenticated, service_role
-- Guard: exactly the ACLs 0008 leaves. Self-check: exactly the original ACLs.
-- Function bodies are not touched. RUN IT WHOLE. Single transaction.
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
  -- COALESCE: an empty ACL ('{}') is compared as an empty array, never as NULL.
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

  if not (v_ilm @> array['owner<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']
          and v_ilm <@ array['owner<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE'])
     or not (v_gen @> array['owner<-owner EXECUTE', 'service_role<-owner EXECUTE']
             and v_gen <@ array['owner<-owner EXECUTE', 'service_role<-owner EXECUTE'])
     or (select proconfig from pg_catalog.pg_proc where oid = 'public.generate_league_invite_code()'::regprocedure)
          is distinct from array['search_path=""'] then
    raise exception 'ABORTED: migration 0008 is not applied, or privileges changed since (% and %). Nothing was changed.', v_ilm, v_gen;
  end if;
end
$guard$;

-- is_league_member: only anon is re-granted (PUBLIC held no EXECUTE originally).
grant execute on function public.is_league_member(uuid) to anon;
alter function public.generate_league_invite_code() reset search_path;
grant execute on function public.generate_league_invite_code() to public, anon, authenticated;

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

  if not (v_ilm @> array['owner<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']
          and v_ilm <@ array['owner<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE'])
     or not (v_gen @> array['owner<-owner EXECUTE', 'PUBLIC<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE']
             and v_gen <@ array['owner<-owner EXECUTE', 'PUBLIC<-owner EXECUTE', 'anon<-owner EXECUTE', 'authenticated<-owner EXECUTE', 'service_role<-owner EXECUTE'])
     or (select proconfig from pg_catalog.pg_proc where oid = 'public.generate_league_invite_code()'::regprocedure) is not null then
    raise exception 'ABORTED: self-check failed (restored privileges are % and %). Nothing was changed.', v_ilm, v_gen;
  end if;
end
$check$;

commit;
