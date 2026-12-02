-- =============================================================================
-- RackStats — rollback/0007_down.sql   (reverses 0007_revoke_elevated_table_privileges.sql)
-- =============================================================================
-- Re-grants to authenticated exactly what 0007 removed: MAINTAIN on the
-- 8 tables, and REFERENCES and TRIGGER on match_result_submissions.
-- No other privilege is touched. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if exists (select 1
               from unnest(array['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges',
                                 'match_result_submissions']) t
              where to_regclass('public.' || t) is null) then
    raise exception 'ABORTED: a table is missing. Nothing was changed.';
  end if;
  if exists (select 1
               from unnest(array['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges',
                                 'match_result_submissions']) t
              where has_table_privilege('authenticated', 'public.' || t, 'MAINTAIN'))
     or has_table_privilege('authenticated', 'public.match_result_submissions', 'REFERENCES')
     or has_table_privilege('authenticated', 'public.match_result_submissions', 'TRIGGER') then
    raise exception 'ABORTED: migration 0007 is not applied (authenticated already holds one of these privileges). Nothing was changed.';
  end if;
end
$guard$;

create temporary table _d0007_before on commit drop as
select c.relname::text as t, a.grantor, a.grantee, a.privilege_type, a.is_grantable
  from pg_catalog.pg_class c, aclexplode(c.relacl) a
 where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm');

grant maintain on table
  public.leagues, public.league_members, public.teams, public.venues,
  public.players, public.matches, public.challenges, public.match_result_submissions
to authenticated;
grant references, trigger on table public.match_result_submissions to authenticated;

do $check$
begin
  if exists (select 1
               from unnest(array['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges',
                                 'match_result_submissions']) t
              where not has_table_privilege('authenticated', 'public.' || t, 'MAINTAIN'))
     or not has_table_privilege('authenticated', 'public.match_result_submissions', 'REFERENCES')
     or not has_table_privilege('authenticated', 'public.match_result_submissions', 'TRIGGER') then
    raise exception 'ABORTED: self-check failed (privileges not restored). Nothing was changed.';
  end if;
  if (select count(*) from _d0007_before) + 10 <>
     (select count(*) from pg_catalog.pg_class c, aclexplode(c.relacl) a
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm'))
     or exists ((select * from _d0007_before)
                except all
                (select c.relname::text, a.grantor, a.grantee, a.privilege_type, a.is_grantable
                   from pg_catalog.pg_class c, aclexplode(c.relacl) a
                  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm'))) then
    raise exception 'ABORTED: self-check failed (unexpected privilege change). Nothing was changed.';
  end if;
end
$check$;

commit;
