-- =============================================================================
-- RackStats — 0003_results_functions.sql         (approved plan: v4, Step 1)
-- =============================================================================
-- PURPOSE
--   Replaces the three baseline result functions and creates the helpers,
--   trigger functions and user-facing functions of the result workflow.
--
--   * Creates NO triggers and NO policies (0004 does).
--   * Every function created here has EXECUTE revoked from public, anon,
--     authenticated and service_role. Nothing is callable until 0004.
--   * Helpers that API roles must be able to execute (used by SECURITY INVOKER
--     guards and by RLS policies) live in schema rackstats_private, which the
--     Data API does not expose, so they are never callable as RPCs.
--
-- TRUST MODEL (plan v4 §3)
--   The trusted writer is the role that OWNS public._recompute_player_totals
--   (postgres on Supabase). SECURITY DEFINER functions run as that role, so
--   inside them current_user is the owner. Guard trigger functions are
--   SECURITY INVOKER, so current_user there is the real caller (anon,
--   authenticated or service_role for Data API requests). No session flag.
--
-- ROLLBACK: supabase/rollback/0003_down.sql (after 0004_down).
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.result_audit_log') is null or to_regclass('public.match_result_games') is null then
    raise exception 'ABORTED: migration 0002 has not been applied. Nothing was changed.';
  end if;
  if to_regprocedure('public._recompute_player_totals(uuid[])') is not null
     or to_regnamespace('rackstats_private') is not null then
    raise exception 'ABORTED: migration 0003 has already been applied. Nothing was changed.';
  end if;
  if to_regprocedure('public.submit_match_result(uuid, uuid, uuid, integer, integer, jsonb)') is null
     or to_regprocedure('public.respond_to_match_result(uuid, text)') is null
     or to_regprocedure('public.organiser_review_match_result(uuid, text, integer, integer, text)') is null then
    raise exception 'ABORTED: the baseline result functions are not in the expected state. Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. REPLACE BASELINE RESULT FUNCTIONS (signatures change; frontend calls none)
-- -----------------------------------------------------------------------------
drop function public.submit_match_result(uuid, uuid, uuid, integer, integer, jsonb);
drop function public.respond_to_match_result(uuid, text);
drop function public.organiser_review_match_result(uuid, text, integer, integer, text);

-- -----------------------------------------------------------------------------
-- 2. PRIVATE SCHEMA (not exposed by the Data API)
-- -----------------------------------------------------------------------------
create schema rackstats_private;
revoke all on schema rackstats_private from public;

-- Trusted writer = owner of public._recompute_player_totals. SECURITY INVOKER:
-- current_user is whoever is executing (fails closed if the function is gone).
create function rackstats_private.is_trusted_writer()
 returns boolean
 language sql
 stable security invoker
 set search_path to ''
as $function$
  select coalesce((
    select current_user = r.rolname
      from pg_catalog.pg_proc p
      join pg_catalog.pg_roles r on r.oid = p.proowner
     where p.oid = pg_catalog.to_regprocedure('public._recompute_player_totals(uuid[])')), false);
$function$;

