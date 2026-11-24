-- =============================================================================
-- RackStats — rollback/0003_down.sql   (reverses 0003_results_functions.sql)
-- =============================================================================
-- Drops every function created by 0003 (and schema rackstats_private) and
-- recreates the three baseline result functions EXACTLY as in
-- 0000_baseline.sql (copied verbatim by a script), with their baseline grants.
--
-- ORDER: run 0004_down first. Aborts, changing nothing, if 0004's triggers or
-- policies are still present.
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regprocedure('public._recompute_player_totals(uuid[])') is null then
    raise exception 'ABORTED: migration 0003 is not applied. Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_trigger t
              where not t.tgisinternal
                and t.tgfoid in (select p.oid from pg_catalog.pg_proc p
                                  where p.pronamespace = 'public'::regnamespace and p.proname like '\_trg\_%'))
     or exists (select 1 from pg_catalog.pg_policies
                 where schemaname = 'public' and policyname in ('Members see approved results',
                   'Admins and participants see all result versions', 'Visible with parent result version',
                   'Visible with player', 'Read result audit')) then
    raise exception 'ABORTED: run 0004_down.sql first (its triggers or policies are still present). Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. DROP FUNCTIONS CREATED BY 0003
-- -----------------------------------------------------------------------------
drop function public.submit_match_result(uuid, uuid, integer, integer, jsonb, jsonb);
drop function public.submit_my_result_stats(uuid, integer, jsonb);
drop function public.respond_to_match_result(uuid, text, text);
drop function public.withdraw_match_result(uuid, text);
drop function public.organiser_review_match_result(uuid, text, boolean, text);
drop function public.organiser_correct_match_result(uuid, integer, integer, jsonb, jsonb, text);
drop function public.organiser_reverse_match_result(uuid, text);
drop function public.organiser_set_opening_stats(uuid, jsonb, text);
drop function public.organiser_archive_player(uuid, text);
drop function public.organiser_restore_player(uuid, text);
drop function public._trg_players_guard();
drop function public._trg_fixture_guard();
drop function public._trg_block_truncate();
drop function public._trg_players_after_insert();
drop function public._trg_players_before_delete();
drop function public._trg_fixture_before_delete();
drop function public._trg_team_before_delete();
drop function public._trg_submission_before_delete();
drop function public._trg_league_before_delete();
drop function public.verify_player_totals();
drop function public._recompute_player_totals(uuid[]);
drop function public._result_log(uuid, text, uuid, uuid, text, text, uuid[], jsonb);
drop function rackstats_private.can_view_fixture_results(text, uuid);
drop function public._is_fixture_participant(text, uuid, uuid);
drop function public._version_participants(uuid);
drop function public._version_player_ids(uuid);
drop function public._insert_games(uuid, uuid, jsonb);
drop function public._validate_games(uuid, jsonb, boolean);
drop function public._put_stats_line(uuid, uuid, integer, jsonb, text);
drop function public._line_frames(uuid, uuid, integer);
drop function public._stats_limit_error(jsonb, integer, integer);
drop function public._stats_normalise(jsonb);
drop function public._check_race(integer, integer, integer, text);
drop function public._set_fixture_result(text, uuid, text, integer, integer);
drop function public._fixture_state(text, uuid);
drop function public._fixture(text, uuid, boolean);
drop function public._json_uuid(jsonb, text, text);
drop function public._json_int(jsonb, text, text);
drop function public._require_reason(text, integer, text);
drop function public._norm_status(text);
drop function rackstats_private.team_has_history(uuid);
drop function rackstats_private.player_has_history(uuid);
drop function rackstats_private.fixture_has_active_version(text, uuid);
drop function rackstats_private.fixture_has_history(text, uuid);
drop function rackstats_private.is_trusted_writer();
drop schema rackstats_private;

