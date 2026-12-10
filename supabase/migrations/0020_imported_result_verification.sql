-- =============================================================================
-- RackStats — 0020_imported_result_verification.sql
-- =============================================================================
-- PURPOSE
--   A route for owners and organisers to verify imported historical 1v1
--   results (0018) through the EXISTING result workflow:
--     link    → organiser_link_imported_result: choose the matching fixture;
--     submit  → organiser_submit_imported_result: create a normal result
--               version (status pending_confirmation, BOTH players must
--               confirm) on the linked fixture, or on a new past-dated fixture
--               when there is none. From there the unchanged functions apply:
--               respond_to_match_result (confirm / dispute),
--               organiser_review_match_result (approve; a disputed or
--               unconfirmed result needs the existing override with a
--               reason), withdraw, correct, reverse. Only an approved version
--               changes a fixture, player totals or standings.
--     dismiss → organiser_dismiss_imported_result (reason required).
--   league_imported_results lists a league's imported results with their
--   current state, for owners and organisers.
--
--   The imported rows in public.league_import_results are NEVER changed.
--   Every decision is a new row in public.league_import_result_actions
--   (append-only, no TRUNCATE, no API access). Submissions are also logged in
--   public.result_audit_log ('submitted', details.source = 'historical_import').
--   Team historical results stay read-only (they have no game-by-game lines,
--   which team results require).
--
--   Also fixes import_apply: an imported result is linked automatically only
--   when EXACTLY ONE fixture matches (it took an arbitrary one before).
--
-- CHANGES
--   * 0018 import history (league_imports, league_import_results):
--     service_role SELECT only, TRUNCATE blocked (as 0019 did for
--     competition_events);
--   * new table public.league_import_result_actions (+ triggers, RLS on, no
--     policies; service_role SELECT only; anon/authenticated nothing; no FK
--     to leagues, like the other audit logs);
--   * new trigger match_result_submissions_import_no_self_override: the
--     organiser who submitted an imported result cannot approve it by
--     override (another owner or organiser must), as for corrections;
--   * match_result_submissions.created_via may also be 'organiser_import'
--     (constraint mrs_created_via_check replaced) and a new constraint
--     mrs_import_check: an import version is a 1v1 needing both sides;
--   * new functions (listed above), my_import_submissions (the caller's own
--     open import versions, so the app can hide a refused override) and
--     private helpers;
--   * public.import_apply replaced (matching fix only; same signature,
--     privileges unchanged).
-- NOT CHANGED: existing rows, the result workflow functions, policies, other
--   grants, team standings.
-- ENVIRONMENTS: Staging first. Requires 0018 (order 0017 → 0019 → 0018 → 0020).
-- ROLLBACK: supabase/rollback/0020_down.sql (refuses once any action or
--   import submission exists). RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.league_import_results') is null
     or to_regprocedure('public.import_apply(uuid,text,text,uuid,jsonb,text)') is null then
    raise exception 'ABORTED: migration 0018 (league imports) is not applied. Nothing was changed.';
  end if;
  if to_regclass('public.match_result_submissions') is null or to_regprocedure('public._result_log(uuid,text,uuid,uuid,text,text,uuid[],jsonb)') is null then
    raise exception 'ABORTED: the result workflow (0002-0004) is not applied. Nothing was changed.';
  end if;
  if to_regclass('public.league_import_result_actions') is not null then
    raise exception 'ABORTED: public.league_import_result_actions already exists (0020 already applied?). Nothing was changed.';
  end if;
  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'mrs_created_via_check'
                  and conrelid = 'public.match_result_submissions'::regclass) then
    raise exception 'ABORTED: constraint mrs_created_via_check not found. Nothing was changed.';
  end if;
  if exists (select 1 from public.match_result_submissions where created_via not in ('player', 'organiser_correction')) then
    raise exception 'ABORTED: unexpected created_via values exist. Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 0. 0018 import history: same protection as the other audit logs (0019).
--    service_role keeps SELECT only (0018 left it the inherited ALL), and
--    TRUNCATE is blocked (row triggers do not fire on TRUNCATE).
--    Idempotent: 0020_down deliberately KEEPS this protection, so 0020 can be
--    applied again after a rollback.
-- -----------------------------------------------------------------------------
revoke all on table public.league_imports, public.league_import_results from service_role;
grant select on table public.league_imports, public.league_import_results to service_role;
create or replace trigger league_imports_no_truncate before truncate on public.league_imports
  for each statement execute function public._league_imports_immutable();
create or replace trigger league_import_results_no_truncate before truncate on public.league_import_results
  for each statement execute function public._league_imports_immutable();

