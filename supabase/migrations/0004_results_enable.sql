-- =============================================================================
-- RackStats — 0004_results_enable.sql            (approved plan: v4, Step 1)
-- =============================================================================
-- PURPOSE
--   Turns the result workflow on:
--     1. Backfills opening stats for every existing player (players locked so
--        none can be created in between) and proves totals are unchanged.
--     2. Creates every trigger (guards, opening-row creation, deletion rules,
--        snapshots, TRUNCATE guards).
--     3. Creates the read policies (D14), replacing the baseline
--        "Members can view league result submissions" policy.
--     4. LAST: grants EXECUTE on the user-facing functions.
--
--   DATA CHANGES: inserts one player_opening_stats row and one audit row per
--   existing player. No existing value is modified (self-check below).
--
-- ROLLBACK: supabase/rollback/0004_down.sql
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

-- No player can be created or changed until this transaction ends, so the
-- guard checks and the backfill below see the same rows.
lock table public.players in share row exclusive mode;

do $guard$
declare
  v_owner text;
  v_table_owner text;
  v_n integer;
begin
  if to_regprocedure('public._recompute_player_totals(uuid[])') is null then
    raise exception 'ABORTED: migration 0003 has not been applied. Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_trigger
              where tgrelid = 'public.players'::regclass and tgname = 'players_guard_write') then
    raise exception 'ABORTED: migration 0004 has already been applied. Nothing was changed.';
  end if;

  -- The trusted writer must be a real owner role, never an API role, and must
  -- own the tables (table owners bypass RLS).
  select pg_catalog.pg_get_userbyid(p.proowner) into v_owner
    from pg_catalog.pg_proc p where p.oid = 'public._recompute_player_totals(uuid[])'::regprocedure;
  select pg_catalog.pg_get_userbyid(c.relowner) into v_table_owner
    from pg_catalog.pg_class c where c.oid = 'public.players'::regclass;
  if v_owner in ('anon', 'authenticated', 'service_role', 'authenticator') then
    raise exception 'ABORTED: result functions are owned by API role %. Nothing was changed.', v_owner;
  end if;
  if v_owner is distinct from v_table_owner then
    raise exception 'ABORTED: result functions are owned by % but public.players by %. Nothing was changed.', v_owner, v_table_owner;
  end if;

  -- Existing totals must be usable as opening values unchanged.
  select count(*) into v_n from public.players
   where played is null or wins is null or losses is null or frames_won is null or frames_lost is null
      or golden_breaks is null or run_out_bnf is null or dry_breaks is null or successful_breaks is null
      or pots_made is null or shots_taken is null or form is null or jsonb_typeof(form) <> 'array';
  if v_n > 0 then
    raise exception 'ABORTED: % player(s) have NULL totals or a non-array form. Nothing was changed.', v_n;
  end if;
  select count(*) into v_n from public.players
   where least(played, wins, losses, frames_won, frames_lost, golden_breaks, run_out_bnf, dry_breaks,
               successful_breaks, pots_made, shots_taken) < 0;
  if v_n > 0 then
    raise exception 'ABORTED: % player(s) have negative totals. Nothing was changed.', v_n;
  end if;
  if exists (select 1 from public.player_opening_stats) then
    raise exception 'ABORTED: opening stats already exist. Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. OPENING STATS BACKFILL (players are locked; see the top of this file)
-- -----------------------------------------------------------------------------
insert into public.player_opening_stats (player_id, played, wins, losses, frames_won, frames_lost,
  golden_breaks, run_out_bnf, dry_breaks, successful_breaks, pots_made, shots_taken, form)
select id, played, wins, losses, frames_won, frames_lost, golden_breaks, run_out_bnf, dry_breaks,
       successful_breaks, pots_made, shots_taken, form
  from public.players;

insert into public.result_audit_log (league_id, action, actor_role, participant_user_ids, details)
select p.league_id, 'opening_stats_initialised', 'system', array_remove(array[p.user_id], null),
       jsonb_build_object('player_id', p.id, 'source', 'migration_0004',
         'opening', (select to_jsonb(o) - 'captured_at' - 'updated_at' from public.player_opening_stats o where o.player_id = p.id))
  from public.players p;

do $selfcheck$
declare
  v_n integer;
begin
  select count(*) into v_n from public.verify_player_totals();
  if v_n > 0 then
    raise exception 'ABORTED: totals would change for % field(s). Nothing was changed.', v_n;
  end if;
  if (select count(*) from public.players) <> (select count(*) from public.player_opening_stats) then
    raise exception 'ABORTED: opening stats backfill is incomplete. Nothing was changed.';
  end if;
end
$selfcheck$;

-- -----------------------------------------------------------------------------
-- 2. TRIGGERS
-- -----------------------------------------------------------------------------
-- Guards (SECURITY INVOKER; everyone except the trusted writer)
create trigger players_guard_write
  before insert or update on public.players
  for each row execute function public._trg_players_guard();
