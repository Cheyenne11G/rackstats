-- =============================================================================
-- RackStats — 0011_players_archive_visibility.sql   (players privacy P1, step 2)
-- =============================================================================
-- PURPOSE
--   Lets signed-in users (role authenticated) read players.archived_at, so the
--   app can tell which players are archived (badge, filters, and keeping
--   archived players out of new fixtures and result submissions). Exactly one
--   column grant is added:
--     SELECT (archived_at) ON public.players TO authenticated
--   After this migration authenticated can SELECT 19 columns (the 18 from 0010
--   plus archived_at); INSERT (4) and UPDATE (14) are unchanged.
--
-- STAYS PRIVATE: archived_by (an account id), archive_reason (free text that
--   may be sensitive; organisers read it from result_audit_log, which only
--   owners, organisers and the archived player can see), email, user_id,
--   created_at and legacy_id. Whole-row reads (select *, returning *,
--   to_jsonb(row)) therefore stay refused. Archiving is still only possible
--   through organiser_archive_player / organiser_restore_player (no write
--   privilege is added; the players guard trigger is unchanged).
--   RLS still decides WHICH rows are visible (league members only).
--
-- PREREQUISITES (checked; the migration aborts and changes nothing otherwise):
--   * 0002 is applied (players.archived_at / archived_by / archive_reason
--     exist). Live does not have them, so this migration cannot run on Live.
--   * 0010 is applied and its privileges are exactly as 0010 left them:
--     no table-level SELECT/INSERT/UPDATE for authenticated, and exactly 36
--     column privileges (18 SELECT, 4 INSERT, 14 UPDATE), all held by
--     authenticated, none grantable.
--   Running 0011 before 0010 would make 0010 abort (0010 refuses to run when
--   any column privilege exists), so the order is enforced here.
--
-- ROLLBACK: supabase/rollback/0011_down.sql. RUN IT WHOLE. Single transaction.
--   While 0011 is applied, rollback/0010_down.sql refuses to run (it requires
--   exactly 0010's 36 column privileges). Roll back in order: 0011_down, then
--   0010_down.
-- =============================================================================

begin;

do $guard$
declare
  v_missing text;
  v_pairs text[];
begin
  if to_regclass('public.players') is null then
    raise exception 'ABORTED: public.players not found. Nothing was changed.';
  end if;
  select string_agg(c, ', ' order by c) into v_missing
    from unnest(array['archived_at', 'archived_by', 'archive_reason']) c
   where not exists (select 1 from pg_catalog.pg_attribute a
                      where a.attrelid = 'public.players'::regclass and a.attname = c and a.attnum > 0 and not a.attisdropped);
  if v_missing is not null then
    raise exception 'ABORTED: public.players lacks %. Migration 0002 is required (Live does not have these columns). Nothing was changed.', v_missing;
  end if;
  if has_table_privilege('authenticated', 'public.players', 'SELECT')
     or has_table_privilege('authenticated', 'public.players', 'INSERT')
     or has_table_privilege('authenticated', 'public.players', 'UPDATE') then
    raise exception 'ABORTED: authenticated has table-level SELECT, INSERT or UPDATE on public.players. Migration 0010 must be applied first. Nothing was changed.';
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
       'SELECT:shots_taken', 'SELECT:avatar', 'SELECT:form',
       'INSERT:league_id', 'INSERT:team_id', 'INSERT:name', 'INSERT:rank',
       'UPDATE:name', 'UPDATE:team_id', 'UPDATE:rank', 'UPDATE:played', 'UPDATE:wins', 'UPDATE:losses',
       'UPDATE:frames_won', 'UPDATE:frames_lost', 'UPDATE:golden_breaks', 'UPDATE:run_out_bnf',
       'UPDATE:dry_breaks', 'UPDATE:successful_breaks', 'UPDATE:pots_made', 'UPDATE:shots_taken']) p) then
    raise exception 'ABORTED: public.players column privileges are not exactly those created by 0010 (is 0010 missing, or is 0011 already applied?). Nothing was changed.';
  end if;
end
$guard$;

create temporary table _m0011_table_before on commit drop as
select x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_class c, aclexplode(c.relacl) x
 where c.oid = 'public.players'::regclass;

create temporary table _m0011_columns_before on commit drop as
select a.attname::text as attname, x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
 where a.attrelid = 'public.players'::regclass and a.attnum > 0;

grant select (archived_at) on table public.players to authenticated;

do $check$
declare
  v_set text[];
  c text;
begin
  -- Exact effective column sets (includes PUBLIC and inherited grants).
  select array_agg(a.attname::text order by a.attname::text) into v_set
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.players'::regclass and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT');
  if v_set is distinct from array['archived_at', 'avatar', 'dry_breaks', 'form', 'frames_lost', 'frames_won',
                                  'golden_breaks', 'id', 'league_id', 'losses', 'name', 'played', 'pots_made', 'rank',
                                  'run_out_bnf', 'shots_taken', 'successful_breaks', 'team_id', 'wins'] then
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
  -- Private columns stay unreadable (explicit, in addition to the exact set above).
  foreach c in array array['archived_by', 'archive_reason', 'email', 'user_id', 'created_at', 'legacy_id'] loop
    if exists (select 1 from pg_catalog.pg_attribute a
                where a.attrelid = 'public.players'::regclass and a.attname = c and not a.attisdropped)
       and (has_column_privilege('authenticated', 'public.players'::regclass, c, 'SELECT')
            or has_column_privilege('anon', 'public.players'::regclass, c, 'SELECT')) then
      raise exception 'ABORTED: self-check failed (% is readable). Nothing was changed.', c;
    end if;
  end loop;
  if has_table_privilege('authenticated', 'public.players', 'SELECT')
     or has_table_privilege('authenticated', 'public.players', 'INSERT')
     or has_table_privilege('authenticated', 'public.players', 'UPDATE') then
    raise exception 'ABORTED: self-check failed (table-level SELECT/INSERT/UPDATE held). Nothing was changed.';
  end if;
  -- Table ACL identical.
  if exists ((select * from _m0011_table_before)
             except all
             (select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass))
     or exists ((select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass)
                except all
                (select * from _m0011_table_before)) then
    raise exception 'ABORTED: self-check failed (unexpected table-level privilege change). Nothing was changed.';
  end if;
  -- Column ACLs: the previous 36 entries plus exactly authenticated SELECT (archived_at).
  if exists ((select a.attname::text, x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
               where a.attrelid = 'public.players'::regclass and a.attnum > 0)
             except all
             (select * from _m0011_columns_before
              union all
              select 'archived_at', c.relowner, 'authenticated'::regrole::oid, 'SELECT', false
                from pg_catalog.pg_class c where c.oid = 'public.players'::regclass))
     or exists ((select * from _m0011_columns_before
                 union all
                 select 'archived_at', c.relowner, 'authenticated'::regrole::oid, 'SELECT', false
                   from pg_catalog.pg_class c where c.oid = 'public.players'::regclass)
                except all
                (select a.attname::text, x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
                  where a.attrelid = 'public.players'::regclass and a.attnum > 0)) then
    raise exception 'ABORTED: self-check failed (unexpected column-level privilege change). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
       where a.attrelid = 'public.players'::regclass and a.attnum > 0) <> 37 then
    raise exception 'ABORTED: self-check failed (expected 37 column privileges). Nothing was changed.';
  end if;
end
$check$;

commit;
