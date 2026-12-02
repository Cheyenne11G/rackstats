-- =============================================================================
-- RackStats — 0007_revoke_elevated_table_privileges.sql   (hardening H1)
-- =============================================================================
-- PURPOSE
--   Removes table privileges that role authenticated never needs:
--     * MAINTAIN on leagues, league_members, teams, venues, players, matches,
--       challenges and match_result_submissions;
--     * REFERENCES and TRIGGER on match_result_submissions.
--   MAINTAIN allows VACUUM, ANALYZE, CLUSTER, REINDEX, REFRESH MATERIALIZED VIEW
--   and LOCK TABLE. No RackStats code path uses MAINTAIN, REFERENCES or TRIGGER
--   as authenticated: every function that acts for a user is SECURITY DEFINER.
--
-- NOT CHANGED
--   * SELECT/INSERT/UPDATE/DELETE of authenticated, every privilege of anon,
--     service_role and PUBLIC, and everything on subscriptions (decision H2 is
--     separate and pending).
--   * Policies, functions, data.
--
-- ENVIRONMENTS: any database whose 8 tables still hold exactly these grants
-- (Live baseline, and Staging with or without 0002–0005). The guard checks
-- the actual privileges, not which migrations ran before.
-- ROLLBACK: supabase/rollback/0007_down.sql. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_missing text;
begin
  select string_agg(t, ', ' order by t) into v_missing
    from unnest(array['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges',
                      'match_result_submissions']) t
   where to_regclass('public.' || t) is null;
  if v_missing is not null then
    raise exception 'ABORTED: tables missing: %. Nothing was changed.', v_missing;
  end if;

  -- Every privilege to be revoked must currently be granted directly to
  -- authenticated by the table owner (a REVOKE by the owner removes exactly that).
  select string_agg(x.t || ' ' || x.p, ', ' order by x.t, x.p) into v_missing
    from (select t, 'MAINTAIN' as p
            from unnest(array['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges',
                              'match_result_submissions']) t
          union all
          select 'match_result_submissions', p from unnest(array['REFERENCES', 'TRIGGER']) p) x
   where not exists (select 1 from pg_catalog.pg_class c, aclexplode(c.relacl) a
                      where c.oid = ('public.' || x.t)::regclass
                        and a.grantee = 'authenticated'::regrole and a.grantor = c.relowner
                        and a.privilege_type = x.p);
  if v_missing is not null then
    raise exception 'ABORTED: authenticated does not hold the expected privileges (%). Already applied, or the database differs from the audited state. Nothing was changed.', v_missing;
  end if;
end
$guard$;

-- Every table ACL entry of the 9 public tables before the change.
create temporary table _m0007_before on commit drop as
select c.relname::text as t, a.grantor, a.grantee, a.privilege_type, a.is_grantable
  from pg_catalog.pg_class c, aclexplode(c.relacl) a
 where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm');

revoke maintain on table
  public.leagues, public.league_members, public.teams, public.venues,
  public.players, public.matches, public.challenges, public.match_result_submissions
from authenticated;
revoke references, trigger on table public.match_result_submissions from authenticated;

-- Self-check.
do $check$
begin
  -- Effective privileges (includes PUBLIC and inherited grants).
  if exists (select 1
               from unnest(array['leagues', 'league_members', 'teams', 'venues', 'players', 'matches', 'challenges',
                                 'match_result_submissions']) t
              where has_table_privilege('authenticated', 'public.' || t, 'MAINTAIN'))
     or has_table_privilege('authenticated', 'public.match_result_submissions', 'REFERENCES')
     or has_table_privilege('authenticated', 'public.match_result_submissions', 'TRIGGER') then
    raise exception 'ABORTED: self-check failed (authenticated still holds an elevated privilege). Nothing was changed.';
  end if;
  -- Exactly the 10 entries were removed; every other ACL entry is identical.
  if (select count(*) from _m0007_before) - 10 <>
     (select count(*) from pg_catalog.pg_class c, aclexplode(c.relacl) a
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm'))
     or exists ((select c.relname::text, a.grantor, a.grantee, a.privilege_type, a.is_grantable
                   from pg_catalog.pg_class c, aclexplode(c.relacl) a
                  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm'))
                except all
                (select * from _m0007_before)) then
    raise exception 'ABORTED: self-check failed (unexpected privilege change). Nothing was changed.';
  end if;
end
$check$;

commit;