-- -----------------------------------------------------------------------------
-- 1. Result versions may come from an organiser-submitted import.
-- -----------------------------------------------------------------------------
alter table public.match_result_submissions drop constraint mrs_created_via_check;
alter table public.match_result_submissions
  add constraint mrs_created_via_check check (created_via in ('player', 'organiser_correction', 'organiser_import')),
  add constraint mrs_import_check check (created_via <> 'organiser_import'
    or (challenge_id is not null and match_id is null and required_sides @> array['home', 'away']::text[]));

-- The organiser who submitted an imported result may not approve it by
-- override (a disputed or unconfirmed result): another owner or organiser
-- must, as for organiser corrections (D11). Checked on the approving UPDATE,
-- so organiser_review_match_result itself is unchanged. Approving a result
-- that BOTH players confirmed needs no override and is not affected.
-- LIMITATION: in a league whose only owner/organiser submitted the import, a
-- dispute cannot be overridden. That person can reject the version (or
-- withdraw it through the API: withdraw_match_result; the app currently has
-- no Withdraw button) and submit it again (both players are asked again), or
-- dismiss the imported result; otherwise a second organiser must be added.
create function public._trg_import_no_self_override()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if new.created_via = 'organiser_import' and new.status = 'approved' and old.status is distinct from 'approved'
     and new.override_reason is not null and new.organiser_reviewed_by = new.submitted_by_user_id then
    raise exception 'You submitted this imported result, so another owner or organiser must approve it with an override.';
  end if;
  return new;
end;
$function$;
create trigger match_result_submissions_import_no_self_override before update of status on public.match_result_submissions
  for each row execute function public._trg_import_no_self_override();

-- -----------------------------------------------------------------------------
-- 2. Decisions on imported results (append-only).
-- -----------------------------------------------------------------------------
create table public.league_import_result_actions (
  id             uuid        primary key default gen_random_uuid(),
  league_id      uuid        not null,  -- no FK: an audit record outlives its league, like result_audit_log
  result_id      uuid        not null references public.league_import_results(id),
  action         text        not null,
  challenge_id   uuid,       -- no FK: a decision must never block deleting a fixture
  submission_id  uuid,
  reason         text,
  actor_user_id  uuid        not null,
  created_at     timestamptz not null default clock_timestamp(),
  constraint liras_action_check check (action in ('linked', 'submitted', 'dismissed')),
  constraint liras_shape_check check (
    (action = 'linked'    and challenge_id is not null and submission_id is null)
    or (action = 'submitted' and challenge_id is not null and submission_id is not null)
    or (action = 'dismissed' and challenge_id is null and submission_id is null and reason is not null))
);
create index league_import_result_actions_result_idx on public.league_import_result_actions (result_id, created_at);

-- Append-only, with no exception.
create function public._league_import_actions_immutable()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  raise exception 'Imported result decisions are append-only.';
end;
$function$;
create trigger league_import_result_actions_no_change before update or delete on public.league_import_result_actions
  for each row execute function public._league_import_actions_immutable();
create trigger league_import_result_actions_no_truncate before truncate on public.league_import_result_actions
  for each statement execute function public._league_import_actions_immutable();

alter table public.league_import_result_actions enable row level security;
revoke all on table public.league_import_result_actions from public, anon, authenticated, service_role;
grant select on table public.league_import_result_actions to service_role;

-- -----------------------------------------------------------------------------
-- 3. Private helpers (called only from the functions below).
-- -----------------------------------------------------------------------------
-- Current state of one imported result:
--   unverified | linked | dismissed | returned (submission rejected,
--   withdrawn or reversed: may be submitted again) | awaiting_confirmation |
--   confirmed | disputed | in_review | verified.
create function rackstats_private.import_result_state(p_result_id uuid,
  out state text, out challenge_id uuid, out submission_id uuid, out submission_status text,
  out acted_at timestamptz, out reason text)
 language plpgsql
 stable
 set search_path to ''
as $function$
declare
  a public.league_import_result_actions%rowtype;
  v_status text;
begin
  select * into a from public.league_import_result_actions x
   where x.result_id = p_result_id order by x.created_at desc, x.id desc limit 1;
  if not found then
    state := 'unverified';
    -- The fixture matched at import, while it still exists.
    select r.challenge_id into challenge_id from public.league_import_results r
     where r.id = p_result_id and exists (select 1 from public.challenges c where c.id = r.challenge_id);
    return;
  end if;
  challenge_id := a.challenge_id;
  if a.action = 'linked' and not exists (select 1 from public.challenges c where c.id = a.challenge_id) then
    challenge_id := null;  -- the linked fixture was deleted: link again or submit on a new fixture
  end if;
  submission_id := a.submission_id;
  acted_at := a.created_at;
  reason := a.reason;
  if a.action <> 'submitted' then
    state := a.action;
    return;
  end if;
  select s.status into v_status from public.match_result_submissions s where s.id = a.submission_id;
  submission_status := v_status;
  state := case v_status
    when 'pending_confirmation' then 'awaiting_confirmation'
    when 'confirmed' then 'confirmed'
    when 'disputed' then 'disputed'
    when 'approved' then 'verified'
    when 'superseded' then
      case when exists (select 1 from public.match_result_submissions s
                         where s.challenge_id = a.challenge_id and s.status = 'approved') then 'verified'
           when exists (select 1 from public.match_result_submissions s
                         where s.challenge_id = a.challenge_id and s.status in ('pending_confirmation', 'confirmed', 'disputed')) then 'in_review'
           else 'returned' end
    else 'returned'
  end;
