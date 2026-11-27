-- =============================================================================
-- RackStats — 0005_results_audit_privacy.sql
-- =============================================================================
-- PURPOSE
--   Stops the append-only audit log from storing players' email addresses.
--   Migration 0003 snapshotted whole player rows (to_jsonb) in:
--     * public._trg_players_before_delete  -> action 'player_deleted'
--     * public._trg_league_before_delete   -> action 'league_deleted'
--   and players.email is filled from the account email by join_league_by_code.
--   Because result_audit_log is immutable for every role, an email written
--   there could never be removed. This migration re-creates both functions so
--   the player snapshots omit the "email" key. Nothing else changes.
--
-- WHAT IS PRESERVED (checked by the self-check at the end; aborts otherwise)
--   * Same function signatures and OIDs (CREATE OR REPLACE), so the triggers
--     created by 0004 keep pointing at them unchanged.
--   * SECURITY DEFINER, search_path = '', owner, and the EXECUTE privileges
--     (CREATE OR REPLACE keeps the owner and ACL; 0003 revoked EXECUTE from
--     public, anon, authenticated and service_role).
--   * Same audit actions, participants, league / counts / opening snapshots,
--     history check, league-deletion order and error messages.
--
-- NOT CHANGED
--   * Audit rows written before this migration are NOT redacted (the log is
--     append-only). Run on Live before any player or league is deleted there.
--   * No table, grant, policy, trigger or other function is touched.
--
-- ORDER: after 0004. ROLLBACK: supabase/rollback/0005_down.sql (run it before
-- 0004_down). RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regprocedure('public._trg_players_before_delete()') is null
     or to_regprocedure('public._trg_league_before_delete()') is null then
    raise exception 'ABORTED: migration 0003 has not been applied. Nothing was changed.';
  end if;
  if not exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.players'::regclass and tgname = 'players_guard_write') then
    raise exception 'ABORTED: migration 0004 has not been applied. Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_proc
              where oid in ('public._trg_players_before_delete()'::regprocedure, 'public._trg_league_before_delete()'::regprocedure)
                and prosrc like '%- ''email''%') then
    raise exception 'ABORTED: migration 0005 has already been applied. Nothing was changed.';
  end if;
end
$guard$;

-- Properties before the change, compared by the self-check below.
create temporary table _m0005_before on commit drop as
select p.oid, p.prosecdef, p.proconfig, p.proowner, p.proacl::text as acl
  from pg_catalog.pg_proc p
 where p.oid in ('public._trg_players_before_delete()'::regprocedure, 'public._trg_league_before_delete()'::regprocedure);

-- Identical to 0003 except: to_jsonb(old) - 'email'.
create or replace function public._trg_players_before_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if rackstats_private.player_has_history(old.id) then
    raise exception 'This player has result history and cannot be deleted. Archive the player instead.';
  end if;
  -- During a league deletion the league row is already gone and the
  -- league_deleted snapshot covers every player.
  if exists (select 1 from public.leagues l where l.id = old.league_id) then
    perform public._result_log(old.league_id, null, null, null, 'player_deleted', null,
      array_remove(array[old.user_id], null),
      jsonb_build_object('player', to_jsonb(old) - 'email',
        'opening', (select to_jsonb(o) from public.player_opening_stats o where o.player_id = old.id)));
  end if;
  return old;
end;
$function$;

-- Identical to 0003 except: to_jsonb(p) - 'email'.
create or replace function public._trg_league_before_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  perform public._result_log(old.id, null, null, null, 'league_deleted', null, '{}',
    jsonb_build_object(
      'league', to_jsonb(old),
      'counts', jsonb_build_object(
        'challenges', (select count(*) from public.challenges where league_id = old.id),
        'matches', (select count(*) from public.matches where league_id = old.id),
        'result_versions', (select count(*) from public.match_result_submissions where league_id = old.id),
        'players', (select count(*) from public.players where league_id = old.id)),
      'players', coalesce((select jsonb_agg(jsonb_build_object('player', to_jsonb(p) - 'email',
                     'opening', (select to_jsonb(o) from public.player_opening_stats o where o.player_id = p.id)) order by p.id)
                   from public.players p where p.league_id = old.id), '[]'::jsonb)));
  delete from public.match_result_submissions where league_id = old.id;
  return old;
end;
$function$;

-- Self-check: same OIDs, definer, search_path, owner and ACL; no API role can
-- execute; both bodies now strip email.
do $check$
declare
  v_n integer;
begin
  select count(*) into v_n
    from _m0005_before b join pg_catalog.pg_proc p on p.oid = b.oid
   where p.prosecdef and b.prosecdef
     and p.proconfig = array['search_path=""']
     and p.proconfig is not distinct from b.proconfig
     and p.proowner = b.proowner
     and p.proacl::text is not distinct from b.acl
     and p.prosrc like '%- ''email''%';
  if v_n <> 2 then
    raise exception 'ABORTED: self-check failed (function properties changed). Nothing was changed.';
  end if;
  if exists (select 1 from _m0005_before b, unnest(array['anon', 'authenticated', 'service_role']) r(role)
              where has_function_privilege(r.role, b.oid, 'EXECUTE')) then
    raise exception 'ABORTED: self-check failed (an API role can execute a trigger function). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_trigger
       where not tgisinternal
         and tgfoid in ('public._trg_players_before_delete()'::regprocedure, 'public._trg_league_before_delete()'::regprocedure)) <> 2 then
    raise exception 'ABORTED: self-check failed (expected 2 triggers using these functions). Nothing was changed.';
  end if;
end
$check$;

commit;
