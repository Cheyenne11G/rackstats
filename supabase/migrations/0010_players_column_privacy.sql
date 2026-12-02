-- =============================================================================
-- RackStats — 0010_players_column_privacy.sql   (players privacy P1)
-- =============================================================================
-- PURPOSE
--   Signed-in users (role authenticated) can no longer read players.email,
--   players.user_id or any other column the app does not use, and can no
--   longer write email. Table-level SELECT, INSERT and UPDATE are replaced by
--   column-level grants on exactly the columns the frontend uses
--   (PLAYER_COLUMNS in src/RackStats.jsx):
--     SELECT (18): id, league_id, name, team_id, rank, played, wins, losses,
--                  frames_won, frames_lost, golden_breaks, run_out_bnf,
--                  dry_breaks, successful_breaks, pots_made, shots_taken,
--                  avatar, form
--     INSERT (4):  league_id, team_id, name, rank
--     UPDATE (14): name, team_id, rank and the 11 stat columns (the edit form
--                  re-sends them unchanged; the players guard trigger, where
--                  present, still refuses changes)
--   Columns not listed (email, user_id, created_at, legacy_id and, on Staging,
--   archived_at, archived_by, archive_reason) get no authenticated access.
--   A table-level REVOKE also removes that role's column grants of the same
--   privilege, so the revoke runs first and the guard refuses to run if any
--   column grant already exists.
--
-- PREREQUISITE (cannot be checked in SQL): the frontend that requests explicit
-- columns must already be deployed. The frontend at commit 5746dea uses
-- select('*') and bare .select() on players and writes email; it FAILS with
-- "permission denied" once this migration is applied.
--
-- STILL WORKS: join_league_by_code (SECURITY DEFINER, runs as the table owner)
-- still stores the account email. DELETE (and MAINTAIN, if 0007 has not run)
-- of authenticated, all service_role/anon/PUBLIC privileges, RLS policies,
-- triggers and data are unchanged. RLS still decides WHICH rows are visible.
--
-- ENVIRONMENTS: Live (22 players columns) and Staging (25 columns, after
-- 0002). The guard checks the actual privileges and required columns; it does
-- not depend on 0002–0005 or on the number of columns.
-- REPLACES the never-applied draft 0006_players_email_privacy.sql.
-- ROLLBACK: supabase/rollback/0010_down.sql. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_missing text;
  v_owner oid;
begin
  if to_regclass('public.players') is null then
    raise exception 'ABORTED: public.players not found. Nothing was changed.';
  end if;
  select string_agg(c, ', ' order by c) into v_missing
    from unnest(array['id', 'league_id', 'name', 'team_id', 'rank', 'played', 'wins', 'losses', 'frames_won',
                      'frames_lost', 'golden_breaks', 'run_out_bnf', 'dry_breaks', 'successful_breaks',
                      'pots_made', 'shots_taken', 'avatar', 'form']) c
   where not exists (select 1 from pg_catalog.pg_attribute a
                      where a.attrelid = 'public.players'::regclass and a.attname = c and a.attnum > 0 and not a.attisdropped);
  if v_missing is not null then
    raise exception 'ABORTED: public.players lacks required columns: %. Nothing was changed.', v_missing;
  end if;
  -- Any existing column grant would be silently affected by the table-level revoke.
  if exists (select 1 from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
              where a.attrelid = 'public.players'::regclass and a.attnum > 0) then
    raise exception 'ABORTED: public.players already has column-level privileges (is 0010 or the 0006 draft applied?). Nothing was changed.';
  end if;
  select c.relowner into v_owner from pg_catalog.pg_class c where c.oid = 'public.players'::regclass;
  if (select count(*) from pg_catalog.pg_class c, aclexplode(c.relacl) x
       where c.oid = 'public.players'::regclass and x.grantee = 'authenticated'::regrole
         and x.privilege_type in ('SELECT', 'INSERT', 'UPDATE') and x.grantor = v_owner and not x.is_grantable) <> 3 then
    raise exception 'ABORTED: authenticated does not hold table-level SELECT, INSERT and UPDATE on public.players (granted by the owner). Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_class c, aclexplode(c.relacl) x
              where c.oid = 'public.players'::regclass and x.grantee = 'authenticated'::regrole and x.grantor <> v_owner) then
    raise exception 'ABORTED: authenticated holds privileges on public.players granted by another role. Nothing was changed.';
  end if;
end
$guard$;

create temporary table _m0010_before on commit drop as
select x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_class c, aclexplode(c.relacl) x
 where c.oid = 'public.players'::regclass;

revoke select, insert, update on table public.players from authenticated;

grant select (id, league_id, name, team_id, rank, played, wins, losses, frames_won, frames_lost,
              golden_breaks, run_out_bnf, dry_breaks, successful_breaks, pots_made, shots_taken, avatar, form)
   on table public.players to authenticated;
grant insert (league_id, team_id, name, rank)
   on table public.players to authenticated;
grant update (name, team_id, rank, played, wins, losses, frames_won, frames_lost, golden_breaks, run_out_bnf,
              dry_breaks, successful_breaks, pots_made, shots_taken)
   on table public.players to authenticated;

do $check$
declare
  v_set text[];
begin
  -- Exact effective column sets (includes PUBLIC and inherited grants).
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
    raise exception 'ABORTED: self-check failed (table-level SELECT/INSERT/UPDATE still held). Nothing was changed.';
  end if;
  -- Table ACL: only authenticated SELECT/INSERT/UPDATE removed; everything else identical.
  if exists ((select * from _m0010_before
               where not (grantee = 'authenticated'::regrole and privilege_type in ('SELECT', 'INSERT', 'UPDATE')))
             except all
             (select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass))
     or exists ((select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass)
                except all
                (select * from _m0010_before
                  where not (grantee = 'authenticated'::regrole and privilege_type in ('SELECT', 'INSERT', 'UPDATE')))) then
    raise exception 'ABORTED: self-check failed (unexpected table-level privilege change). Nothing was changed.';
  end if;
  -- Column ACLs: exactly the 36 new authenticated entries (18 + 4 + 14).
  if (select count(*) from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
       where a.attrelid = 'public.players'::regclass and a.attnum > 0) <> 36
     or exists (select 1 from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
                 where a.attrelid = 'public.players'::regclass and a.attnum > 0
                   and (x.grantee <> 'authenticated'::regrole or x.is_grantable)) then
    raise exception 'ABORTED: self-check failed (unexpected column-level privileges). Nothing was changed.';
  end if;
  -- join_league_by_code runs as its owner, who must still be able to write email.
  if to_regprocedure('public.join_league_by_code(text)') is not null
     and exists (select 1 from pg_catalog.pg_attribute a
                  where a.attrelid = 'public.players'::regclass and a.attname = 'email' and not a.attisdropped)
     and not exists (select 1 from pg_catalog.pg_proc p
                      where p.oid = 'public.join_league_by_code(text)'::regprocedure and p.prosecdef
                        and has_column_privilege(p.proowner, 'public.players'::regclass, 'email', 'INSERT')) then
    raise exception 'ABORTED: self-check failed (join_league_by_code could not write players.email). Nothing was changed.';
  end if;
end
$check$;

commit;