end;
$function$;

-- Locks an imported result the caller may act on, and resolves its two
-- players (exactly one active player per name in the league).
create function rackstats_private.import_result_for_action(p_result_id uuid,
  out r public.league_import_results, out home_player uuid, out away_player uuid)
 language plpgsql
 set search_path to ''
as $function$
declare
  v_state text;
  v_n integer;
begin
  if (select auth.uid()) is null then
    raise exception 'You must be logged in.';
  end if;
  select * into r from public.league_import_results x where x.id = p_result_id for update;
  if not found or not public.has_league_role(r.league_id, array['owner', 'organiser']) then
    raise exception 'Imported result not found.';
  end if;
  if r.fixture_type is distinct from 'challenge' then
    raise exception 'Team historical results are read-only for now.';
  end if;
  select st.state into v_state from rackstats_private.import_result_state(r.id) st;
  if v_state = 'dismissed' then
    raise exception 'This imported result was dismissed.';
  elsif v_state = 'verified' then
    raise exception 'This imported result is already verified.';
  elsif v_state not in ('unverified', 'linked', 'returned') then
    raise exception 'This imported result is already in the result workflow.';
  end if;
  select count(*), min(p.id::text)::uuid into v_n, home_player from public.players p
   where p.league_id = r.league_id and p.archived_at is null and lower(btrim(p.name)) = lower(btrim(r.home_name));
  if v_n <> 1 then
    raise exception '%', case when v_n = 0 then format('No active player called %s in this league.', r.home_name)
                              else format('More than one active player is called %s; rename one first.', r.home_name) end;
  end if;
  select count(*), min(p.id::text)::uuid into v_n, away_player from public.players p
   where p.league_id = r.league_id and p.archived_at is null and lower(btrim(p.name)) = lower(btrim(r.away_name));
  if v_n <> 1 then
    raise exception '%', case when v_n = 0 then format('No active player called %s in this league.', r.away_name)
                              else format('More than one active player is called %s; rename one first.', r.away_name) end;
  end if;
end;
$function$;

-- Checks (and locks) a fixture for an imported result. Returns true when the
-- imported home player is the fixture's player A (scores keep their order).
create function rackstats_private.import_check_fixture(p_league_id uuid, p_home uuid, p_away uuid, p_challenge_id uuid)
 returns boolean
 language plpgsql
 set search_path to ''
as $function$
declare
  c public.challenges%rowtype;
  v_status text;
begin
  select * into c from public.challenges x where x.id = p_challenge_id for update;
  if not found or c.league_id <> p_league_id then
    raise exception 'Fixture not found in this league.';
  end if;
  if not ((c.player_a_id, c.player_b_id) = (p_home, p_away) or (c.player_a_id, c.player_b_id) = (p_away, p_home)) then
    raise exception 'That fixture is between different players.';
  end if;
  v_status := public._norm_status(c.status);
  if v_status in ('cancelled', 'canceled') then
    raise exception 'That fixture has been cancelled.';
  end if;
  if v_status in ('finished', 'completed')
     or exists (select 1 from public.match_result_submissions s where s.challenge_id = c.id
                 and s.status in ('pending_confirmation', 'confirmed', 'disputed', 'approved')) then
    raise exception 'That fixture already has a result awaiting confirmation, under review or approved.';
  end if;
  return c.player_a_id = p_home;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 4. Organiser functions.