-- -----------------------------------------------------------------------------
-- 2. RECREATE THE BASELINE RESULT FUNCTIONS (verbatim from 0000_baseline.sql)
-- -----------------------------------------------------------------------------
-- KNOWN ISSUE: does not validate scores against race_to or a winner reaching
-- race_to, and does not check fixture status (e.g. cancelled or finished).
CREATE OR REPLACE FUNCTION public.submit_match_result(p_league_id uuid, p_match_id uuid DEFAULT NULL::uuid, p_challenge_id uuid DEFAULT NULL::uuid, p_home_score integer DEFAULT NULL::integer, p_away_score integer DEFAULT NULL::integer, p_player_statistics jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    current_user_id uuid;
    current_player_id uuid;
    new_submission_id uuid;
BEGIN
    current_user_id := (SELECT auth.uid());

    IF current_user_id IS NULL THEN
        RAISE EXCEPTION 'You must be logged in.';
    END IF;

    IF (p_match_id IS NULL) = (p_challenge_id IS NULL) THEN
        RAISE EXCEPTION 'Specify exactly one match or challenge.';
    END IF;

    IF p_home_score IS NULL OR p_away_score IS NULL
       OR p_home_score < 0 OR p_away_score < 0 THEN
        RAISE EXCEPTION 'Enter valid match scores.';
    END IF;

    IF NOT public.is_league_member(p_league_id) THEN
        RAISE EXCEPTION 'You are not a member of this league.';
    END IF;

    SELECT id
    INTO current_player_id
    FROM public.players
    WHERE league_id = p_league_id
      AND user_id = current_user_id;

    IF current_player_id IS NULL THEN
        RAISE EXCEPTION 'Your player profile is not linked to this league.';
    END IF;

    IF p_match_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM public.matches m
            WHERE m.id = p_match_id
              AND m.league_id = p_league_id
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.players p
                      WHERE p.user_id = current_user_id
                        AND p.team_id = m.home_team_id
                        AND p.league_id = p_league_id
                  )
                  OR
                  EXISTS (
                      SELECT 1
                      FROM public.players p
                      WHERE p.user_id = current_user_id
                        AND p.team_id = m.away_team_id
                        AND p.league_id = p_league_id
                  )
              )
        ) THEN
            RAISE EXCEPTION 'You are not a participant in this team match.';
        END IF;
    ELSE
        IF NOT EXISTS (
            SELECT 1
            FROM public.challenges c
            WHERE c.id = p_challenge_id
              AND c.league_id = p_league_id
              AND current_player_id IN (c.player_a_id, c.player_b_id)
        ) THEN
            RAISE EXCEPTION 'You are not a participant in this 1v1 match.';
        END IF;
    END IF;

    INSERT INTO public.match_result_submissions (
        league_id,
        match_id,
        challenge_id,
        submitted_by_user_id,
        submitted_by_player_id,
        home_score,
        away_score,
        player_statistics
    )
    VALUES (
        p_league_id,
        p_match_id,
        p_challenge_id,
        current_user_id,
        current_player_id,
        p_home_score,
        p_away_score,
        COALESCE(p_player_statistics, '{}'::jsonb)
    )
    RETURNING id INTO new_submission_id;

    RETURN new_submission_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.respond_to_match_result(p_submission_id uuid, p_response text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    current_user_id uuid;
    submission_record record;
    opponent_player_id uuid;
    submitter_team_id uuid;
BEGIN
    current_user_id := (SELECT auth.uid());

    IF current_user_id IS NULL THEN
        RAISE EXCEPTION 'You must be logged in.';
    END IF;

    IF p_response NOT IN ('confirmed', 'disputed') THEN
        RAISE EXCEPTION 'Response must be confirmed or disputed.';
    END IF;

    SELECT *
    INTO submission_record
    FROM public.match_result_submissions
    WHERE id = p_submission_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Result submission not found.';
    END IF;

    IF submission_record.status <> 'pending_confirmation' THEN
        RAISE EXCEPTION 'This result is no longer awaiting confirmation.';
    END IF;

    IF submission_record.submitted_by_user_id = current_user_id THEN
        RAISE EXCEPTION 'You cannot respond to your own submission.';
    END IF;

    IF submission_record.challenge_id IS NOT NULL THEN

        SELECT p.id
        INTO opponent_player_id
        FROM public.players p
        JOIN public.challenges c
          ON c.league_id = p.league_id
        WHERE c.id = submission_record.challenge_id
          AND p.id IN (c.player_a_id, c.player_b_id)
          AND p.user_id = current_user_id
          AND p.id <> submission_record.submitted_by_player_id;

    ELSE

        SELECT p.team_id
        INTO submitter_team_id
        FROM public.players p
        WHERE p.id = submission_record.submitted_by_player_id
          AND p.league_id = submission_record.league_id;

        SELECT p.id
        INTO opponent_player_id
        FROM public.players p
        JOIN public.matches m
          ON m.id = submission_record.match_id
        WHERE p.user_id = current_user_id
          AND p.league_id = submission_record.league_id
          AND p.team_id IN (m.home_team_id, m.away_team_id)
          AND p.team_id <> submitter_team_id
          AND p.id <> submission_record.submitted_by_player_id
        LIMIT 1;

    END IF;

    IF opponent_player_id IS NULL THEN
        RAISE EXCEPTION 'You are not an eligible opponent for this result.';
    END IF;

    UPDATE public.match_result_submissions
    SET
        status = p_response,
        opponent_response = p_response,
        opponent_responded_by = current_user_id,
        opponent_responded_at = now(),
        updated_at = now()
    WHERE id = p_submission_id;

    RETURN p_submission_id;
END;
$function$;

-- KNOWN ISSUES:
--   * 1v1 challenges only (team matches raise an exception).
--   * Fails every approval when challenges.race_to = 0 (the column default).
--   * Validates TOP-LEVEL stat keys, but applies the NESTED player_a/player_b
--     values, which are not validated (negative values would be accepted).
--   * Can approve a submission the opponent never confirmed (pending_confirmation).
--   * Increments players totals in place; there is no reversal or correction path.
CREATE OR REPLACE FUNCTION public.organiser_review_match_result(p_submission_id uuid, p_decision text, p_corrected_score_a integer DEFAULT NULL::integer, p_corrected_score_b integer DEFAULT NULL::integer, p_notes text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_user_id uuid;
    v_submission public.match_result_submissions%ROWTYPE;
    v_challenge public.challenges%ROWTYPE;
    v_score_a integer;
    v_score_b integer;
    v_stats jsonb;
    v_winner_id uuid;
    v_loser_id uuid;
    v_player_a_stats jsonb;
    v_player_b_stats jsonb;
    v_stat_key text;
    v_stat_value integer;
BEGIN
    v_user_id := (SELECT auth.uid());

    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'You must be logged in.';
    END IF;

    IF p_decision NOT IN ('approved', 'rejected') THEN
        RAISE EXCEPTION 'Decision must be approved or rejected.';
    END IF;

    SELECT *
    INTO v_submission
    FROM public.match_result_submissions
    WHERE id = p_submission_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Result submission not found.';
    END IF;

    IF NOT public.has_league_role(
        v_submission.league_id,
        ARRAY['owner', 'organiser']::text[]
    ) THEN
        RAISE EXCEPTION 'Only league owners and organisers can review results.';
    END IF;

    IF v_submission.challenge_id IS NULL THEN
        RAISE EXCEPTION 'This function currently supports 1v1 challenges only.';
    END IF;

    IF v_submission.status IN ('approved', 'rejected') THEN
        RAISE EXCEPTION 'This submission has already been reviewed.';
    END IF;

    SELECT *
    INTO v_challenge
    FROM public.challenges
    WHERE id = v_submission.challenge_id
      AND league_id = v_submission.league_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Challenge not found.';
    END IF;

    IF v_challenge.player_a_id IS NULL
       OR v_challenge.player_b_id IS NULL
       OR v_challenge.player_a_id = v_challenge.player_b_id THEN
        RAISE EXCEPTION 'Challenge must have two different registered players.';
    END IF;

    v_score_a := COALESCE(p_corrected_score_a, v_submission.home_score);
    v_score_b := COALESCE(p_corrected_score_b, v_submission.away_score);

    IF v_score_a < 0 OR v_score_b < 0 THEN
        RAISE EXCEPTION 'Scores cannot be negative.';
    END IF;

    IF p_decision = 'rejected' THEN
        UPDATE public.match_result_submissions
        SET status = 'rejected',
            organiser_reviewed_by = v_user_id,
            organiser_reviewed_at = now(),
            organiser_notes = p_notes,
            updated_at = now()
        WHERE id = p_submission_id;

        RETURN p_submission_id;
    END IF;

    IF v_score_a = v_score_b THEN
        RAISE EXCEPTION 'A 1v1 result cannot be a draw.';
    END IF;

    IF v_challenge.race_to IS NOT NULL
       AND (v_score_a > v_challenge.race_to
            OR v_score_b > v_challenge.race_to) THEN
        RAISE EXCEPTION 'A score cannot exceed the race-to value.';
    END IF;

    v_stats := COALESCE(v_submission.player_statistics, '{}'::jsonb);

    IF jsonb_typeof(v_stats) <> 'object' THEN
        RAISE EXCEPTION 'Player statistics must be a JSON object.';
    END IF;

    FOREACH v_stat_key IN ARRAY ARRAY[
        'golden_breaks',
        'run_out_bnf',
        'dry_breaks',
        'successful_breaks',
        'pots_made',
        'shots_taken'
    ]
    LOOP
        IF v_stats ? v_stat_key THEN
            IF jsonb_typeof(v_stats -> v_stat_key) <> 'number' THEN
                RAISE EXCEPTION 'Statistic % must be a number.', v_stat_key;
            END IF;

            v_stat_value := (v_stats ->> v_stat_key)::integer;

            IF v_stat_value < 0
               OR (v_stats ->> v_stat_key)::numeric <> v_stat_value THEN
                RAISE EXCEPTION 'Statistic % must be a non-negative whole number.', v_stat_key;
            END IF;
        END IF;
    END LOOP;

    v_player_a_stats := COALESCE(v_stats -> 'player_a', '{}'::jsonb);
    v_player_b_stats := COALESCE(v_stats -> 'player_b', '{}'::jsonb);

    IF jsonb_typeof(v_player_a_stats) <> 'object'
       OR jsonb_typeof(v_player_b_stats) <> 'object' THEN
        RAISE EXCEPTION 'Player-specific statistics must be JSON objects.';
    END IF;

    v_winner_id := CASE
        WHEN v_score_a > v_score_b THEN v_challenge.player_a_id
        ELSE v_challenge.player_b_id
    END;

    v_loser_id := CASE
        WHEN v_score_a > v_score_b THEN v_challenge.player_b_id
        ELSE v_challenge.player_a_id
    END;

    UPDATE public.players
    SET played = COALESCE(played, 0) + 1,
        wins = COALESCE(wins, 0) + CASE WHEN id = v_winner_id THEN 1 ELSE 0 END,
        losses = COALESCE(losses, 0) + CASE WHEN id = v_loser_id THEN 1 ELSE 0 END,
        frames_won = COALESCE(frames_won, 0) +
            CASE WHEN id = v_challenge.player_a_id THEN v_score_a ELSE v_score_b END,
        frames_lost = COALESCE(frames_lost, 0) +
            CASE WHEN id = v_challenge.player_a_id THEN v_score_b ELSE v_score_a END,
        golden_breaks = COALESCE(golden_breaks, 0) +
            COALESCE((CASE WHEN id = v_challenge.player_a_id
                THEN v_player_a_stats ELSE v_player_b_stats END ->> 'golden_breaks')::integer, 0),
        run_out_bnf = COALESCE(run_out_bnf, 0) +
            COALESCE((CASE WHEN id = v_challenge.player_a_id
                THEN v_player_a_stats ELSE v_player_b_stats END ->> 'run_out_bnf')::integer, 0),
        dry_breaks = COALESCE(dry_breaks, 0) +
            COALESCE((CASE WHEN id = v_challenge.player_a_id
                THEN v_player_a_stats ELSE v_player_b_stats END ->> 'dry_breaks')::integer, 0),
        successful_breaks = COALESCE(successful_breaks, 0) +
            COALESCE((CASE WHEN id = v_challenge.player_a_id
                THEN v_player_a_stats ELSE v_player_b_stats END ->> 'successful_breaks')::integer, 0),
        pots_made = COALESCE(pots_made, 0) +
            COALESCE((CASE WHEN id = v_challenge.player_a_id
                THEN v_player_a_stats ELSE v_player_b_stats END ->> 'pots_made')::integer, 0),
        shots_taken = COALESCE(shots_taken, 0) +
            COALESCE((CASE WHEN id = v_challenge.player_a_id
                THEN v_player_a_stats ELSE v_player_b_stats END ->> 'shots_taken')::integer, 0),
        form = COALESCE(form, '[]'::jsonb) ||
            jsonb_build_array(CASE WHEN id = v_winner_id THEN 'W' ELSE 'L' END)
    WHERE id IN (v_challenge.player_a_id, v_challenge.player_b_id)
      AND league_id = v_submission.league_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Player profiles could not be updated.';
    END IF;

    UPDATE public.challenges
    SET score_a = v_score_a,
        score_b = v_score_b,
        status = 'Finished'
    WHERE id = v_challenge.id;

    UPDATE public.match_result_submissions
    SET status = 'approved',
        organiser_reviewed_by = v_user_id,
        organiser_reviewed_at = now(),
        organiser_notes = p_notes,
        updated_at = now()
    WHERE id = p_submission_id;

    RETURN p_submission_id;
END;
$function$;

-- Baseline execute privileges (verbatim from 0000_baseline.sql)
revoke all on function public.submit_match_result(uuid, uuid, uuid, integer, integer, jsonb) from public, anon, authenticated;
revoke all on function public.respond_to_match_result(uuid, text) from public, anon, authenticated;
revoke all on function public.organiser_review_match_result(uuid, text, integer, integer, text) from public, anon, authenticated;
grant execute on function public.submit_match_result(uuid, uuid, uuid, integer, integer, jsonb) to authenticated, service_role;
grant execute on function public.respond_to_match_result(uuid, text) to authenticated, service_role;
grant execute on function public.organiser_review_match_result(uuid, text, integer, integer, text) to authenticated, service_role;

commit;
