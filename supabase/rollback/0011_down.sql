-- =============================================================================
-- RackStats — rollback/0011_down.sql   (reverses 0011_players_archive_visibility.sql)
-- =============================================================================
-- Removes the single column grant created by 0011
--   SELECT (archived_at) ON public.players FROM authenticated
-- and returns public.players to exactly the 0010 state (36 column privileges:
-- 18 SELECT, 4 INSERT, 14 UPDATE, all authenticated; no table-level SELECT,
-- INSERT or UPDATE for authenticated).
--
-- Roll back the FRONTEND first if it requests archived_at: after this rollback
-- a players query that names archived_at fails with "permission denied".
-- To roll back 0010 as well, run this file first, then rollback/0010_down.sql
-- (0010_down refuses to run while 0011 is applied).
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_pairs text[];
begin
  if to_regclass('public.players') is null then
    raise exception 'ABORTED: public.players not found. Nothing was changed.';
  end if;
  if has_table_privilege('authenticated', 'public.players', 'SELECT')
     or has_table_privilege('authenticated', 'public.players', 'INSERT')
     or has_table_privilege('authenticated', 'public.players', 'UPDATE') then
    raise exception 'ABORTED: authenticated has table-level SELECT, INSERT or UPDATE on public.players (0010/0011 are not applied). Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
              where a.attrelid = 'public.players'::regclass and a.attnum > 0
                and (x.grantee <> 'authenticated'::regrole or x.is_grantable)) then
    raise exception 'ABORTED: public.players has column privileges for a role other than authenticated, or grantable ones. Nothing was changed.';
  end if;
  select array_agg(x.privilege_type || ':' || a.attname::text order by x.privilege_type || ':' || a.attname::text) into v_pairs
    from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
   where a.attrelid = 'public.players'::regclass and a.attnum > 0;
  if v_pairs is distinct from (select array_agg(p order by p) from unnest(array[
       'SELECT:id', 'SELECT:league_id', 'SELECT:name', 'SELECT:team_id', 'SELECT:rank', 'SELECT:played',
       'SELECT:wins', 'SELECT:losses', 'SELECT:frames_won', 'SELECT:frames_lost', 'SELECT:golden_breaks',
       'SELECT:run_out_bnf', 'SELECT:dry_breaks', 'SELECT:successful_breaks', 'SELECT:pots_made',
       'SELECT:shots_taken', 'SELECT:avatar', 'SELECT:form', 'SELECT:archived_at',
       'INSERT:league_id', 'INSERT:team_id', 'INSERT:name', 'INSERT:rank',
       'UPDATE:name', 'UPDATE:team_id', 'UPDATE:rank', 'UPDATE:played', 'UPDATE:wins', 'UPDATE:losses',
       'UPDATE:frames_won', 'UPDATE:frames_lost', 'UPDATE:golden_breaks', 'UPDATE:run_out_bnf',
       'UPDATE:dry_breaks', 'UPDATE:successful_breaks', 'UPDATE:pots_made', 'UPDATE:shots_taken']) p) then
    raise exception 'ABORTED: public.players column privileges are not exactly those created by 0010 + 0011 (is 0011 not applied?). Nothing was changed.';
  end if;
end
$guard$;

create temporary table _d0011_table_before on commit drop as
select x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_class c, aclexplode(c.relacl) x
 where c.oid = 'public.players'::regclass;

create temporary table _d0011_columns_before on commit drop as
select a.attname::text as attname, x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
 where a.attrelid = 'public.players'::regclass and a.attnum > 0;

revoke select (archived_at) on table public.players from authenticated;

do $check$
declare
  v_set text[];
begin
  select array_agg(a.attname::text order by a.attname::text) into v_set
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.players'::regclass and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT');
  if v_set is distinct from array['avatar', 'dry_breaks', 'form', 'frames_lost', 'frames_won', 'golden_breaks', 'id',
                                  'league_id', 'losses', 'name', 'played', 'pots_made', 'rank', 'run_out_bnf',
                                  'shots_taken', 'successful_breaks', 'team_id', 'wins'] then
    raise exception 'ABORTED: self-check failed (authenticated SELECT columns are %). Nothing was changed.', v_set;
  end if;
  select array_agg(a.attname::text order by a.attname::text) into v_set
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.players'::regclass and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT');
  if v_set is distinct from array['league_id', 'name', 'rank', 'team_id'] then
    raise exception 'ABORTED: self-check failed (authenticated INSERT columns are %). Nothing was changed.', v_set;
  end if;
  select array_agg(a.attname::text order by a.attname::text) into v_set
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.players'::regclass and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE');
  if v_set is distinct from array['dry_breaks', 'frames_lost', 'frames_won', 'golden_breaks', 'losses', 'name', 'played',
                                  'pots_made', 'rank', 'run_out_bnf', 'shots_taken', 'successful_breaks', 'team_id', 'wins'] then
    raise exception 'ABORTED: self-check failed (authenticated UPDATE columns are %). Nothing was changed.', v_set;
  end if;
  if has_table_privilege('authenticated', 'public.players', 'SELECT')
     or has_table_privilege('authenticated', 'public.players', 'INSERT')
     or has_table_privilege('authenticated', 'public.players', 'UPDATE') then
    raise exception 'ABORTED: self-check failed (table-level SELECT/INSERT/UPDATE held). Nothing was changed.';
  end if;
  -- Table ACL identical.
  if exists ((select * from _d0011_table_before)
             except all
             (select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass))
     or exists ((select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass)
                except all
                (select * from _d0011_table_before)) then
    raise exception 'ABORTED: self-check failed (unexpected table-level privilege change). Nothing was changed.';
  end if;
  -- Column ACLs: the previous entries minus exactly authenticated SELECT (archived_at).
  if exists ((select a.attname::text, x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
               where a.attrelid = 'public.players'::regclass and a.attnum > 0)
             except all
             (select * from _d0011_columns_before where not (attname = 'archived_at' and privilege_type = 'SELECT')))
     or exists ((select * from _d0011_columns_before where not (attname = 'archived_at' and privilege_type = 'SELECT'))
                except all
                (select a.attname::text, x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
                  where a.attrelid = 'public.players'::regclass and a.attnum > 0)) then
    raise exception 'ABORTED: self-check failed (unexpected column-level privilege change). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
       where a.attrelid = 'public.players'::regclass and a.attnum > 0) <> 36 then
    raise exception 'ABORTED: self-check failed (expected 36 column privileges, as after 0010). Nothing was changed.';
  end if;
end
$check$;

commit;
