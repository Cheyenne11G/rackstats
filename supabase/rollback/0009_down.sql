-- =============================================================================
-- RackStats — rollback/0009_down.sql   (reverses 0009_default_privileges.sql)
-- =============================================================================
-- Restores postgres's default privileges: ALL on future public tables,
-- sequences and functions for anon and authenticated, and the built-in
-- EXECUTE for PUBLIC on future functions. Objects created while 0009 was in
-- force keep their privileges (default privileges only apply at creation).
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if not pg_has_role(current_user, 'postgres', 'MEMBER') then
    raise exception 'ABORTED: must be run as postgres (or a member of postgres). Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
              where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
                and d.defaclobjtype in ('r', 'S', 'f') and x.grantee in ('anon'::regrole, 'authenticated'::regrole))
     or not exists (select 1 from pg_catalog.pg_default_acl d
                     where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f'
                       and not exists (select 1 from aclexplode(d.defaclacl) x where x.grantee = 0)) then
    raise exception 'ABORTED: migration 0009 is not applied. Nothing was changed.';
  end if;
end
$guard$;

alter default privileges for role postgres in schema public grant all on tables    to anon, authenticated;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated;
alter default privileges for role postgres grant execute on functions to public;

do $check$
begin
  if (select count(*) from (values ('r'), ('S'), ('f')) o(t), unnest(array['anon', 'authenticated']) g
       where exists (select 1 from pg_catalog.pg_default_acl d, aclexplode(d.defaclacl) x
                      where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
                        and d.defaclobjtype::text = o.t and x.grantee = g::regrole)) <> 6
     or exists (select 1 from pg_catalog.pg_default_acl d
                 where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f'
                   and not exists (select 1 from aclexplode(d.defaclacl) x where x.grantee = 0 and x.privilege_type = 'EXECUTE')) then
    raise exception 'ABORTED: self-check failed (default privileges not restored). Nothing was changed.';
  end if;
end
$check$;

commit;