-- -----------------------------------------------------------------------------
create function public.organiser_link_imported_result(p_result_id uuid, p_challenge_id uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  x record;
  v_id uuid;
begin
  select * into x from rackstats_private.import_result_for_action(p_result_id);
  if p_challenge_id is null then
    raise exception 'Choose the fixture to link.';
  end if;
  perform rackstats_private.import_check_fixture((x.r).league_id, x.home_player, x.away_player, p_challenge_id);
  insert into public.league_import_result_actions (league_id, result_id, action, challenge_id, actor_user_id)
  values ((x.r).league_id, (x.r).id, 'linked', p_challenge_id, (select auth.uid()))
  returning id into v_id;
  return v_id;
end;
$function$;

-- Sends an imported 1v1 result into the normal workflow. The fixture is, in
-- order: p_challenge_id, the linked fixture, the fixture matched at import;
-- with none, a new past-dated fixture on the imported date (p_race_to
-- required). Returns the new result version (pending_confirmation).
create function public.organiser_submit_imported_result(p_result_id uuid, p_challenge_id uuid default null,
  p_race_to integer default null, p_note text default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  x record;
  r public.league_import_results;
  c public.challenges%rowtype;
  v_fid uuid;
  v_created boolean := false;
  v_same boolean;
  v_home integer;
  v_away integer;
  v_id uuid;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  select * into x from rackstats_private.import_result_for_action(p_result_id);
  r := x.r;
  if v_note is not null and length(v_note) > 500 then
    raise exception 'The note is too long (500 characters at most).';
  end if;
  if p_race_to is not null and p_race_to not between 1 and 99 then
    raise exception 'Race-to must be between 1 and 99.';
  end if;
  v_fid := coalesce(p_challenge_id, (select st.challenge_id from rackstats_private.import_result_state(r.id) st));

  if v_fid is null then
    -- No fixture: create one on the imported date, only when none exists.
    if r.played_on is null then
      raise exception 'This imported result has no date; link it to a fixture instead.';
    end if;
    if r.played_on > current_date then
      raise exception 'This imported result is dated in the future.';
    end if;
    if p_race_to is null then
      raise exception 'Set the race-to value for the new fixture.';
    end if;
    if exists (select 1 from public.challenges c2
                where c2.league_id = r.league_id and c2.match_date::date = r.played_on
                  and ((c2.player_a_id, c2.player_b_id) = (x.home_player, x.away_player)
                    or (c2.player_a_id, c2.player_b_id) = (x.away_player, x.home_player))) then
      raise exception 'A fixture between these players already exists on that date; link it instead.';
    end if;
    insert into public.challenges (league_id, player_a_id, player_b_id, race_to, match_date, status)
    values (r.league_id, x.home_player, x.away_player, p_race_to, (r.played_on + time '12:00') at time zone 'UTC', 'Upcoming')
    returning id into v_fid;
    v_created := true;
  end if;

  v_same := rackstats_private.import_check_fixture(r.league_id, x.home_player, x.away_player, v_fid);
  select * into c from public.challenges where id = v_fid;
  if c.match_date is not null and c.match_date > now() + interval '1 hour' then
    raise exception 'That fixture is scheduled in the future; a historical result cannot be submitted for it.';
  end if;
  if coalesce(c.race_to, 0) < 1 then
    if p_race_to is null then
      raise exception 'Set the race-to value for this fixture before submitting a result.';
    end if;
    if rackstats_private.fixture_has_history('challenge', c.id) then
      raise exception 'This fixture has result history, so its race-to cannot be changed.';
    end if;
    update public.challenges set race_to = p_race_to where id = c.id;
    c.race_to := p_race_to;
  elsif p_race_to is not null and p_race_to <> c.race_to then
    raise exception 'That fixture is race to %.', c.race_to;
  end if;

  v_home := case when v_same then r.home_score else r.away_score end;
  v_away := case when v_same then r.away_score else r.home_score end;
  perform public._check_race(v_home, v_away, c.race_to, 'Imported result');

  insert into public.match_result_submissions (league_id, challenge_id, submitted_by_user_id, submitted_by_player_id,
    home_score, away_score, player_statistics, status, created_via, required_sides)
  values (r.league_id, c.id, v_uid, null, v_home, v_away, '{}', 'pending_confirmation', 'organiser_import', array['home', 'away'])
  returning id into v_id;
  update public.match_result_submissions
     set participant_user_ids = (select coalesce(array_agg(distinct u) filter (where u is not null), '{}')
                                   from unnest(participant_user_ids || public._version_participants(v_id)) as u)
   where id = v_id;

  perform public._result_log(r.league_id, 'challenge', c.id, v_id, 'submitted', v_note,
    public._version_participants(v_id),
    jsonb_build_object('source', 'historical_import', 'import_result_id', r.id, 'import_id', r.import_id,
                       'home_score', v_home, 'away_score', v_away, 'fixture_created', v_created,
                       'imported', jsonb_build_object('home', r.home_name, 'away', r.away_name, 'played_on', r.played_on,
                                                      'home_score', r.home_score, 'away_score', r.away_score)));
  insert into public.league_import_result_actions (league_id, result_id, action, challenge_id, submission_id, reason, actor_user_id)
  values (r.league_id, r.id, 'submitted', c.id, v_id, v_note, v_uid);
  return v_id;
end;
$function$;

create function public.organiser_dismiss_imported_result(p_result_id uuid, p_reason text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  r public.league_import_results;
  v_state text;
  v_reason text;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into r from public.league_import_results x where x.id = p_result_id for update;
  if not found or not public.has_league_role(r.league_id, array['owner', 'organiser']) then
    raise exception 'Imported result not found.';
  end if;
  select st.state into v_state from rackstats_private.import_result_state(r.id) st;
  if v_state not in ('unverified', 'linked', 'returned') then
    raise exception 'Only an imported result that is not in the result workflow can be dismissed.';
  end if;
  v_reason := public._require_reason(p_reason, 10, 'A dismissal');
  if length(v_reason) > 500 then
    raise exception 'The reason is too long (500 characters at most).';
  end if;
  insert into public.league_import_result_actions (league_id, result_id, action, reason, actor_user_id)
  values (r.league_id, r.id, 'dismissed', v_reason, v_uid)
  returning id into v_id;
  return v_id;
end;
$function$;

-- Imported results of a league with their current state (owners and
-- organisers only). No account ids are returned.
create function public.league_imported_results(p_league_id uuid)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to ''
as $function$
begin
  if (select auth.uid()) is null or not public.has_league_role(p_league_id, array['owner', 'organiser']) then
    raise exception 'Only league owners and organisers can view imported results.';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', r.id, 'import_id', r.import_id, 'fixture_type', r.fixture_type,
             'home_name', r.home_name, 'away_name', r.away_name, 'played_on', r.played_on,
             'home_score', r.home_score, 'away_score', r.away_score, 'created_at', r.created_at,
             'imported_challenge_id', r.challenge_id,
             'state', st.state, 'challenge_id', st.challenge_id, 'submission_id', st.submission_id,
             'submission_status', st.submission_status, 'acted_at', st.acted_at, 'reason', st.reason)
           order by r.played_on nulls last, r.created_at, r.id)
      from public.league_import_results r
      cross join lateral rackstats_private.import_result_state(r.id) st
     where r.league_id = p_league_id), '[]'::jsonb);
