-- =============================================================================
-- RackStats — rollback/0002_down.sql   (reverses 0002_results_schema.sql)
-- =============================================================================
-- Restores the baseline schema for the result workflow: drops the new tables,
-- view, columns and constraints; restores the baseline status check, unique
-- indexes, NOT NULL, race_to default and service_role grants.
--
-- THE AUDIT LOG IS NEVER DROPPED: result_audit_log, its indexes, its identity
-- sequence and its immutability function are renamed with an
-- "_archived_<yyyymmddhh24miss>" suffix, keep their immutability triggers, and
-- lose all API grants (privileged access only). Renaming lets 0002 be applied
-- again later.
--
-- DATA GUARD: aborts, changing nothing, if any result version exists, any
-- player is archived, or any team fixture has race_to / games_count set.
--
-- ORDER: run 0004_down and 0003_down first. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_n integer;
begin
  if to_regclass('public.result_audit_log') is null or to_regclass('public.match_result_games') is null then
    raise exception 'ABORTED: migration 0002 is not applied. Nothing was changed.';
  end if;
  if to_regprocedure('public._recompute_player_totals(uuid[])') is not null
     or to_regnamespace('rackstats_private') is not null then
    raise exception 'ABORTED: run 0003_down.sql first. Nothing was changed.';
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

-- 1. View and new tables (child tables first) -------------------------------------
drop view public.result_player_lines;
drop table public.match_result_player_stats;
drop table public.match_result_responses;
drop table public.match_result_games;
drop table public.player_opening_stats;

-- 2. Archive the audit log (never dropped) ----------------------------------------
do $archive$
declare
  v_name text := 'result_audit_log_archived_' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISS');
begin
  execute format('alter table public.result_audit_log rename to %I', v_name);
  execute format('alter index public.result_audit_log_pkey rename to %I', v_name || '_pkey');
  execute format('alter index public.result_audit_log_league_idx rename to %I', v_name || '_league_idx');
  execute format('alter index public.result_audit_log_submission_idx rename to %I', v_name || '_submission_idx');
  execute format('alter index public.result_audit_log_participants_idx rename to %I', v_name || '_participants_idx');
  execute format('alter sequence public.result_audit_log_id_seq rename to %I', v_name || '_id_seq');
  execute format('alter function public._result_audit_log_immutable() rename to %I', '_' || v_name || '_immutable');
  execute format('revoke all on table public.%I from anon, authenticated, service_role', v_name);
end
$archive$;

-- 3. Result versions table back to baseline --------------------------------------
drop index public.mrs_one_open_per_challenge;
drop index public.mrs_one_approved_per_challenge;
drop index public.mrs_one_open_per_match;
drop index public.mrs_one_approved_per_match;
drop index public.mrs_supersedes_idx;
alter table public.match_result_submissions
  drop constraint mrs_supersedes_id_fkey,
  drop constraint mrs_created_via_check,
  drop constraint mrs_player_submitter_check,
  drop constraint mrs_correction_supersedes_check,
  drop constraint mrs_required_sides_check,
  drop constraint mrs_player_statistics_unused,
  drop constraint mrs_rejection_reason_check,
  drop constraint mrs_reversal_check,
  drop constraint mrs_id_league_key,
  drop constraint match_result_submissions_status_check;
alter table public.match_result_submissions
  add constraint match_result_submissions_status_check check ((status = any (array['pending_confirmation'::text, 'confirmed'::text, 'disputed'::text, 'approved'::text, 'rejected'::text])));
alter table public.match_result_submissions
  drop column supersedes_id,
  drop column created_via,
  drop column required_sides,
  drop column participant_user_ids,
  drop column override_reason,
  drop column review_reason,
  drop column reversed_by,
  drop column reversed_at,
  drop column reversal_reason,
  drop column fixture_before;
alter table public.match_result_submissions alter column submitted_by_player_id set not null;
create unique index match_result_submissions_challenge_unique  on public.match_result_submissions using btree (challenge_id) where (challenge_id is not null);
create unique index match_result_submissions_match_unique      on public.match_result_submissions using btree (match_id) where (match_id is not null);
grant insert, update, delete, truncate on table public.match_result_submissions to service_role;

-- 4. Players ----------------------------------------------------------------------
alter table public.players
  drop constraint players_id_league_key,
  drop constraint players_archive_consistent;
alter table public.players
  drop column archived_at,
  drop column archived_by,
  drop column archive_reason;

-- 5. Fixtures ---------------------------------------------------------------------
alter table public.matches
  drop constraint matches_race_to_positive,
  drop constraint matches_games_count_positive,
  drop constraint matches_distinct_teams;
alter table public.matches
  drop column race_to,
  drop column games_count;
alter table public.challenges
  drop constraint challenges_race_to_positive,
  drop constraint challenges_distinct_players;
alter table public.challenges alter column race_to set default 0;

commit;