-- Fact helpers for guards: answer a question, never decide trust.
create function rackstats_private.fixture_has_history(p_type text, p_fixture_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (
    select 1 from public.match_result_submissions s
     where (p_type = 'challenge' and s.challenge_id = p_fixture_id)
        or (p_type = 'match' and s.match_id = p_fixture_id));
$function$;

create function rackstats_private.fixture_has_active_version(p_type text, p_fixture_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (
    select 1 from public.match_result_submissions s
     where ((p_type = 'challenge' and s.challenge_id = p_fixture_id)
         or (p_type = 'match' and s.match_id = p_fixture_id))
       and s.status in ('pending_confirmation', 'confirmed', 'disputed', 'approved'));
$function$;

create function rackstats_private.player_has_history(p_player_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (select 1 from public.match_result_submissions s where s.submitted_by_player_id = p_player_id)
      or exists (select 1 from public.match_result_games g
                  where g.home_player_id = p_player_id or g.away_player_id = p_player_id)
      or exists (select 1 from public.match_result_player_stats st where st.player_id = p_player_id)
      or exists (select 1 from public.match_result_responses r where r.responded_player_id = p_player_id)
      or exists (select 1 from public.challenges c
                  where p_player_id in (c.player_a_id, c.player_b_id)
                    and exists (select 1 from public.match_result_submissions s where s.challenge_id = c.id));
$function$;

create function rackstats_private.team_has_history(p_team_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (
    select 1 from public.matches m
     where p_team_id in (m.home_team_id, m.away_team_id)
       and exists (select 1 from public.match_result_submissions s where s.match_id = m.id));
$function$;

-- -----------------------------------------------------------------------------
-- 3. INTERNAL HELPERS (public, no grants)
-- -----------------------------------------------------------------------------
create function public._norm_status(p_status text)
 returns text
 language sql
 immutable
 set search_path to ''
as $function$
  select lower(regexp_replace(btrim(coalesce(p_status, '')), '[\s-]+', '_', 'g'));
$function$;

create function public._require_reason(p_reason text, p_min integer, p_what text)
 returns text
 language plpgsql
 immutable
 set search_path to ''
as $function$
begin
  if length(btrim(coalesce(p_reason, ''))) < p_min then
    raise exception '% needs a reason of at least % characters.', p_what, p_min;
  end if;
  return btrim(p_reason);
end;
$function$;

-- Whole non-negative integer from a JSON key.
create function public._json_int(p_obj jsonb, p_key text, p_label text)
 returns integer
 language plpgsql
 immutable
 set search_path to ''
as $function$
declare
  v jsonb := p_obj -> p_key;
  n numeric;
begin
  if v is null or jsonb_typeof(v) <> 'number' then
    raise exception '% must be a whole number.', p_label;
  end if;
  n := (v #>> '{}')::numeric;
  if n <> trunc(n) or n < 0 or n > 100000 then
    raise exception '% must be a whole number of 0 or more.', p_label;
  end if;
  return n::integer;
end;
$function$;

create function public._json_uuid(p_obj jsonb, p_key text, p_label text)
 returns uuid
 language plpgsql
 immutable
 set search_path to ''
as $function$
begin
  if jsonb_typeof(p_obj -> p_key) is distinct from 'string' then
    raise exception '% must be a player id.', p_label;
  end if;
  return (p_obj ->> p_key)::uuid;
exception when invalid_text_representation then
  raise exception '% must be a player id.', p_label;
end;
$function$;

-- Reads (and optionally locks) a fixture. For challenges home/away refer to
-- player A/B; for matches to the home/away team.
create function public._fixture(
  p_type text, p_fixture_id uuid, p_lock boolean,
  out league_id uuid, out status text, out race_to integer, out games_count integer,
  out match_date timestamptz, out home_ref uuid, out away_ref uuid,
  out home_score integer, out away_score integer)
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if p_type = 'challenge' then
    if p_lock then
      select c.league_id, c.status, c.race_to, null::integer, c.match_date, c.player_a_id, c.player_b_id, c.score_a, c.score_b
        into league_id, status, race_to, games_count, match_date, home_ref, away_ref, home_score, away_score
        from public.challenges c where c.id = p_fixture_id for update;
    else
      select c.league_id, c.status, c.race_to, null::integer, c.match_date, c.player_a_id, c.player_b_id, c.score_a, c.score_b
        into league_id, status, race_to, games_count, match_date, home_ref, away_ref, home_score, away_score
        from public.challenges c where c.id = p_fixture_id;
    end if;
  elsif p_type = 'match' then
    if p_lock then
      select m.league_id, m.status, m.race_to, m.games_count, m.match_date, m.home_team_id, m.away_team_id, m.home_score, m.away_score
        into league_id, status, race_to, games_count, match_date, home_ref, away_ref, home_score, away_score
        from public.matches m where m.id = p_fixture_id for update;
    else
      select m.league_id, m.status, m.race_to, m.games_count, m.match_date, m.home_team_id, m.away_team_id, m.home_score, m.away_score
        into league_id, status, race_to, games_count, match_date, home_ref, away_ref, home_score, away_score
        from public.matches m where m.id = p_fixture_id;
    end if;
  else
    raise exception 'Unknown fixture type.';
  end if;
  if league_id is null then
    raise exception 'Fixture not found.';
  end if;
end;
$function$;

create function public._fixture_state(p_type text, p_fixture_id uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to ''
as $function$
  select jsonb_build_object('status', f.status, 'home_score', f.home_score, 'away_score', f.away_score)
    from public._fixture(p_type, p_fixture_id, false) f;
$function$;

create function public._set_fixture_result(p_type text, p_fixture_id uuid, p_status text, p_home integer, p_away integer)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if p_type = 'challenge' then
    update public.challenges set status = p_status, score_a = p_home, score_b = p_away where id = p_fixture_id;
  else
    update public.matches set status = p_status, home_score = p_home, away_score = p_away where id = p_fixture_id;
  end if;
end;
$function$;

-- Race-to rule for one game (a 1v1 is one game): winner reaches race_to,
-- loser stays below it, no draws, no negatives.
create function public._check_race(p_home integer, p_away integer, p_race integer, p_label text)
 returns void
 language plpgsql
 immutable
 set search_path to ''
as $function$
begin
  if p_race is null then
    raise exception 'Set the race-to value for this fixture before submitting a result.';
  end if;
  if p_home is null or p_away is null then
    raise exception '%: enter both scores.', p_label;
  end if;
  if p_home < 0 or p_away < 0 then
    raise exception '%: scores cannot be negative.', p_label;
  end if;
  if p_home = p_away then
    raise exception '%: a game cannot end in a draw.', p_label;
  end if;
  if greatest(p_home, p_away) <> p_race then
    raise exception '%: the winner must reach the race-to value of % (got % – %).', p_label, p_race, p_home, p_away;
  end if;
end;
$function$;

-- Stats JSON → all six keys as whole numbers >= 0. Unknown keys rejected.
create function public._stats_normalise(p_stats jsonb)
 returns jsonb
 language plpgsql
 immutable
 set search_path to ''
as $function$
declare
  v_keys constant text[] := array['golden_breaks', 'run_out_bnf', 'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken'];
  v_out jsonb := '{"golden_breaks":0,"run_out_bnf":0,"dry_breaks":0,"successful_breaks":0,"pots_made":0,"shots_taken":0}';
  k text;
begin
  if p_stats is null or jsonb_typeof(p_stats) <> 'object' then
    raise exception 'Stats must be a JSON object.';
  end if;
  for k in select jsonb_object_keys(p_stats) loop
    if not (k = any (v_keys)) then
      raise exception 'Unknown statistic: %.', k;
    end if;
    v_out := v_out || jsonb_build_object(k, public._json_int(p_stats, k, 'Statistic ' || k));
  end loop;
  return v_out;
end;
$function$;

-- Returns NULL when the line is within the limits for one game (plan v4 §2),
-- otherwise a message. F = frames won, P = frames played in that game.
create function public._stats_limit_error(p_stats jsonb, p_frames_won integer, p_frames_played integer)
 returns text
 language plpgsql
 immutable
 set search_path to ''
as $function$
declare
  g integer := (p_stats ->> 'golden_breaks')::integer;
  r integer := (p_stats ->> 'run_out_bnf')::integer;
  d integer := (p_stats ->> 'dry_breaks')::integer;
  s integer := (p_stats ->> 'successful_breaks')::integer;
  pm integer := (p_stats ->> 'pots_made')::integer;
  st integer := (p_stats ->> 'shots_taken')::integer;
begin
  if g > p_frames_won then
    return format('Golden breaks (%s) cannot exceed frames won (%s).', g, p_frames_won);
  end if;
  if r > p_frames_won then
    return format('Break-and-runs (%s) cannot exceed frames won (%s).', r, p_frames_won);
  end if;
  if g + r > least(p_frames_won, s) then
    return format('Golden breaks plus break-and-runs (%s) cannot exceed frames won (%s) or successful breaks (%s).', g + r, p_frames_won, s);
  end if;
  if s + d > p_frames_played then
    return format('Successful plus dry breaks (%s) cannot exceed frames played (%s).', s + d, p_frames_played);
  end if;
  if pm > st then
    return format('Pots made (%s) cannot exceed shots taken (%s).', pm, st);
  end if;
  return null;
end;
$function$;

-- Frames won/played by a player in one game of a version (raises if the
-- player did not play that game).
create function public._line_frames(p_submission_id uuid, p_player_id uuid, p_game_no integer,
  out frames_won integer, out frames_played integer)
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  s public.match_result_submissions%rowtype;
  c public.challenges%rowtype;
  g public.match_result_games%rowtype;
begin
  select * into s from public.match_result_submissions where id = p_submission_id;
  if s.challenge_id is not null then
    if p_game_no is not null then
      raise exception 'A 1v1 result has no game numbers.';
    end if;
    select * into c from public.challenges where id = s.challenge_id;
    if p_player_id = c.player_a_id then
      frames_won := s.home_score;
    elsif p_player_id = c.player_b_id then
      frames_won := s.away_score;
    else
      raise exception 'That player did not play in this result.';
    end if;
    frames_played := s.home_score + s.away_score;
  else
    if p_game_no is null then
      raise exception 'Stats for a team fixture must name the game number.';
    end if;
    select * into g from public.match_result_games where submission_id = p_submission_id and game_no = p_game_no;
    if not found then
      raise exception 'Game % does not exist in this result.', p_game_no;
    end if;
    if p_player_id = g.home_player_id then
      frames_won := g.home_frames;
    elsif p_player_id = g.away_player_id then
      frames_won := g.away_frames;
    else
      raise exception 'That player did not play game %.', p_game_no;
    end if;
    frames_played := g.home_frames + g.away_frames;
  end if;
end;
$function$;

-- Validates and writes one stats line (insert or replace).
create function public._put_stats_line(p_submission_id uuid, p_player_id uuid, p_game_no integer,
  p_stats jsonb, p_role text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_stats jsonb := public._stats_normalise(p_stats);
  v_fw integer;
  v_fp integer;
  v_err text;
  v_id uuid;
  v_role text;
  v_league uuid;
begin
  select lf.frames_won, lf.frames_played into v_fw, v_fp
    from public._line_frames(p_submission_id, p_player_id, p_game_no) lf;
  v_err := public._stats_limit_error(v_stats, v_fw, v_fp);
  if v_err is not null then
    raise exception '%', v_err;
  end if;

  select st.id, st.entered_by_role into v_id, v_role
    from public.match_result_player_stats st
   where st.submission_id = p_submission_id and st.player_id = p_player_id
     and st.game_no is not distinct from p_game_no
   for update;

  if v_id is not null then
    if v_role = 'organiser' and p_role = 'player' then
      raise exception 'This stats line was set by an organiser and is locked.';
    end if;
    update public.match_result_player_stats set
      golden_breaks = (v_stats ->> 'golden_breaks')::integer,
      run_out_bnf = (v_stats ->> 'run_out_bnf')::integer,
      dry_breaks = (v_stats ->> 'dry_breaks')::integer,
      successful_breaks = (v_stats ->> 'successful_breaks')::integer,
      pots_made = (v_stats ->> 'pots_made')::integer,
      shots_taken = (v_stats ->> 'shots_taken')::integer,
      entered_by_user_id = (select auth.uid()),
      entered_by_role = p_role,
      entered_at = now()
     where id = v_id;
  else
    select league_id into v_league from public.match_result_submissions where id = p_submission_id;
    insert into public.match_result_player_stats (submission_id, league_id, player_id, game_no,
      golden_breaks, run_out_bnf, dry_breaks, successful_breaks, pots_made, shots_taken,
      entered_by_user_id, entered_by_role)
    values (p_submission_id, v_league, p_player_id, p_game_no,
      (v_stats ->> 'golden_breaks')::integer, (v_stats ->> 'run_out_bnf')::integer,
      (v_stats ->> 'dry_breaks')::integer, (v_stats ->> 'successful_breaks')::integer,
      (v_stats ->> 'pots_made')::integer, (v_stats ->> 'shots_taken')::integer,
      (select auth.uid()), p_role)
    returning id into v_id;
  end if;
  return v_id;
end;
$function$;

-- Validates the games of a team fixture result (D1, D2). For an organiser
-- correction, a player may also be accepted on the side they played for in an
-- earlier version of this fixture, and archived players are allowed.
create function public._validate_games(p_match_id uuid, p_games jsonb, p_correction boolean,
  out home_wins integer, out away_wins integer)
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  f record;
  e jsonb;
  n integer;
  v_no integer;
  v_hp uuid;
  v_ap uuid;
  v_hf integer;
  v_af integer;
  v_p public.players%rowtype;
  v_home_players uuid[] := '{}';
  v_away_players uuid[] := '{}';
  v_side text;
  v_pid uuid;
begin
  select * into f from public._fixture('match', p_match_id, false);
  if p_games is null or jsonb_typeof(p_games) <> 'array' or jsonb_array_length(p_games) = 0 then
    raise exception 'A team fixture result needs at least one game.';
  end if;
  n := jsonb_array_length(p_games);
  if f.games_count is not null and n <> f.games_count then
    raise exception 'This fixture has % games; % were entered.', f.games_count, n;
  end if;
  for e in select value from jsonb_array_elements(p_games) loop
    if jsonb_typeof(e) <> 'object' or (select array_agg(k order by k) from jsonb_object_keys(e) k)
         <> array['away_frames', 'away_player_id', 'game_no', 'home_frames', 'home_player_id'] then
      raise exception 'Each game needs exactly: game_no, home_player_id, away_player_id, home_frames, away_frames.';
    end if;
  end loop;
  if (select array_agg(public._json_int(value, 'game_no', 'game_no') order by public._json_int(value, 'game_no', 'game_no'))
        from jsonb_array_elements(p_games))
     <> (select array_agg(i order by i) from generate_series(1, n) i) then
    raise exception 'Games must be numbered 1 to % with no gaps or repeats.', n;
  end if;

  home_wins := 0;
  away_wins := 0;
  for e in select value from jsonb_array_elements(p_games) loop
    v_no := public._json_int(e, 'game_no', 'game_no');
    v_hp := public._json_uuid(e, 'home_player_id', format('Game %s home player', v_no));
    v_ap := public._json_uuid(e, 'away_player_id', format('Game %s away player', v_no));
    v_hf := public._json_int(e, 'home_frames', format('Game %s home frames', v_no));
    v_af := public._json_int(e, 'away_frames', format('Game %s away frames', v_no));
    perform public._check_race(v_hf, v_af, f.race_to, format('Game %s', v_no));
    if v_hp = v_ap then
      raise exception 'Game %: a player cannot play against themselves.', v_no;
    end if;

    foreach v_side in array array['home', 'away'] loop
      v_pid := case v_side when 'home' then v_hp else v_ap end;
      select * into v_p from public.players p where p.id = v_pid and p.league_id = f.league_id;
      if not found then
        raise exception 'Game %: the % player is not in this league.', v_no, v_side;
      end if;
      if not p_correction and v_p.archived_at is not null then
        raise exception 'Game %: % is archived.', v_no, v_p.name;
      end if;
      if v_p.team_id is distinct from (case v_side when 'home' then f.home_ref else f.away_ref end)
         and not (p_correction and exists (
           select 1 from public.match_result_games g
             join public.match_result_submissions s on s.id = g.submission_id
            where s.match_id = p_match_id
              and ((v_side = 'home' and g.home_player_id = v_pid) or (v_side = 'away' and g.away_player_id = v_pid)))) then
        raise exception 'Game %: % is not on the % team.', v_no, v_p.name, v_side;
      end if;
    end loop;

    v_home_players := v_home_players || v_hp;
    v_away_players := v_away_players || v_ap;
    if v_hf > v_af then home_wins := home_wins + 1; else away_wins := away_wins + 1; end if;
  end loop;

  if v_home_players && v_away_players then
    raise exception 'A player cannot appear on both sides of a team fixture.';
  end if;
end;
$function$;

create function public._insert_games(p_submission_id uuid, p_league_id uuid, p_games jsonb)
 returns void
 language sql
 security definer
 set search_path to ''
as $function$
  insert into public.match_result_games (submission_id, league_id, game_no, home_player_id, away_player_id, home_frames, away_frames)
  select p_submission_id, p_league_id, (e ->> 'game_no')::integer, (e ->> 'home_player_id')::uuid,
         (e ->> 'away_player_id')::uuid, (e ->> 'home_frames')::integer, (e ->> 'away_frames')::integer
    from jsonb_array_elements(p_games) e;
$function$;

-- Players whose totals a version affects.
create function public._version_player_ids(p_submission_id uuid)
 returns uuid[]
 language sql
 stable security definer
 set search_path to ''
as $function$
  select coalesce(array_agg(distinct x.pid) filter (where x.pid is not null), '{}')
    from (
      select unnest(array[c.player_a_id, c.player_b_id]) as pid
        from public.match_result_submissions s
        join public.challenges c on c.id = s.challenge_id
       where s.id = p_submission_id
      union all
      select unnest(array[g.home_player_id, g.away_player_id])
        from public.match_result_games g
       where g.submission_id = p_submission_id
    ) x;
$function$;

-- Snapshot of user accounts involved in a version: linked users of its
-- players, the submitter of a player submission, and every responder. For a
-- team fixture (F1) it also includes the linked users of BOTH teams' full
-- rosters at the time of the snapshot, so a team member stays a D5
-- participant (rule e) after moving teams or unlinking their player.
-- Callers always MERGE this into the existing snapshot (F2), never replace it.
create function public._version_participants(p_submission_id uuid)
 returns uuid[]
 language sql
 stable security definer
 set search_path to ''
as $function$
  select coalesce(array_agg(distinct x.uid) filter (where x.uid is not null), '{}')
    from (
      select p.user_id as uid from public.players p
       where p.id = any (public._version_player_ids(p_submission_id))
      union all
      select p.user_id from public.match_result_submissions s
        join public.matches m on m.id = s.match_id
        join public.players p on p.league_id = s.league_id
                             and p.team_id in (m.home_team_id, m.away_team_id)
       where s.id = p_submission_id
      union all
      select s.submitted_by_user_id from public.match_result_submissions s
       where s.id = p_submission_id and s.created_via = 'player'
      union all
      select r.responded_by_user_id from public.match_result_responses r
       where r.submission_id = p_submission_id
    ) x;
$function$;

-- D5 (plan v4 §5): is user p_user a participant in fixture p_fixture_id?
--  a) 1v1: linked player is player A or B
--  b) team: linked player's current team is the home or away team
--  c) linked player appears in any game of any version
--  d) linked player is the submitter or a responder of any version
--  e) user is in participant_user_ids, or is the submitter (player
--     submissions) or a responder, of any version
-- Archived players count. Applies to every version, whatever its status.
create function public._is_fixture_participant(p_type text, p_fixture_id uuid, p_user uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select p_user is not null and (
    -- (a)
    exists (select 1 from public.challenges c
              join public.players p on p.league_id = c.league_id and p.user_id = p_user
             where p_type = 'challenge' and c.id = p_fixture_id
               and p.id in (c.player_a_id, c.player_b_id))
    -- (b)
    or exists (select 1 from public.matches m
                 join public.players p on p.league_id = m.league_id and p.user_id = p_user
                where p_type = 'match' and m.id = p_fixture_id
                  and p.team_id in (m.home_team_id, m.away_team_id))
    or exists (
      select 1 from public.match_result_submissions s
       where ((p_type = 'challenge' and s.challenge_id = p_fixture_id)
           or (p_type = 'match' and s.match_id = p_fixture_id))
         and (
           -- (c)
           exists (select 1 from public.match_result_games g
                     join public.players p on p.id in (g.home_player_id, g.away_player_id)
                    where g.submission_id = s.id and p.user_id = p_user)
           -- (d)
           or exists (select 1 from public.players p
                       where p.user_id = p_user and p.league_id = s.league_id
                         and (p.id = s.submitted_by_player_id
                              or exists (select 1 from public.match_result_responses r
                                          where r.submission_id = s.id and r.responded_player_id = p.id)))
           -- (e)
           or p_user = any (s.participant_user_ids)
           or (s.created_via = 'player' and s.submitted_by_user_id = p_user)
           or exists (select 1 from public.match_result_responses r
                       where r.submission_id = s.id and r.responded_by_user_id = p_user))));
$function$;

-- Policy helper: only ever answers about the caller.
create function rackstats_private.can_view_fixture_results(p_type text, p_fixture_id uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select public._is_fixture_participant(p_type, p_fixture_id, (select auth.uid()));
$function$;

create function public._result_log(p_league_id uuid, p_type text, p_fixture_id uuid, p_submission_id uuid,
  p_action text, p_reason text, p_participants uuid[], p_details jsonb)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_role text;
begin
  if v_uid is null then
    v_role := 'system';
  else
    select lm.role into v_role from public.league_members lm
     where lm.league_id = p_league_id and lm.user_id = v_uid;
    v_role := coalesce(v_role, 'non_member');
  end if;
  insert into public.result_audit_log (league_id, fixture_type, fixture_id, submission_id, action,
    actor_user_id, actor_role, reason, participant_user_ids, details)
  values (p_league_id, p_type, p_fixture_id, p_submission_id, p_action,
    v_uid, v_role, p_reason, coalesce(p_participants, '{}'), coalesce(p_details, '{}'));
end;
$function$;

-- Official totals = opening + sum over currently approved versions. A full,
-- idempotent recomputation (never an increment). Locks players in id order.
create function public._recompute_player_totals(p_player_ids uuid[])
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_missing integer;
begin
  if p_player_ids is null or cardinality(p_player_ids) = 0 then
    return;
  end if;
  perform 1 from public.players p where p.id = any (p_player_ids) order by p.id for update;

  select count(*) into v_missing
    from public.players p
   where p.id = any (p_player_ids)
     and not exists (select 1 from public.player_opening_stats o where o.player_id = p.id);
  if v_missing > 0 then
    raise exception 'Opening stats are missing for % player(s); totals were not changed.', v_missing;
  end if;

  with agg as (
    select l.player_id,
           count(*)::integer                       as played,
           count(*) filter (where l.won)::integer  as wins,
           count(*) filter (where not l.won)::integer as losses,
           sum(l.frames_won)::integer              as frames_won,
           sum(l.frames_lost)::integer             as frames_lost,
           sum(l.golden_breaks)::integer           as golden_breaks,
           sum(l.run_out_bnf)::integer             as run_out_bnf,
           sum(l.dry_breaks)::integer              as dry_breaks,
           sum(l.successful_breaks)::integer       as successful_breaks,
           sum(l.pots_made)::integer               as pots_made,
           sum(l.shots_taken)::integer             as shots_taken,
           jsonb_agg(case when l.won then 'W' else 'L' end
                     order by l.fixture_date nulls last, l.approved_at, l.submission_id, l.game_no) as form
      from public.result_player_lines l
     where l.player_id = any (p_player_ids)
     group by l.player_id
  )
  update public.players p set
    played            = o.played            + coalesce(a.played, 0),
    wins              = o.wins              + coalesce(a.wins, 0),
    losses            = o.losses            + coalesce(a.losses, 0),
    frames_won        = o.frames_won        + coalesce(a.frames_won, 0),
    frames_lost       = o.frames_lost       + coalesce(a.frames_lost, 0),
    golden_breaks     = o.golden_breaks     + coalesce(a.golden_breaks, 0),
    run_out_bnf       = o.run_out_bnf       + coalesce(a.run_out_bnf, 0),
    dry_breaks        = o.dry_breaks        + coalesce(a.dry_breaks, 0),
    successful_breaks = o.successful_breaks + coalesce(a.successful_breaks, 0),
    pots_made         = o.pots_made         + coalesce(a.pots_made, 0),
    shots_taken       = o.shots_taken       + coalesce(a.shots_taken, 0),
    form              = o.form || coalesce(a.form, '[]'::jsonb)
  from public.player_opening_stats o
  left join agg a on a.player_id = o.player_id
  where o.player_id = p.id and p.id = any (p_player_ids);
end;
$function$;

-- Owner-only, read-only drift check: rows returned = invariant violations.
create function public.verify_player_totals()
 returns table (player_id uuid, field text, stored text, expected text)
 language sql
 stable security definer
 set search_path to ''
as $function$
  with agg as (
    select l.player_id, count(*) as played, count(*) filter (where l.won) as wins,
           count(*) filter (where not l.won) as losses, sum(l.frames_won) as frames_won,
           sum(l.frames_lost) as frames_lost, sum(l.golden_breaks) as golden_breaks,
           sum(l.run_out_bnf) as run_out_bnf, sum(l.dry_breaks) as dry_breaks,
           sum(l.successful_breaks) as successful_breaks, sum(l.pots_made) as pots_made,
           sum(l.shots_taken) as shots_taken,
           jsonb_agg(case when l.won then 'W' else 'L' end
                     order by l.fixture_date nulls last, l.approved_at, l.submission_id, l.game_no) as form
      from public.result_player_lines l group by l.player_id
  ), cmp as (
    select p.id, v.field, v.stored, v.expected
      from public.players p
      left join public.player_opening_stats o on o.player_id = p.id
      left join agg a on a.player_id = p.id
      cross join lateral (values
        ('opening_row', case when o.player_id is null then 'missing' else 'present' end, 'present'),
        ('played', p.played::text, (o.played + coalesce(a.played, 0))::text),
        ('wins', p.wins::text, (o.wins + coalesce(a.wins, 0))::text),
        ('losses', p.losses::text, (o.losses + coalesce(a.losses, 0))::text),
        ('frames_won', p.frames_won::text, (o.frames_won + coalesce(a.frames_won, 0))::text),
        ('frames_lost', p.frames_lost::text, (o.frames_lost + coalesce(a.frames_lost, 0))::text),
        ('golden_breaks', p.golden_breaks::text, (o.golden_breaks + coalesce(a.golden_breaks, 0))::text),
        ('run_out_bnf', p.run_out_bnf::text, (o.run_out_bnf + coalesce(a.run_out_bnf, 0))::text),
        ('dry_breaks', p.dry_breaks::text, (o.dry_breaks + coalesce(a.dry_breaks, 0))::text),
        ('successful_breaks', p.successful_breaks::text, (o.successful_breaks + coalesce(a.successful_breaks, 0))::text),
        ('pots_made', p.pots_made::text, (o.pots_made + coalesce(a.pots_made, 0))::text),
        ('shots_taken', p.shots_taken::text, (o.shots_taken + coalesce(a.shots_taken, 0))::text),
        ('form', p.form::text, (o.form || coalesce(a.form, '[]'::jsonb))::text)
      ) as v(field, stored, expected)
  )
  select id, field, stored, expected from cmp where stored is distinct from expected;
$function$;

-- -----------------------------------------------------------------------------
-- 4. USER-FACING FUNCTIONS (EXECUTE granted to authenticated in 0004)
-- -----------------------------------------------------------------------------

-- Player submits a result for an eligible fixture (requirement 1, D8).
-- p_my_stats: optional list of the caller's own stats lines,
--   [{"game_no": 1, "pots_made": 5, ...}] (omit game_no for a 1v1).
create function public.submit_match_result(
  p_challenge_id uuid default null, p_match_id uuid default null,
  p_home_score integer default null, p_away_score integer default null,
  p_games jsonb default null, p_my_stats jsonb default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_type text;
  v_fid uuid;
  f record;
  v_player public.players%rowtype;
  v_side text;
  v_hw integer;
  v_aw integer;
  v_id uuid;
  v_line jsonb;
  v_status text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  if (p_challenge_id is null) = (p_match_id is null) then
    raise exception 'Specify exactly one 1v1 challenge or team fixture.';
  end if;
  v_type := case when p_challenge_id is not null then 'challenge' else 'match' end;
  v_fid := coalesce(p_challenge_id, p_match_id);

  select * into f from public._fixture(v_type, v_fid, true);
  if not public.is_league_member(f.league_id) then
    raise exception 'Fixture not found.';
  end if;

  select * into v_player from public.players p where p.league_id = f.league_id and p.user_id = v_uid;
  if not found then
    raise exception 'Your player profile is not linked to this league.';
  end if;
  if v_player.archived_at is not null then
    raise exception 'Your player profile is archived in this league.';
  end if;

  v_status := public._norm_status(f.status);
  if v_status in ('finished', 'completed') then
    raise exception 'This fixture is already finished.';
  end if;
  if v_status in ('cancelled', 'canceled') then
    raise exception 'This fixture has been cancelled.';
  end if;
  if f.match_date is not null and f.match_date > now() + interval '1 hour' then
    raise exception 'Results can be submitted from one hour before the scheduled start.';
  end if;
  if f.race_to is null then
    raise exception 'Set the race-to value for this fixture before submitting a result.';
  end if;
  if f.home_ref is null or f.away_ref is null or f.home_ref = f.away_ref then
    raise exception 'This fixture needs two different % before a result can be submitted.',
      case v_type when 'challenge' then 'players' else 'teams' end;
  end if;
  if exists (select 1 from public.match_result_submissions s
              where ((v_type = 'challenge' and s.challenge_id = v_fid) or (v_type = 'match' and s.match_id = v_fid))
                and s.status in ('pending_confirmation', 'confirmed', 'disputed', 'approved')) then
    raise exception 'A result for this fixture is already awaiting confirmation, under review or approved.';
  end if;

  if v_type = 'challenge' then
    if v_player.id = f.home_ref then
      v_side := 'home';
    elsif v_player.id = f.away_ref then
      v_side := 'away';
    else
      raise exception 'You are not a player in this 1v1 challenge.';
    end if;
    if p_games is not null then
      raise exception 'Games are only used for team fixtures.';
    end if;
    if exists (select 1 from public.players p where p.id in (f.home_ref, f.away_ref) and p.archived_at is not null) then
      raise exception 'A player in this challenge is archived.';
    end if;
    perform public._check_race(p_home_score, p_away_score, f.race_to, 'Result');
  else
    -- Roster locks (held until commit), always in this order: teams, then
    -- players, each by id. Taken before validation and before the roster
    -- snapshot, so neither roster can change while this version is created:
    --  * FOR UPDATE on both team rows blocks anyone JOINING either team
    --    (changing players.team_id runs an FK check taking FOR KEY SHARE on
    --    the team row, which conflicts with FOR UPDATE);
    --  * FOR SHARE on every current roster row blocks moving, linking or
    --    unlinking those players.
    perform 1 from public.teams t where t.id in (f.home_ref, f.away_ref) order by t.id for update;
    perform 1 from public.players p
     where p.league_id = f.league_id and p.team_id in (f.home_ref, f.away_ref)
     order by p.id for share;
    if v_player.team_id = f.home_ref then
      v_side := 'home';
    elsif v_player.team_id = f.away_ref then
      v_side := 'away';
    else
      raise exception 'You are not on either team in this fixture.';
    end if;
    select vg.home_wins, vg.away_wins into v_hw, v_aw from public._validate_games(v_fid, p_games, false) vg;
    if p_home_score is distinct from v_hw or p_away_score is distinct from v_aw then
      raise exception 'The team score must equal games won (% – %).', v_hw, v_aw;
    end if;
  end if;

  insert into public.match_result_submissions (league_id, match_id, challenge_id, submitted_by_user_id,
    submitted_by_player_id, home_score, away_score, player_statistics, status, created_via, required_sides)
  values (f.league_id, p_match_id, p_challenge_id, v_uid, v_player.id, p_home_score, p_away_score, '{}',
    'pending_confirmation', 'player', array[case v_side when 'home' then 'away' else 'home' end])
  returning id into v_id;

  if v_type = 'match' then
    perform public._insert_games(v_id, f.league_id, p_games);
  end if;
  update public.match_result_submissions
     set participant_user_ids = (select coalesce(array_agg(distinct u) filter (where u is not null), '{}')
                                   from unnest(participant_user_ids || public._version_participants(v_id)) as u)
   where id = v_id;

  if p_my_stats is not null then
    if jsonb_typeof(p_my_stats) <> 'array' then
      raise exception 'Your stats must be a list of stats lines.';
    end if;
    for v_line in select value from jsonb_array_elements(p_my_stats) loop
      perform public._put_stats_line(v_id, v_player.id,
        case when v_line ? 'game_no' then public._json_int(v_line, 'game_no', 'game_no') end,
        v_line - 'game_no', 'player');
    end loop;
  end if;

  perform public._result_log(f.league_id, v_type, v_fid, v_id, 'submitted', null,
    public._version_participants(v_id),
    jsonb_build_object('home_score', p_home_score, 'away_score', p_away_score, 'side', v_side,
                       'games', coalesce(p_games, '[]'::jsonb)));
  return v_id;
end;
$function$;

-- A player enters or replaces THEIR OWN stats line for a game they played
-- (requirement 9). Only while the version is open; organiser lines are locked.
create function public.submit_my_result_stats(p_submission_id uuid, p_game_no integer, p_stats jsonb)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  s public.match_result_submissions%rowtype;
  v_player public.players%rowtype;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into s from public.match_result_submissions where id = p_submission_id for update;
  if not found or not public.is_league_member(s.league_id) then
    raise exception 'Result not found.';
  end if;
  if s.status not in ('pending_confirmation', 'confirmed', 'disputed') then
    raise exception 'Stats can only be entered while the result is awaiting confirmation or review.';
  end if;
  select * into v_player from public.players p where p.league_id = s.league_id and p.user_id = v_uid;
  if not found then
    raise exception 'Your player profile is not linked to this league.';
  end if;
  v_id := public._put_stats_line(s.id, v_player.id, p_game_no, p_stats, 'player');
  perform public._result_log(s.league_id, case when s.challenge_id is not null then 'challenge' else 'match' end,
    coalesce(s.challenge_id, s.match_id), s.id, 'stats_entered', null, s.participant_user_ids,
    jsonb_build_object('player_id', v_player.id, 'game_no', p_game_no, 'stats', public._stats_normalise(p_stats)));
  return v_id;
end;
$function$;

-- The required opposing side confirms or disputes (requirement 2, D3).
create function public.respond_to_match_result(p_submission_id uuid, p_response text, p_reason text default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  s public.match_result_submissions%rowtype;
  v_player public.players%rowtype;
  f record;
  v_type text;
  v_side text;
  v_reason text;
  v_status text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  if p_response is null or p_response not in ('confirmed', 'disputed') then
    raise exception 'Response must be confirmed or disputed.';
  end if;
  select * into s from public.match_result_submissions where id = p_submission_id for update;
  if not found or not public.is_league_member(s.league_id) then
    raise exception 'Result not found.';
  end if;
  if s.status <> 'pending_confirmation' then
    raise exception 'This result is no longer awaiting confirmation.';
  end if;
  if s.created_via = 'player' and s.submitted_by_user_id = v_uid then
    raise exception 'You cannot respond to your own submission.';
  end if;

  v_type := case when s.challenge_id is not null then 'challenge' else 'match' end;
  select * into f from public._fixture(v_type, coalesce(s.challenge_id, s.match_id), false);
  select * into v_player from public.players p where p.league_id = s.league_id and p.user_id = v_uid;
  if found then
    if v_type = 'challenge' then
      v_side := case v_player.id when f.home_ref then 'home' when f.away_ref then 'away' end;
    else
      v_side := case v_player.team_id when f.home_ref then 'home' when f.away_ref then 'away' end;
    end if;
  end if;
  if v_side is null or not (v_side = any (s.required_sides)) then
    raise exception 'You are not an eligible opponent for this result.';
  end if;
  if exists (select 1 from public.match_result_responses r where r.submission_id = s.id and r.side = v_side) then
    raise exception 'Your side has already responded to this result.';
  end if;
  if p_response = 'disputed' then
    v_reason := public._require_reason(p_reason, 3, 'A dispute');
  else
    v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  end if;

  insert into public.match_result_responses (submission_id, league_id, side, response, responded_by_user_id,
    responded_player_id, reason)
  values (s.id, s.league_id, v_side, p_response, v_uid, v_player.id, v_reason);

  select case
           when exists (select 1 from public.match_result_responses r where r.submission_id = s.id and r.response = 'disputed')
             then 'disputed'
           when (select count(*) from public.match_result_responses r
                  where r.submission_id = s.id and r.response = 'confirmed' and r.side = any (s.required_sides))
                = cardinality(s.required_sides)
             then 'confirmed'
           else 'pending_confirmation'
         end into v_status;

  -- F2: merge, never replace — historical participant ids are always kept.
  update public.match_result_submissions
     set status = v_status, updated_at = now(),
         participant_user_ids = (select coalesce(array_agg(distinct u) filter (where u is not null), '{}')
                                   from unnest(participant_user_ids || public._version_participants(s.id)) as u)
   where id = s.id;

  perform public._result_log(s.league_id, v_type, coalesce(s.challenge_id, s.match_id), s.id, p_response, v_reason,
    (select participant_user_ids from public.match_result_submissions where id = s.id),
    jsonb_build_object('side', v_side, 'new_status', v_status));
  return s.id;
end;
$function$;

-- The author withdraws an unconfirmed or disputed version.
create function public.withdraw_match_result(p_submission_id uuid, p_reason text default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  s public.match_result_submissions%rowtype;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into s from public.match_result_submissions where id = p_submission_id for update;
  if not found or not public.is_league_member(s.league_id) then
    raise exception 'Result not found.';
  end if;
  if s.submitted_by_user_id <> v_uid then
    raise exception 'Only the person who submitted this result can withdraw it.';
  end if;
  if s.status not in ('pending_confirmation', 'disputed') then
    raise exception 'Only a result awaiting confirmation or disputed can be withdrawn.';
  end if;
  update public.match_result_submissions set status = 'withdrawn', updated_at = now() where id = s.id;
  perform public._result_log(s.league_id, case when s.challenge_id is not null then 'challenge' else 'match' end,
    coalesce(s.challenge_id, s.match_id), s.id, 'withdrawn', nullif(btrim(coalesce(p_reason, '')), ''),
    s.participant_user_ids, jsonb_build_object('previous_status', s.status));
  return s.id;
end;
$function$;

-- Organiser review: approve (normally only when confirmed; otherwise an
-- explicit override with a reason, D4) or reject (reason required).
-- D5: participants may not review. D11: a correction's author may not
-- override-approve it.
create function public.organiser_review_match_result(p_submission_id uuid, p_decision text,
  p_override boolean default false, p_reason text default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  s public.match_result_submissions%rowtype;
  v_prev public.match_result_submissions%rowtype;
  v_type text;
  v_fid uuid;
  v_reason text;
  v_override boolean;
  v_before jsonb;
  v_players uuid[];
  v_details jsonb;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  if p_decision is null or p_decision not in ('approve', 'reject') then
    raise exception 'Decision must be approve or reject.';
  end if;
  select * into s from public.match_result_submissions where id = p_submission_id for update;
  if not found then
    raise exception 'Result not found.';
  end if;
  if not public.has_league_role(s.league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can review results.';
  end if;
  v_type := case when s.challenge_id is not null then 'challenge' else 'match' end;
  v_fid := coalesce(s.challenge_id, s.match_id);
  perform public._fixture(v_type, v_fid, true);
  if public._is_fixture_participant(v_type, v_fid, v_uid) then
    raise exception 'You took part in this fixture, so another owner or organiser must review it.';
  end if;
  if s.status not in ('pending_confirmation', 'confirmed', 'disputed') then
    raise exception 'This result has already been finalised.';
  end if;

  if p_decision = 'reject' then
    v_reason := public._require_reason(p_reason, 10, 'A rejection');
    update public.match_result_submissions
       set status = 'rejected', review_reason = v_reason, organiser_reviewed_by = v_uid,
           organiser_reviewed_at = now(), updated_at = now()
     where id = s.id;
    perform public._result_log(s.league_id, v_type, v_fid, s.id, 'rejected', v_reason, s.participant_user_ids,
      jsonb_build_object('previous_status', s.status, 'is_correction', s.created_via = 'organiser_correction'));
    return s.id;
  end if;

  v_override := s.status <> 'confirmed';
  if v_override then
    if not coalesce(p_override, false) then
      raise exception 'This result is %; approving it needs an explicit override with a reason.', s.status;
    end if;
    v_reason := public._require_reason(p_reason, 10, 'An override');
    if s.created_via = 'organiser_correction' and s.submitted_by_user_id = v_uid then
      raise exception 'You proposed this correction, so another owner or organiser must approve it with an override.';
    end if;
  end if;

  v_details := jsonb_build_object(
    'previous_status', s.status,
    'is_correction', s.created_via = 'organiser_correction',
    'required_sides', to_jsonb(s.required_sides),
    'responses', coalesce((select jsonb_agg(jsonb_build_object('side', r.side, 'response', r.response, 'reason', r.reason) order by r.side)
                             from public.match_result_responses r where r.submission_id = s.id), '[]'::jsonb),
    'waiting_sides', to_jsonb(array(select x from unnest(s.required_sides) x
                                     where not exists (select 1 from public.match_result_responses r
                                                        where r.submission_id = s.id and r.side = x))),
    'home_score', s.home_score, 'away_score', s.away_score);

  select * into v_prev from public.match_result_submissions p
   where p.id <> s.id and p.status = 'approved'
     and ((v_type = 'challenge' and p.challenge_id = v_fid) or (v_type = 'match' and p.match_id = v_fid))
   for update;
  if found then
    update public.match_result_submissions set status = 'superseded', updated_at = now() where id = v_prev.id;
    perform public._result_log(v_prev.league_id, v_type, v_fid, v_prev.id, 'superseded', null, v_prev.participant_user_ids,
      jsonb_build_object('superseded_by', s.id));
    v_before := v_prev.fixture_before;
    v_details := v_details || jsonb_build_object('replaces_approved', v_prev.id);
  else
    v_before := public._fixture_state(v_type, v_fid);
  end if;

  update public.match_result_submissions
     set status = 'approved', organiser_reviewed_by = v_uid, organiser_reviewed_at = now(),
         override_reason = case when v_override then v_reason end, fixture_before = v_before, updated_at = now()
   where id = s.id;
  perform public._set_fixture_result(v_type, v_fid, 'Finished', s.home_score, s.away_score);

  v_players := public._version_player_ids(s.id);
  if v_prev.id is not null then
    v_players := v_players || public._version_player_ids(v_prev.id);
  end if;
  perform public._recompute_player_totals(v_players);

  perform public._result_log(s.league_id, v_type, v_fid, s.id,
    case when v_override then 'approved_override' else 'approved' end,
    case when v_override then v_reason end, s.participant_user_ids, v_details);
  return s.id;
end;
$function$;

-- Organiser proposes a corrected version of an open or approved result
-- (requirement 8, R3). It needs confirmation from BOTH sides or an override.
-- p_stats: optional organiser-set lines [{"player_id": "...", "game_no": 1, ...}].
create function public.organiser_correct_match_result(p_submission_id uuid,
  p_home_score integer, p_away_score integer, p_games jsonb default null,
  p_stats jsonb default null, p_reason text default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  src public.match_result_submissions%rowtype;
  f record;
  v_type text;
  v_fid uuid;
  v_reason text;
  v_hw integer;
  v_aw integer;
  v_id uuid;
  l public.match_result_player_stats%rowtype;
  v_fw integer;
  v_fp integer;
  v_dropped jsonb := '[]'::jsonb;
  v_line jsonb;
  v_lstats jsonb;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into src from public.match_result_submissions where id = p_submission_id for update;
  if not found then
    raise exception 'Result not found.';
  end if;
  if not public.has_league_role(src.league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can correct results.';
  end if;
  v_type := case when src.challenge_id is not null then 'challenge' else 'match' end;
  v_fid := coalesce(src.challenge_id, src.match_id);
  select * into f from public._fixture(v_type, v_fid, true);
  if public._is_fixture_participant(v_type, v_fid, v_uid) then
    raise exception 'You took part in this fixture, so another owner or organiser must correct it.';
  end if;
  v_reason := public._require_reason(p_reason, 10, 'A correction');

  if src.status = 'approved' then
    if exists (select 1 from public.match_result_submissions p
                where ((v_type = 'challenge' and p.challenge_id = v_fid) or (v_type = 'match' and p.match_id = v_fid))
                  and p.status in ('pending_confirmation', 'confirmed', 'disputed')) then
      raise exception 'A version of this result is already open. Review or withdraw it first.';
    end if;
  elsif src.status not in ('pending_confirmation', 'confirmed', 'disputed') then
    raise exception 'Only an open or approved result can be corrected.';
  end if;

  if v_type = 'challenge' then
    if p_games is not null then
      raise exception 'Games are only used for team fixtures.';
    end if;
    perform public._check_race(p_home_score, p_away_score, f.race_to, 'Result');
  else
    -- Roster locks: same statements and order as submit_match_result.
    perform 1 from public.teams t where t.id in (f.home_ref, f.away_ref) order by t.id for update;
    perform 1 from public.players p
     where p.league_id = f.league_id and p.team_id in (f.home_ref, f.away_ref)
     order by p.id for share;
    select vg.home_wins, vg.away_wins into v_hw, v_aw from public._validate_games(v_fid, p_games, true) vg;
    if p_home_score is distinct from v_hw or p_away_score is distinct from v_aw then
      raise exception 'The team score must equal games won (% – %).', v_hw, v_aw;
    end if;
  end if;

  if src.status <> 'approved' then
    update public.match_result_submissions set status = 'superseded', updated_at = now() where id = src.id;
    perform public._result_log(src.league_id, v_type, v_fid, src.id, 'superseded', null, src.participant_user_ids,
      jsonb_build_object('reason', 'replaced by an organiser correction'));
  end if;

  insert into public.match_result_submissions (league_id, match_id, challenge_id, submitted_by_user_id,
    submitted_by_player_id, home_score, away_score, player_statistics, status, created_via, supersedes_id, required_sides)
  values (src.league_id, src.match_id, src.challenge_id, v_uid, null, p_home_score, p_away_score, '{}',
    'pending_confirmation', 'organiser_correction', src.id, array['home', 'away'])
  returning id into v_id;
  if v_type = 'match' then
    perform public._insert_games(v_id, src.league_id, p_games);
  end if;

  -- Carry over existing stats lines that still fit the corrected result.
  for l in select * from public.match_result_player_stats where submission_id = src.id order by player_id, game_no loop
    begin
      select lf.frames_won, lf.frames_played into v_fw, v_fp from public._line_frames(v_id, l.player_id, l.game_no) lf;
      if public._stats_limit_error(jsonb_build_object('golden_breaks', l.golden_breaks, 'run_out_bnf', l.run_out_bnf,
           'dry_breaks', l.dry_breaks, 'successful_breaks', l.successful_breaks, 'pots_made', l.pots_made,
           'shots_taken', l.shots_taken), v_fw, v_fp) is not null then
        raise exception 'limits';
      end if;
      insert into public.match_result_player_stats (submission_id, league_id, player_id, game_no, golden_breaks,
        run_out_bnf, dry_breaks, successful_breaks, pots_made, shots_taken, entered_by_user_id, entered_by_role, entered_at)
      values (v_id, l.league_id, l.player_id, l.game_no, l.golden_breaks, l.run_out_bnf, l.dry_breaks,
        l.successful_breaks, l.pots_made, l.shots_taken, l.entered_by_user_id, l.entered_by_role, l.entered_at);
    exception when others then
      v_dropped := v_dropped || jsonb_build_object('player_id', l.player_id, 'game_no', l.game_no);
    end;
  end loop;

  if p_stats is not null then
    if jsonb_typeof(p_stats) <> 'array' then
      raise exception 'Stats must be a list of stats lines.';
    end if;
    for v_line in select value from jsonb_array_elements(p_stats) loop
      v_lstats := v_line - 'player_id' - 'game_no';
      perform public._put_stats_line(v_id, public._json_uuid(v_line, 'player_id', 'player_id'),
        case when v_line ? 'game_no' then public._json_int(v_line, 'game_no', 'game_no') end, v_lstats, 'organiser');
    end loop;
  end if;

  update public.match_result_submissions
     set participant_user_ids = (select coalesce(array_agg(distinct u) filter (where u is not null), '{}')
                                   from unnest(participant_user_ids || public._version_participants(v_id)) as u)
   where id = v_id;

  perform public._result_log(src.league_id, v_type, v_fid, v_id, 'correction_proposed', v_reason,
    (select coalesce(array_agg(distinct u) filter (where u is not null), '{}')
       from unnest(public._version_participants(v_id) || src.participant_user_ids) as u),
    jsonb_build_object('source_id', src.id, 'source_status', src.status,
      'before', jsonb_build_object('home_score', src.home_score, 'away_score', src.away_score),
      'after', jsonb_build_object('home_score', p_home_score, 'away_score', p_away_score),
      'games', coalesce(p_games, '[]'::jsonb), 'organiser_stats', coalesce(p_stats, '[]'::jsonb),
      'dropped_stats_lines', v_dropped));
  return v_id;
end;
$function$;

-- Organiser reverses an approved result (reason required, D5 applies).
create function public.organiser_reverse_match_result(p_submission_id uuid, p_reason text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  s public.match_result_submissions%rowtype;
  v_type text;
  v_fid uuid;
  v_reason text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into s from public.match_result_submissions where id = p_submission_id for update;
  if not found then
    raise exception 'Result not found.';
  end if;
  if not public.has_league_role(s.league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can reverse results.';
  end if;
  v_type := case when s.challenge_id is not null then 'challenge' else 'match' end;
  v_fid := coalesce(s.challenge_id, s.match_id);
  perform public._fixture(v_type, v_fid, true);
  if public._is_fixture_participant(v_type, v_fid, v_uid) then
    raise exception 'You took part in this fixture, so another owner or organiser must reverse it.';
  end if;
  v_reason := public._require_reason(p_reason, 10, 'A reversal');
  if s.status <> 'approved' then
    raise exception 'Only an approved result can be reversed.';
  end if;
  if exists (select 1 from public.match_result_submissions p
              where ((v_type = 'challenge' and p.challenge_id = v_fid) or (v_type = 'match' and p.match_id = v_fid))
                and p.status in ('pending_confirmation', 'confirmed', 'disputed')) then
    raise exception 'Reject or withdraw the open correction before reversing this result.';
  end if;

  update public.match_result_submissions
     set status = 'reversed', reversed_by = v_uid, reversed_at = now(), reversal_reason = v_reason, updated_at = now()
   where id = s.id;
  perform public._set_fixture_result(v_type, v_fid, s.fixture_before ->> 'status',
    (s.fixture_before ->> 'home_score')::integer, (s.fixture_before ->> 'away_score')::integer);
  perform public._recompute_player_totals(public._version_player_ids(s.id));
  perform public._result_log(s.league_id, v_type, v_fid, s.id, 'reversed', v_reason, s.participant_user_ids,
    jsonb_build_object('restored_fixture', s.fixture_before, 'home_score', s.home_score, 'away_score', s.away_score));
  return s.id;
end;
$function$;

-- Audited opening-stat editing (D7). S1 (additional safeguard): nobody may
-- edit the opening stats of their own linked player.
-- p_stats: any subset of played, wins, losses, frames_won, frames_lost,
-- golden_breaks, run_out_bnf, dry_breaks, successful_breaks, pots_made,
-- shots_taken (whole numbers >= 0) and form (array of "W"/"L").
create function public.organiser_set_opening_stats(p_player_id uuid, p_stats jsonb, p_reason text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_player public.players%rowtype;
  v_before jsonb;
  v_after jsonb;
  v_reason text;
  v_keys constant text[] := array['played', 'wins', 'losses', 'frames_won', 'frames_lost', 'golden_breaks',
    'run_out_bnf', 'dry_breaks', 'successful_breaks', 'pots_made', 'shots_taken'];
  k text;
  v_err text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into v_player from public.players where id = p_player_id for update;
  if not found then
    raise exception 'Player not found.';
  end if;
  if not public.has_league_role(v_player.league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can change opening stats.';
  end if;
  if v_player.user_id = v_uid then
    raise exception 'You cannot change the opening stats of your own player profile. Another owner or organiser must do it.';
  end if;
  v_reason := public._require_reason(p_reason, 10, 'Changing opening stats');
  if p_stats is null or jsonb_typeof(p_stats) <> 'object' or p_stats = '{}'::jsonb then
    raise exception 'Opening stats must be a JSON object with at least one value.';
  end if;

  select to_jsonb(o) - 'player_id' - 'captured_at' - 'updated_at' into v_before
    from public.player_opening_stats o where o.player_id = p_player_id for update;
  if v_before is null then
    raise exception 'Opening stats are missing for this player.';
  end if;
  v_after := v_before;
  for k in select jsonb_object_keys(p_stats) loop
    if k = 'form' then
      if jsonb_typeof(p_stats -> 'form') <> 'array' or exists (
           select 1 from jsonb_array_elements(p_stats -> 'form') x where x not in ('"W"'::jsonb, '"L"'::jsonb)) then
        raise exception 'Form must be a list of "W" and "L".';
      end if;
      v_after := v_after || jsonb_build_object('form', p_stats -> 'form');
    elsif k = any (v_keys) then
      v_after := v_after || jsonb_build_object(k, public._json_int(p_stats, k, k));
    else
      raise exception 'Unknown opening statistic: %.', k;
    end if;
  end loop;

  if (v_after ->> 'wins')::integer + (v_after ->> 'losses')::integer > (v_after ->> 'played')::integer then
    raise exception 'Wins plus losses cannot exceed matches played.';
  end if;
  v_err := public._stats_limit_error(v_after, (v_after ->> 'frames_won')::integer,
    (v_after ->> 'frames_won')::integer + (v_after ->> 'frames_lost')::integer);
  if v_err is not null then
    raise exception '%', v_err;
  end if;

  update public.player_opening_stats set
    played = (v_after ->> 'played')::integer, wins = (v_after ->> 'wins')::integer,
    losses = (v_after ->> 'losses')::integer, frames_won = (v_after ->> 'frames_won')::integer,
    frames_lost = (v_after ->> 'frames_lost')::integer, golden_breaks = (v_after ->> 'golden_breaks')::integer,
    run_out_bnf = (v_after ->> 'run_out_bnf')::integer, dry_breaks = (v_after ->> 'dry_breaks')::integer,
    successful_breaks = (v_after ->> 'successful_breaks')::integer, pots_made = (v_after ->> 'pots_made')::integer,
    shots_taken = (v_after ->> 'shots_taken')::integer, form = v_after -> 'form', updated_at = now()
   where player_id = p_player_id;
  perform public._recompute_player_totals(array[p_player_id]);
  perform public._result_log(v_player.league_id, null, null, null, 'opening_stats_changed', v_reason,
    array_remove(array[v_player.user_id], null),
    jsonb_build_object('player_id', p_player_id, 'before', v_before, 'after', v_after));
  return p_player_id;
end;
$function$;

-- Archive / restore (D13): history stays; archived players cannot be in new
-- submissions.
create function public.organiser_archive_player(p_player_id uuid, p_reason text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_player public.players%rowtype;
  v_reason text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into v_player from public.players where id = p_player_id for update;
  if not found then
    raise exception 'Player not found.';
  end if;
  if not public.has_league_role(v_player.league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can archive players.';
  end if;
  v_reason := public._require_reason(p_reason, 10, 'Archiving a player');
  if v_player.archived_at is not null then
    raise exception 'This player is already archived.';
  end if;
  update public.players set archived_at = now(), archived_by = v_uid, archive_reason = v_reason where id = p_player_id;
  perform public._result_log(v_player.league_id, null, null, null, 'player_archived', v_reason,
    array_remove(array[v_player.user_id], null), jsonb_build_object('player_id', p_player_id, 'name', v_player.name));
  return p_player_id;
end;
$function$;

create function public.organiser_restore_player(p_player_id uuid, p_reason text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_player public.players%rowtype;
  v_reason text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into v_player from public.players where id = p_player_id for update;
  if not found then
    raise exception 'Player not found.';
  end if;
  if not public.has_league_role(v_player.league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can restore players.';
  end if;
  v_reason := public._require_reason(p_reason, 10, 'Restoring a player');
  if v_player.archived_at is null then
    raise exception 'This player is not archived.';
  end if;
  update public.players set archived_at = null, archived_by = null, archive_reason = null where id = p_player_id;
  perform public._result_log(v_player.league_id, null, null, null, 'player_restored', v_reason,
    array_remove(array[v_player.user_id], null),
    jsonb_build_object('player_id', p_player_id, 'name', v_player.name, 'archived_reason', v_player.archive_reason));
  return p_player_id;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 5. TRIGGER FUNCTIONS (triggers are created in 0004)
-- -----------------------------------------------------------------------------
-- GUARDS: SECURITY INVOKER so current_user is the real caller. They only call
-- rackstats_private helpers (granted to API roles in 0004).

create function public._trg_players_guard()
 returns trigger
 language plpgsql
 security invoker
 set search_path to ''
as $function$
begin
  if tg_op = 'INSERT' then
    -- NULL totals would break the invariant; treat as 0 for every role.
    new.played := coalesce(new.played, 0);             new.wins := coalesce(new.wins, 0);
    new.losses := coalesce(new.losses, 0);             new.frames_won := coalesce(new.frames_won, 0);
    new.frames_lost := coalesce(new.frames_lost, 0);   new.golden_breaks := coalesce(new.golden_breaks, 0);
    new.run_out_bnf := coalesce(new.run_out_bnf, 0);   new.dry_breaks := coalesce(new.dry_breaks, 0);
    new.successful_breaks := coalesce(new.successful_breaks, 0);
    new.pots_made := coalesce(new.pots_made, 0);       new.shots_taken := coalesce(new.shots_taken, 0);
    new.form := coalesce(new.form, '[]'::jsonb);
  end if;

  if rackstats_private.is_trusted_writer() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if (new.played, new.wins, new.losses, new.frames_won, new.frames_lost, new.golden_breaks, new.run_out_bnf,
        new.dry_breaks, new.successful_breaks, new.pots_made, new.shots_taken) <> (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
       or new.form <> '[]'::jsonb then
      raise exception 'Official totals are calculated from approved results. New players start at zero; use opening stats to set starting values.';
    end if;
    if new.archived_at is not null or new.archived_by is not null or new.archive_reason is not null then
      raise exception 'Use organiser_archive_player to archive a player.';
    end if;
    return new;
  end if;

  if (new.played, new.wins, new.losses, new.frames_won, new.frames_lost, new.golden_breaks, new.run_out_bnf,
      new.dry_breaks, new.successful_breaks, new.pots_made, new.shots_taken, new.form)
     is distinct from
     (old.played, old.wins, old.losses, old.frames_won, old.frames_lost, old.golden_breaks, old.run_out_bnf,
      old.dry_breaks, old.successful_breaks, old.pots_made, old.shots_taken, old.form) then
    raise exception 'Official totals are calculated from approved results. Use opening stats to change a player''s starting values.';
  end if;
  if new.league_id is distinct from old.league_id then
    raise exception 'A player cannot be moved to another league.';
  end if;
  if (new.archived_at, new.archived_by, new.archive_reason) is distinct from (old.archived_at, old.archived_by, old.archive_reason) then
    raise exception 'Use organiser_archive_player or organiser_restore_player to change archiving.';
  end if;
  if new.user_id is distinct from old.user_id and rackstats_private.player_has_history(old.id) then
    raise exception 'This player has result history, so the linked account cannot be changed.';
  end if;
  return new;
end;
$function$;

create function public._trg_fixture_guard()
 returns trigger
 language plpgsql
 security invoker
 set search_path to ''
as $function$
declare
  v_type text := case tg_table_name when 'challenges' then 'challenge' else 'match' end;
  v_new_status text := lower(regexp_replace(btrim(coalesce(new.status, '')), '[\s-]+', '_', 'g'));
  v_old_status text;
begin
  if rackstats_private.is_trusted_writer() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if v_new_status in ('finished', 'completed') then
      raise exception 'A fixture is marked finished only when its result is approved.';
    end if;
    return new;
  end if;

  v_old_status := lower(regexp_replace(btrim(coalesce(old.status, '')), '[\s-]+', '_', 'g'));
  if v_new_status in ('finished', 'completed') and v_new_status is distinct from v_old_status then
    raise exception 'A fixture is marked finished only when its result is approved.';
  end if;

  if rackstats_private.fixture_has_history(v_type, old.id) then
    if v_type = 'challenge' then
      if (new.league_id, new.player_a_id, new.player_b_id, new.race_to)
         is distinct from (old.league_id, old.player_a_id, old.player_b_id, old.race_to) then
        raise exception 'This fixture has result history, so its league, players and race-to cannot be changed.';
      end if;
    else
      if (new.league_id, new.home_team_id, new.away_team_id, new.race_to, new.games_count)
         is distinct from (old.league_id, old.home_team_id, old.away_team_id, old.race_to, old.games_count) then
        raise exception 'This fixture has result history, so its league, teams, race-to and games count cannot be changed.';
      end if;
    end if;
  end if;

  if rackstats_private.fixture_has_active_version(v_type, old.id) then
    if v_type = 'challenge' then
      if (new.score_a, new.score_b, new.status) is distinct from (old.score_a, old.score_b, old.status) then
        raise exception 'This fixture has a result awaiting review or approved; its score and status are set by the result workflow.';
      end if;
    else
      if (new.home_score, new.away_score, new.status) is distinct from (old.home_score, old.away_score, old.status) then
        raise exception 'This fixture has a result awaiting review or approved; its score and status are set by the result workflow.';
      end if;
    end if;
  end if;
  return new;
end;
$function$;

create function public._trg_block_truncate()
 returns trigger
 language plpgsql
 security invoker
 set search_path to ''
as $function$
begin
  if not rackstats_private.is_trusted_writer() then
    raise exception 'TRUNCATE is not allowed on public.%.', tg_table_name;
  end if;
  return null;
end;
$function$;

-- WRITERS: SECURITY DEFINER; they write snapshots / opening rows and make no
-- trust decisions. The history checks apply to every role.

create function public._trg_players_after_insert()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  insert into public.player_opening_stats (player_id, played, wins, losses, frames_won, frames_lost,
    golden_breaks, run_out_bnf, dry_breaks, successful_breaks, pots_made, shots_taken, form)
  values (new.id, new.played, new.wins, new.losses, new.frames_won, new.frames_lost, new.golden_breaks,
    new.run_out_bnf, new.dry_breaks, new.successful_breaks, new.pots_made, new.shots_taken, new.form);
  perform public._result_log(new.league_id, null, null, null, 'opening_stats_initialised', null,
    array_remove(array[new.user_id], null),
    jsonb_build_object('player_id', new.id, 'source', 'player_created',
      'opening', (select to_jsonb(o) - 'captured_at' - 'updated_at' from public.player_opening_stats o where o.player_id = new.id)));
  return null;
end;
$function$;

create function public._trg_players_before_delete()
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

create function public._trg_fixture_before_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if rackstats_private.fixture_has_history(case tg_table_name when 'challenges' then 'challenge' else 'match' end, old.id) then
    raise exception 'This fixture has result history and cannot be deleted. Cancel it instead.';
  end if;
  return old;
end;
$function$;

create function public._trg_team_before_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if rackstats_private.team_has_history(old.id) then
    raise exception 'This team has fixtures with result history and cannot be deleted.';
  end if;
  return old;
end;
$function$;

create function public._trg_submission_before_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  perform public._result_log(old.league_id,
    case when old.challenge_id is not null then 'challenge' else 'match' end,
    coalesce(old.challenge_id, old.match_id), old.id, 'submission_deleted', null, old.participant_user_ids,
    jsonb_build_object(
      'submission', to_jsonb(old),
      'games', coalesce((select jsonb_agg(to_jsonb(g) order by g.game_no) from public.match_result_games g where g.submission_id = old.id), '[]'::jsonb),
      'stats', coalesce((select jsonb_agg(to_jsonb(st) order by st.player_id, st.game_no) from public.match_result_player_stats st where st.submission_id = old.id), '[]'::jsonb),
      'responses', coalesce((select jsonb_agg(to_jsonb(r) order by r.side) from public.match_result_responses r where r.submission_id = old.id), '[]'::jsonb)));
  return old;
end;
$function$;

-- League deletion (plan v4 §2): snapshot, then delete result versions FIRST
-- (each one snapshotted by the trigger above), then let the cascades run.
create function public._trg_league_before_delete()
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

-- -----------------------------------------------------------------------------
-- 6. NOTHING IS EXECUTABLE YET (grants happen in 0004)
-- -----------------------------------------------------------------------------
do $revoke$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as fn
      from pg_catalog.pg_proc p
     where p.pronamespace = 'rackstats_private'::regnamespace
        or (p.pronamespace = 'public'::regnamespace and p.proname = any (array[
              '_norm_status', '_require_reason', '_json_int', '_json_uuid', '_fixture', '_fixture_state',
              '_set_fixture_result', '_check_race', '_stats_normalise', '_stats_limit_error', '_line_frames',
              '_put_stats_line', '_validate_games', '_insert_games', '_version_player_ids', '_version_participants',
              '_is_fixture_participant', '_result_log', '_recompute_player_totals', 'verify_player_totals',
              'submit_match_result', 'submit_my_result_stats', 'respond_to_match_result', 'withdraw_match_result',
              'organiser_review_match_result', 'organiser_correct_match_result', 'organiser_reverse_match_result',
              'organiser_set_opening_stats', 'organiser_archive_player', 'organiser_restore_player',
              '_trg_players_guard', '_trg_fixture_guard', '_trg_block_truncate', '_trg_players_after_insert',
              '_trg_players_before_delete', '_trg_fixture_before_delete', '_trg_team_before_delete',
              '_trg_submission_before_delete', '_trg_league_before_delete']))
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', r.fn);
  end loop;
end
$revoke$;

commit;