end;
$function$;

-- Open import versions in a league that the CALLER submitted (ids only), so
-- the app can hide the override that _trg_import_no_self_override would refuse.
-- Owners and organisers of that league only; it never returns anything about
-- another account.
create function public.my_import_submissions(p_league_id uuid)
 returns uuid[]
 language sql
 stable
 security definer
 set search_path to ''
as $function$
  select coalesce(array_agg(s.id order by s.id), '{}')
    from public.match_result_submissions s
   where s.league_id = p_league_id
     and s.created_via = 'organiser_import'
     and s.submitted_by_user_id = (select auth.uid())
     and s.status in ('pending_confirmation', 'confirmed', 'disputed')
     and public.has_league_role(p_league_id, array['owner', 'organiser']);
$function$;

-- -----------------------------------------------------------------------------
-- 5. import_apply: link automatically only when exactly one fixture matches.
--    Identical to 0018 except the two fixture lookups for results.
-- -----------------------------------------------------------------------------
create or replace function public.import_apply(p_league_id uuid, p_kind text, p_source text, p_document_id uuid, p_rows jsonb, p_name text default null)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_hash     text;
  v_prev     public.league_imports;
  v_import   uuid := gen_random_uuid();
  v_row      jsonb;
  v_i        integer := 0;
  v_imported jsonb := '[]';
  v_skipped  jsonb := '[]';
  v_rejected jsonb := '[]';
  v_seen     text[] := '{}';
  v_name     text;
  v_team     text;
  v_team_id  uuid;
  v_home     uuid;
  v_away     uuid;
  v_hname    text;
  v_aname    text;
  v_date     date;
  v_ts       timestamptz;
  v_hs       integer;
  v_as       integer;
  v_comp     uuid;
  v_entries  jsonb := '{}';
  v_eid      uuid;
  v_round    integer;
  v_slot     integer;
  v_last     date;
  v_type     text;
  v_fixture  uuid;
  v_race     integer;
  v_races    integer[] := '{}';
  v_summary  jsonb;
