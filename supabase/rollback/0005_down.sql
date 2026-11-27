-- =============================================================================
-- RackStats — rollback/0005_down.sql   (reverses 0005_results_audit_privacy.sql)
-- =============================================================================
-- Restores public._trg_players_before_delete and public._trg_league_before_delete
-- to their exact 0003 definitions (bodies copied verbatim from
-- 0003_results_functions.sql). CREATE OR REPLACE keeps the OIDs, owner and
-- EXECUTE privileges, so the 0004 triggers and the 0003 revokes are unchanged.
--
-- WARNING: after this rollback, player_deleted and league_deleted audit rows
-- will again contain players' email addresses, and they can never be removed.
-- Audit rows written while 0005 was applied are kept as they are.
--
-- No data guard is needed: no table data is changed.
-- ORDER: 0005_down → 0004_down → 0003_down → 0002_down.
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regprocedure('public._trg_players_before_delete()') is null
     or to_regprocedure('public._trg_league_before_delete()') is null then
    raise exception 'ABORTED: migration 0005 is not applied (0003 functions are missing). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_proc
       where oid in (to_regprocedure('public._trg_players_before_delete()'), to_regprocedure('public._trg_league_before_delete()'))
         and prosrc like '%- ''email''%') <> 2 then
    raise exception 'ABORTED: migration 0005 is not applied. Nothing was changed.';
  end if;
end
$guard$;

create temporary table _d0005_before on commit drop as
select p.oid, p.prosecdef, p.proconfig, p.proowner, p.proacl::text as acl
  from pg_catalog.pg_proc p
 where p.oid in ('public._trg_players_before_delete()'::regprocedure, 'public._trg_league_before_delete()'::regprocedure);

-- Exact 0003 definition.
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
      jsonb_build_object('player', to_jsonb(old),
        'opening', (select to_jsonb(o) from public.player_opening_stats o where o.player_id = old.id)));
  end if;
  return old;
end;
$function$;

-- Exact 0003 definition.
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
      'players', coalesce((select jsonb_agg(jsonb_build_object('player', to_jsonb(p),
                     'opening', (select to_jsonb(o) from public.player_opening_stats o where o.player_id = p.id)) order by p.id)
                   from public.players p where p.league_id = old.id), '[]'::jsonb)));
  delete from public.match_result_submissions where league_id = old.id;
  return old;
end;
$function$;

-- Self-check: same OIDs, definer, search_path, owner and ACL; email no longer stripped.
do $check$
declare
  v_n integer;
begin
  select count(*) into v_n
    from _d0005_before b join pg_catalog.pg_proc p on p.oid = b.oid
   where p.prosecdef and b.prosecdef
     and p.proconfig = array['search_path=""']
     and p.proconfig is not distinct from b.proconfig
     and p.proowner = b.proowner
     and p.proacl::text is not distinct from b.acl
     and p.prosrc not like '%- ''email''%';
  if v_n <> 2 then
    raise exception 'ABORTED: self-check failed (function properties changed). Nothing was changed.';
  end if;
end
$check$;

commit;
