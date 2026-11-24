-- =============================================================================
-- RackStats — rollback/0004_down.sql   (reverses 0004_results_enable.sql)
-- =============================================================================
-- Revokes the execute grants, drops the read policies (restoring the baseline
-- "Members can view league result submissions" policy exactly), drops every
-- trigger created by 0004 and deletes the opening-stats rows. Player totals
-- keep their current values (which equal the opening values while no result
-- exists). Audit rows are never deleted.
--
-- DATA GUARD (stricter than plan v4, so the 0004→0003→0002 chain can never
-- stop half-way): aborts, changing nothing, if ANY result version exists, any
-- player is archived, or any team fixture has race_to / games_count set —
-- the same conditions under which 0002_down would refuse. Once real results
-- exist, use a reviewed forward fix instead of a rollback.
--
-- ORDER: 0004_down → 0003_down → 0002_down. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_n integer;
begin
  if not exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.players'::regclass and tgname = 'players_guard_write') then
    raise exception 'ABORTED: migration 0004 is not applied. Nothing was changed.';
  end if;
  select count(*) into v_n from public.match_result_submissions;
  if v_n > 0 then
    raise exception 'ABORTED: % result version(s) exist; rolling back would lose them. Nothing was changed.', v_n;
  end if;
  select count(*) into v_n from public.players where archived_at is not null;
  if v_n > 0 then
    raise exception 'ABORTED: % archived player(s) exist. Nothing was changed.', v_n;
  end if;
  select count(*) into v_n from public.matches where race_to is not null or games_count is not null;
  if v_n > 0 then
    raise exception 'ABORTED: % team fixture(s) have race_to or games_count set. Nothing was changed.', v_n;
  end if;
end
$guard$;

-- 1. Execute grants -------------------------------------------------------------
revoke execute on function
  public.submit_match_result(uuid, uuid, integer, integer, jsonb, jsonb),
  public.submit_my_result_stats(uuid, integer, jsonb),
  public.respond_to_match_result(uuid, text, text),
  public.withdraw_match_result(uuid, text),
  public.organiser_review_match_result(uuid, text, boolean, text),
  public.organiser_correct_match_result(uuid, integer, integer, jsonb, jsonb, text),
  public.organiser_reverse_match_result(uuid, text),
  public.organiser_set_opening_stats(uuid, jsonb, text),
  public.organiser_archive_player(uuid, text),
  public.organiser_restore_player(uuid, text)
from authenticated;
revoke execute on function
  rackstats_private.is_trusted_writer(),
  rackstats_private.fixture_has_history(text, uuid),
  rackstats_private.fixture_has_active_version(text, uuid),
  rackstats_private.player_has_history(uuid),
  rackstats_private.can_view_fixture_results(text, uuid)
from anon, authenticated, service_role;

-- 2. Policies (restore the baseline submissions policy exactly) -----------------
drop policy "Read result audit" on public.result_audit_log;
drop policy "Visible with player" on public.player_opening_stats;
drop policy "Visible with parent result version" on public.match_result_responses;
drop policy "Visible with parent result version" on public.match_result_player_stats;
drop policy "Visible with parent result version" on public.match_result_games;
drop policy "Admins and participants see all result versions" on public.match_result_submissions;
drop policy "Members see approved results" on public.match_result_submissions;
create policy "Members can view league result submissions" on public.match_result_submissions
  as permissive for select to authenticated
  using (public.is_league_member(league_id));
revoke usage on schema rackstats_private from anon, authenticated, service_role;

-- 3. Triggers --------------------------------------------------------------------
drop trigger player_opening_stats_no_truncate        on public.player_opening_stats;
drop trigger match_result_responses_no_truncate      on public.match_result_responses;
drop trigger match_result_player_stats_no_truncate   on public.match_result_player_stats;
drop trigger match_result_games_no_truncate          on public.match_result_games;
drop trigger match_result_submissions_no_truncate    on public.match_result_submissions;
drop trigger leagues_no_truncate                     on public.leagues;
drop trigger teams_no_truncate                       on public.teams;
drop trigger matches_no_truncate                     on public.matches;
drop trigger challenges_no_truncate                  on public.challenges;
drop trigger players_no_truncate                     on public.players;
drop trigger leagues_before_delete                   on public.leagues;
drop trigger match_result_submissions_before_delete  on public.match_result_submissions;
drop trigger teams_before_delete                     on public.teams;
drop trigger matches_before_delete                   on public.matches;
drop trigger challenges_before_delete                on public.challenges;
drop trigger players_before_delete                   on public.players;
drop trigger players_create_opening_stats            on public.players;
drop trigger matches_guard_write                     on public.matches;
drop trigger challenges_guard_write                  on public.challenges;
drop trigger players_guard_write                     on public.players;

-- 4. Opening-stats rows (the table itself is dropped by 0002_down) ----------------
delete from public.player_opening_stats;

commit;