begin
  perform rackstats_private.require_organiser(p_league_id);
  if p_kind not in ('players', 'teams', 'fixtures', 'team_fixtures', 'results') then
    raise exception 'Choose what to import.';
  end if;
  if p_source not in ('csv', 'pdf') then
    raise exception 'Imports come from CSV or PDF files.';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 2000 then
    raise exception 'An import needs between 1 and 2000 rows.';
  end if;
  if length(p_rows::text) > 2000000 then
    raise exception 'The import is too large.';
  end if;
  if p_document_id is not null and not exists (select 1 from public.league_documents d where d.id = p_document_id and d.league_id = p_league_id) then
    raise exception 'The source document was not found in this league.';
  end if;

  -- The same rows imported again: return the first summary, change nothing.
  v_hash := md5(p_kind || ':' || p_rows::text);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.import:' || p_league_id::text || ':' || v_hash, 0));
  select * into v_prev from public.league_imports where league_id = p_league_id and kind = p_kind and rows_hash = v_hash;
  if found then
    return v_prev.summary || jsonb_build_object('duplicate', true, 'import_id', v_prev.id);
  end if;

  if p_kind in ('fixtures', 'team_fixtures') then
    v_type := case when p_kind = 'fixtures' then 'player' else 'team' end;
    insert into public.competitions (league_id, name, format, participant_type, settings, created_by)
    values (p_league_id, left(coalesce(rackstats_private.clean_name(p_name), 'Imported schedule ' || to_char(now(), 'YYYY-MM-DD HH24:MI')), 80),
            'imported', v_type, jsonb_build_object('importId', v_import), (select auth.uid()))
    returning id into v_comp;
    v_round := 0;
  end if;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_i := v_i + 1;
    if jsonb_typeof(v_row) is distinct from 'object' then
      v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'Not a valid row.');
      continue;
    end if;

    if p_kind in ('players', 'teams') then
      v_name := rackstats_private.clean_name(v_row ->> 'name');
      if v_name is null then
        v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'Name is missing, too long, or starts with = + - @.');
        continue;
      end if;
      if lower(v_name) = any (v_seen) then
        v_skipped := v_skipped || jsonb_build_object('row', v_i, 'name', v_name, 'reason', 'Listed twice in this file.');
        continue;
      end if;
      v_seen := v_seen || lower(v_name);
      if p_kind = 'players' then
        if exists (select 1 from public.players p where p.league_id = p_league_id and lower(btrim(p.name)) = lower(v_name)) then
          v_skipped := v_skipped || jsonb_build_object('row', v_i, 'name', v_name, 'reason', 'Already in this league.');
          continue;
        end if;
        v_team_id := null;
        v_team := nullif(btrim(coalesce(v_row ->> 'team', '')), '');
        if v_team is not null then
          select t.id into v_team_id from public.teams t where t.league_id = p_league_id and lower(btrim(t.name)) = lower(v_team);
          if v_team_id is null then
            v_rejected := v_rejected || jsonb_build_object('row', v_i, 'name', v_name, 'reason', 'Team not found in this league.');
            continue;
          end if;
        end if;
        insert into public.players (league_id, name, team_id) values (p_league_id, v_name, v_team_id);
      else
        if exists (select 1 from public.teams t where t.league_id = p_league_id and lower(btrim(t.name)) = lower(v_name)) then
          v_skipped := v_skipped || jsonb_build_object('row', v_i, 'name', v_name, 'reason', 'Already in this league.');
          continue;
        end if;
        insert into public.teams (league_id, name) values (p_league_id, v_name);
      end if;
      v_imported := v_imported || jsonb_build_object('row', v_i, 'name', v_name);
      continue;
    end if;

    -- Fixtures and results: two participants of this league, by name.
    v_hname := rackstats_private.clean_name(v_row ->> 'home');
    v_aname := rackstats_private.clean_name(v_row ->> 'away');
    if v_hname is null or v_aname is null then
      v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'Both sides need a valid name.');
      continue;
    end if;
    if p_kind in ('fixtures') or (p_kind = 'results' and coalesce(v_row ->> 'type', 'player') <> 'team') then
      select p.id into v_home from public.players p where p.league_id = p_league_id and p.archived_at is null and lower(btrim(p.name)) = lower(v_hname) limit 1;
      select p.id into v_away from public.players p where p.league_id = p_league_id and p.archived_at is null and lower(btrim(p.name)) = lower(v_aname) limit 1;
    else
      select t.id into v_home from public.teams t where t.league_id = p_league_id and lower(btrim(t.name)) = lower(v_hname) limit 1;
      select t.id into v_away from public.teams t where t.league_id = p_league_id and lower(btrim(t.name)) = lower(v_aname) limit 1;
    end if;
    if v_home is null or v_away is null then
      v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', format('Not found in this league: %s.', concat_ws(', ', case when v_home is null then v_hname end, case when v_away is null then v_aname end)));
      continue;
    end if;
    if v_home = v_away then
      v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'A side cannot play itself.');
      continue;
    end if;
    begin
      v_ts := nullif(btrim(coalesce(v_row ->> 'date', '')), '')::timestamptz;
    exception when others then
      v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'The date is not valid.');
      continue;
    end;
    if v_ts is not null and (v_ts < '2000-01-01' or v_ts > now() + interval '5 years') then
      v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'The date is out of range.');
      continue;
    end if;
    v_date := v_ts::date;

    if p_kind = 'results' then
      begin
        v_hs := (v_row ->> 'home_score')::integer;
        v_as := (v_row ->> 'away_score')::integer;
      exception when others then
        v_hs := null;
      end;
      if v_hs is null or v_as is null or v_hs not between 0 and 99 or v_as not between 0 and 99 then
        v_rejected := v_rejected || jsonb_build_object('row', v_i, 'reason', 'Scores must be whole numbers from 0 to 99.');
        continue;
      end if;
      if (least(v_home::text, v_away::text) || greatest(v_home::text, v_away::text) || coalesce(v_date::text, '')) = any (v_seen) then
        v_skipped := v_skipped || jsonb_build_object('row', v_i, 'reason', 'Listed twice in this file.');
        continue;
      end if;
      v_seen := v_seen || (least(v_home::text, v_away::text) || greatest(v_home::text, v_away::text) || coalesce(v_date::text, ''));
      -- Link to the matching fixture only when there is exactly one (never changed).
      v_fixture := null;
      if coalesce(v_row ->> 'type', 'player') <> 'team' then
        select case when count(*) = 1 then (array_agg(c.id))[1] end into v_fixture from public.challenges c
         where c.league_id = p_league_id and ((c.player_a_id, c.player_b_id) = (v_home, v_away) or (c.player_a_id, c.player_b_id) = (v_away, v_home))
           and (v_date is null or c.match_date::date = v_date);
        insert into public.league_import_results (league_id, import_id, fixture_type, challenge_id, home_name, away_name, played_on, home_score, away_score)
        values (p_league_id, v_import, 'challenge', v_fixture, v_hname, v_aname, v_date, v_hs, v_as);
      else
        select case when count(*) = 1 then (array_agg(m.id))[1] end into v_fixture from public.matches m
         where m.league_id = p_league_id and ((m.home_team_id, m.away_team_id) = (v_home, v_away) or (m.home_team_id, m.away_team_id) = (v_away, v_home))
           and (v_date is null or m.match_date::date = v_date);
        insert into public.league_import_results (league_id, import_id, fixture_type, match_id, home_name, away_name, played_on, home_score, away_score)
        values (p_league_id, v_import, 'match', v_fixture, v_hname, v_aname, v_date, v_hs, v_as);
      end if;
      v_imported := v_imported || jsonb_build_object('row', v_i, 'name', v_hname || ' v ' || v_aname, 'unverified', true, 'matched_fixture', v_fixture is not null);
      continue;
    end if;

    -- fixtures / team_fixtures → the draft competition.
    if (least(v_home::text, v_away::text) || greatest(v_home::text, v_away::text) || coalesce(v_ts::text, '')) = any (v_seen) then
      v_skipped := v_skipped || jsonb_build_object('row', v_i, 'reason', 'Listed twice in this file.');
      continue;
    end if;
    if v_ts is not null and (
         (p_kind = 'fixtures' and exists (select 1 from public.challenges c where c.league_id = p_league_id and c.match_date::date = v_date
            and ((c.player_a_id, c.player_b_id) = (v_home, v_away) or (c.player_a_id, c.player_b_id) = (v_away, v_home))))
      or (p_kind = 'team_fixtures' and exists (select 1 from public.matches m where m.league_id = p_league_id and m.match_date::date = v_date
            and ((m.home_team_id, m.away_team_id) = (v_home, v_away) or (m.home_team_id, m.away_team_id) = (v_away, v_home))))) then
      v_skipped := v_skipped || jsonb_build_object('row', v_i, 'reason', 'Already scheduled on that day.');
      continue;
    end if;
    v_seen := v_seen || (least(v_home::text, v_away::text) || greatest(v_home::text, v_away::text) || coalesce(v_ts::text, ''));
    begin
      v_race := nullif(btrim(coalesce(v_row ->> 'race_to', '')), '')::integer;
    exception when others then
      v_race := null;
    end;
    if v_race is not null and v_race between 1 and 99 then v_races := v_races || v_race; end if;
    foreach v_eid in array array[v_home, v_away] loop
      if not (v_entries ? v_eid::text) then
        insert into public.competition_entries (competition_id, player_id, team_id, seed)
        values (v_comp, case when v_type = 'player' then v_eid end, case when v_type = 'team' then v_eid end,
                (select count(*) from jsonb_object_keys(v_entries)) + 1)
        returning id into v_fixture;
        v_entries := v_entries || jsonb_build_object(v_eid::text, v_fixture);
      end if;
    end loop;
    if v_round = 0 or v_date is distinct from v_last then
      v_round := v_round + 1;
      v_slot := 0;
      v_last := v_date;
    end if;
    v_slot := v_slot + 1;
    insert into public.competition_matches (competition_id, stage, round_no, slot_no, home_entry_id, away_entry_id, scheduled_at, table_number, state)
    values (v_comp, 'league', least(v_round, 500), least(v_slot, 1000), (v_entries ->> v_home::text)::uuid, (v_entries ->> v_away::text)::uuid, v_ts,
            left(nullif(btrim(regexp_replace(coalesce(v_row ->> 'table', ''), '[[:cntrl:]]', '', 'g')), ''), 10), 'draft');
    v_imported := v_imported || jsonb_build_object('row', v_i, 'name', v_hname || ' v ' || v_aname);
  end loop;

  if v_comp is not null then
    if jsonb_array_length(v_imported) = 0 then
      delete from public.competitions where id = v_comp;
      v_comp := null;
    else
      update public.competitions
         set settings = settings || case when cardinality(v_races) > 0
                                         then jsonb_build_object('raceTo', (select mode() within group (order by r) from unnest(v_races) r))
                                         else '{}'::jsonb end
       where id = v_comp;
      perform rackstats_private.competition_log(p_league_id, v_comp, 'draft_imported', jsonb_build_object('import_id', v_import, 'matches', jsonb_array_length(v_imported)));
    end if;
  end if;

  v_summary := jsonb_build_object('kind', p_kind, 'rows', v_i, 'imported', v_imported, 'skipped', v_skipped, 'rejected', v_rejected,
                                  'competition_id', v_comp);
  insert into public.league_imports (id, league_id, kind, source, document_id, rows_hash, summary, created_by)
  values (v_import, p_league_id, p_kind, p_source, p_document_id, v_hash, v_summary, (select auth.uid()));
  return v_summary || jsonb_build_object('duplicate', false, 'import_id', v_import);
