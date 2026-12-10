-- =============================================================================
-- RackStats — rollback/0017_down.sql   (reverses 0017)
-- =============================================================================
-- Removes competitions (tables, triggers on challenges/matches, functions).
-- REFUSES (changing nothing) once any competition has been published: its
-- fixtures are ordinary fixtures that may hold results, and removing the
-- competition would lose their rounds and brackets. Drafts are discarded.
-- Roll back the FRONTEND first (the generator calls these functions).
-- RUN IT WHOLE. Single transaction. Safe to re-run.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.competitions') is not null then
    if exists (select 1 from public.competitions where status <> 'draft') then
      raise exception 'ABORTED: published competitions exist. Fix forward instead. Nothing was changed.';
    end if;
  end if;
end
$guard$;

drop trigger if exists challenges_competition_guard on public.challenges;
drop trigger if exists matches_competition_guard on public.matches;
drop trigger if exists challenges_competition_result on public.challenges;
drop trigger if exists matches_competition_result on public.matches;

drop function if exists public.competition_save_draft(uuid, uuid, integer, text, text, text, jsonb, jsonb, jsonb);
drop function if exists public.competition_delete_draft(uuid);
drop function if exists public.competition_publish(uuid, integer);
drop function if exists public.competition_set_group_qualifiers(uuid, jsonb, text);
drop function if exists public.competition_resolve_tie(uuid, uuid, text);
drop function if exists public.competition_recreate_fixture(uuid);
drop function if exists public.competition_history(uuid);
drop function if exists public._trg_competition_fixture_guard();
drop function if exists public._trg_competition_fixture_result();

drop table if exists public.competition_matches;
drop table if exists public.competition_entries;
drop table if exists public.competition_events;
drop table if exists public.competitions;
drop function if exists public._competition_events_immutable();

drop function if exists rackstats_private.competition_unwind(uuid);
drop function if exists rackstats_private.competition_propagate(uuid);
drop function if exists rackstats_private.competition_refresh_status(uuid);
drop function if exists rackstats_private.competition_create_fixture(uuid);
drop function if exists rackstats_private.competition_log(uuid, uuid, text, jsonb);
drop function if exists rackstats_private.is_finished(text);
drop function if exists rackstats_private.require_organiser(uuid);
drop function if exists rackstats_private.league_role(uuid);

commit;