create trigger challenges_guard_write
  before insert or update on public.challenges
  for each row execute function public._trg_fixture_guard();
create trigger matches_guard_write
  before insert or update on public.matches
  for each row execute function public._trg_fixture_guard();

-- Writers and deletion rules (SECURITY DEFINER; every role)
create trigger players_create_opening_stats
  after insert on public.players
  for each row execute function public._trg_players_after_insert();
create trigger players_before_delete
  before delete on public.players
  for each row execute function public._trg_players_before_delete();
create trigger challenges_before_delete
  before delete on public.challenges
  for each row execute function public._trg_fixture_before_delete();
create trigger matches_before_delete
  before delete on public.matches
  for each row execute function public._trg_fixture_before_delete();
create trigger teams_before_delete
  before delete on public.teams
  for each row execute function public._trg_team_before_delete();
create trigger match_result_submissions_before_delete
  before delete on public.match_result_submissions
  for each row execute function public._trg_submission_before_delete();
create trigger leagues_before_delete
  before delete on public.leagues
  for each row execute function public._trg_league_before_delete();

-- TRUNCATE guards (TRUNCATE skips row triggers)
create trigger players_no_truncate before truncate on public.players
  for each statement execute function public._trg_block_truncate();
create trigger challenges_no_truncate before truncate on public.challenges
  for each statement execute function public._trg_block_truncate();
create trigger matches_no_truncate before truncate on public.matches
  for each statement execute function public._trg_block_truncate();
create trigger teams_no_truncate before truncate on public.teams
  for each statement execute function public._trg_block_truncate();
create trigger leagues_no_truncate before truncate on public.leagues
  for each statement execute function public._trg_block_truncate();
create trigger match_result_submissions_no_truncate before truncate on public.match_result_submissions
  for each statement execute function public._trg_block_truncate();
create trigger match_result_games_no_truncate before truncate on public.match_result_games
  for each statement execute function public._trg_block_truncate();
create trigger match_result_player_stats_no_truncate before truncate on public.match_result_player_stats
  for each statement execute function public._trg_block_truncate();
create trigger match_result_responses_no_truncate before truncate on public.match_result_responses
  for each statement execute function public._trg_block_truncate();
create trigger player_opening_stats_no_truncate before truncate on public.player_opening_stats
  for each statement execute function public._trg_block_truncate();

-- -----------------------------------------------------------------------------
-- 3. READ POLICIES (plan v4 §4.2, D14). No write policies anywhere.
-- -----------------------------------------------------------------------------
grant usage on schema rackstats_private to anon, authenticated, service_role;
grant execute on function rackstats_private.can_view_fixture_results(text, uuid) to authenticated;

drop policy "Members can view league result submissions" on public.match_result_submissions;
create policy "Members see approved results" on public.match_result_submissions
  as permissive for select to authenticated
  using (status = 'approved' and public.is_league_member(league_id));
create policy "Admins and participants see all result versions" on public.match_result_submissions
  as permissive for select to authenticated
  using (public.is_league_member(league_id)
         and (public.has_league_role(league_id, array['owner', 'organiser']::text[])
              or rackstats_private.can_view_fixture_results(
                   case when challenge_id is not null then 'challenge' else 'match' end,
                   coalesce(challenge_id, match_id))));

-- A child row is visible exactly when its parent version is (the subquery runs
-- under the caller's own RLS on match_result_submissions).
create policy "Visible with parent result version" on public.match_result_games
  as permissive for select to authenticated
  using (exists (select 1 from public.match_result_submissions s where s.id = submission_id));
create policy "Visible with parent result version" on public.match_result_player_stats
  as permissive for select to authenticated
  using (exists (select 1 from public.match_result_submissions s where s.id = submission_id));
create policy "Visible with parent result version" on public.match_result_responses
  as permissive for select to authenticated
  using (exists (select 1 from public.match_result_submissions s where s.id = submission_id));

-- Visible exactly when the player is (players RLS: league members).
create policy "Visible with player" on public.player_opening_stats
  as permissive for select to authenticated
  using (exists (select 1 from public.players p where p.id = player_id));

create policy "Read result audit" on public.result_audit_log
  as permissive for select to authenticated
  using ((select auth.uid()) = any (participant_user_ids)
         or public.has_league_role(league_id, array['owner', 'organiser']::text[]));

-- -----------------------------------------------------------------------------
-- 4. EXECUTE GRANTS (last step)
-- -----------------------------------------------------------------------------
-- Guard helpers: needed by SECURITY INVOKER triggers for every API role.
-- Not reachable as RPCs (schema not exposed by the Data API).
grant execute on function
  rackstats_private.is_trusted_writer(),
  rackstats_private.fixture_has_history(text, uuid),
  rackstats_private.fixture_has_active_version(text, uuid),
  rackstats_private.player_has_history(uuid)
to anon, authenticated, service_role;

grant execute on function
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
to authenticated;

commit;