end;
$function$;

-- -----------------------------------------------------------------------------
-- 6. Privileges
-- -----------------------------------------------------------------------------
revoke all on function public._league_import_actions_immutable(), public._trg_import_no_self_override(),
  rackstats_private.import_result_state(uuid), rackstats_private.import_result_for_action(uuid),
  rackstats_private.import_check_fixture(uuid, uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.organiser_link_imported_result(uuid, uuid),
  public.organiser_submit_imported_result(uuid, uuid, integer, text),
  public.organiser_dismiss_imported_result(uuid, text), public.league_imported_results(uuid),
  public.my_import_submissions(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.organiser_link_imported_result(uuid, uuid),
  public.organiser_submit_imported_result(uuid, uuid, integer, text),
  public.organiser_dismiss_imported_result(uuid, text), public.league_imported_results(uuid),
  public.my_import_submissions(uuid)
  to authenticated;

do $check$
begin
  if has_table_privilege('anon', 'public.league_import_result_actions', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     or has_table_privilege('authenticated', 'public.league_import_result_actions', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     or has_table_privilege('service_role', 'public.league_import_result_actions', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     or not has_table_privilege('service_role', 'public.league_import_result_actions', 'SELECT') then
    raise exception 'ABORTED: self-check failed (league_import_result_actions privileges). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_trigger where tgrelid = 'public.league_import_result_actions'::regclass and not tgisinternal) <> 2 then
    raise exception 'ABORTED: self-check failed (append-only triggers). Nothing was changed.';
  end if;
  if has_table_privilege('service_role', 'public.league_imports', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     or has_table_privilege('service_role', 'public.league_import_results', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     or not has_table_privilege('service_role', 'public.league_import_results', 'SELECT')
     or (select count(*) from pg_catalog.pg_trigger where tgname in ('league_imports_no_truncate', 'league_import_results_no_truncate')) <> 2 then
    raise exception 'ABORTED: self-check failed (import history protection). Nothing was changed.';
  end if;
  if not exists (select 1 from pg_catalog.pg_trigger where tgrelid = 'public.match_result_submissions'::regclass
                  and tgname = 'match_result_submissions_import_no_self_override' and tgenabled = 'O') then
    raise exception 'ABORTED: self-check failed (self-override trigger). Nothing was changed.';
  end if;
  if has_function_privilege('anon', 'public.organiser_submit_imported_result(uuid,uuid,integer,text)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.my_import_submissions(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.my_import_submissions(uuid)', 'EXECUTE')
     or has_function_privilege('service_role', 'public.my_import_submissions(uuid)', 'EXECUTE')
     or has_function_privilege('public', 'public.my_import_submissions(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'rackstats_private.import_result_for_action(uuid)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.import_apply(uuid,text,text,uuid,jsonb,text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.import_apply(uuid,text,text,uuid,jsonb,text)', 'EXECUTE') then
    raise exception 'ABORTED: self-check failed (function privileges). Nothing was changed.';
  end if;
end
$check$;

commit;
