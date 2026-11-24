-- =============================================================================
-- RackStats — 0002_results_schema.sql            (approved plan: v4, Step 1)
-- =============================================================================
-- PURPOSE
--   Schema for the match-result workflow: versioned result submissions, team
--   games, per-player per-game stats lines, opponent responses, opening stats
--   and an append-only audit log. Tables, columns, constraints, indexes, the
--   result_player_lines view, RLS (enabled, NO new policies yet) and grants.
--
--   * No functions except the audit-log immutability trigger function.
--   * No triggers except the audit-log immutability triggers.
--   * Read policies are created in 0004, once their helper functions exist.
--     Until then the new tables return no rows to API roles; the baseline
--     match_result_submissions policy stays in place.
--
-- PREREQUISITES: 0000_baseline.sql and 0001 applied; no result submissions;
--   no challenge with race_to <= 0; no fixture against itself.
--
-- ROLLBACK: supabase/rollback/0002_down.sql (after 0004_down and 0003_down).
--
-- RUN IT WHOLE. Single transaction: if anything fails, nothing is applied.
-- =============================================================================

begin;

do $guard$
declare
  v_n integer;
begin
  -- Not already applied (checked first: 0002 itself removes baseline indexes) -
  if to_regclass('public.match_result_games') is not null
     or to_regclass('public.match_result_player_stats') is not null
     or to_regclass('public.match_result_responses') is not null
     or to_regclass('public.player_opening_stats') is not null
     or to_regclass('public.result_audit_log') is not null
     or to_regclass('public.result_player_lines') is not null
     or exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'players' and column_name = 'archived_at') then
    raise exception 'ABORTED: migration 0002 has already been applied. Nothing was changed.';
  end if;

  -- Prerequisites ------------------------------------------------------------
  if to_regclass('public.match_result_submissions') is null
     or to_regprocedure('public.has_league_role(uuid, text[])') is null
     or to_regprocedure('public.is_league_member(uuid)') is null
     or to_regclass('public.match_result_submissions_challenge_unique') is null
     or to_regclass('public.match_result_submissions_match_unique') is null then
    raise exception 'ABORTED: the RackStats baseline (0000) is not in place. Nothing was changed.';
  end if;
  if not exists (select 1 from pg_catalog.pg_policies
                  where schemaname = 'public' and tablename = 'league_members'
                    and policyname = 'Organisers can view league members') then
    raise exception 'ABORTED: migration 0001 has not been applied. Nothing was changed.';
  end if;

  -- Data preconditions ---------------------------------------------------------
  select count(*) into v_n from public.match_result_submissions;
  if v_n > 0 then
    raise exception 'ABORTED: % result submission(s) already exist; this migration expects none. Nothing was changed.', v_n;
  end if;
  select count(*) into v_n from public.challenges where race_to is not null and race_to <= 0;
  if v_n > 0 then
    raise exception 'ABORTED: % challenge(s) have race_to <= 0. Set a valid race-to first. Nothing was changed.', v_n;
  end if;
  select count(*) into v_n from public.challenges where player_a_id = player_b_id;
  if v_n > 0 then
    raise exception 'ABORTED: % challenge(s) have the same player on both sides. Nothing was changed.', v_n;
  end if;
  select count(*) into v_n from public.matches where home_team_id = away_team_id;
  if v_n > 0 then
    raise exception 'ABORTED: % team fixture(s) have the same team on both sides. Nothing was changed.', v_n;
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. FIXTURES
-- -----------------------------------------------------------------------------
-- race_to default 0 made every approval fail (baseline KNOWN ISSUE). No default
-- now: NULL means "not set", and results cannot be submitted until it is set.
alter table public.challenges alter column race_to drop default;
alter table public.challenges
  add constraint challenges_race_to_positive   check (race_to is null or race_to > 0),
  add constraint challenges_distinct_players   check (player_a_id is null or player_b_id is null or player_a_id <> player_b_id);

-- Team fixtures: race_to applies to EACH individual game (D2).
alter table public.matches
  add column race_to     integer,
  add column games_count integer;
alter table public.matches
  add constraint matches_race_to_positive     check (race_to is null or race_to > 0),
  add constraint matches_games_count_positive check (games_count is null or games_count > 0),
  add constraint matches_distinct_teams       check (home_team_id is null or away_team_id is null or home_team_id <> away_team_id);

-- -----------------------------------------------------------------------------
-- 2. PLAYERS: archiving (D13) and a league-scoped key for composite FKs
-- -----------------------------------------------------------------------------
alter table public.players
  add column archived_at    timestamptz,
  add column archived_by    uuid references auth.users(id),
  add column archive_reason text;
alter table public.players
  add constraint players_archive_consistent check (
    (archived_at is null) = (archived_by is null) and (archived_at is null) = (archive_reason is null)),
  add constraint players_id_league_key unique (id, league_id);

-- -----------------------------------------------------------------------------
-- 3. RESULT VERSIONS (existing table, extended)
-- -----------------------------------------------------------------------------
-- Column meaning for 1v1 challenges: home = player A, away = player B.
-- Legacy columns kept but unused: player_statistics (must be '{}'),
-- opponent_response / opponent_responded_by / opponent_responded_at,
-- organiser_notes. Responses live in match_result_responses.
alter table public.match_result_submissions
  add column supersedes_id        uuid,
  add column created_via          text   not null default 'player',
  add column required_sides       text[] not null,
  add column participant_user_ids uuid[] not null default '{}',
  add column override_reason      text,
  add column review_reason        text,
  add column reversed_by          uuid references auth.users(id),
  add column reversed_at          timestamptz,
  add column reversal_reason      text,
  add column fixture_before       jsonb;
alter table public.match_result_submissions alter column submitted_by_player_id drop not null;

alter table public.match_result_submissions drop constraint match_result_submissions_status_check;
alter table public.match_result_submissions
  add constraint match_result_submissions_status_check check (status = any (array[
    'pending_confirmation', 'confirmed', 'disputed', 'approved',
    'rejected', 'withdrawn', 'superseded', 'reversed']::text[])),
  -- NO ACTION (not RESTRICT): several versions deleted in one statement pass.
  add constraint mrs_supersedes_id_fkey foreign key (supersedes_id) references public.match_result_submissions(id),
  add constraint mrs_created_via_check check (created_via in ('player', 'organiser_correction')),
  add constraint mrs_player_submitter_check check (created_via <> 'player' or submitted_by_player_id is not null),
  add constraint mrs_correction_supersedes_check check (created_via <> 'organiser_correction' or supersedes_id is not null),
  add constraint mrs_required_sides_check check (
    required_sides <@ array['home', 'away']::text[] and cardinality(required_sides) between 1 and 2),
  add constraint mrs_player_statistics_unused check (player_statistics = '{}'::jsonb),
  add constraint mrs_rejection_reason_check check (status <> 'rejected' or review_reason is not null),
  add constraint mrs_reversal_check check (
    (status = 'reversed') = (reversed_at is not null and reversed_by is not null and reversal_reason is not null)),
  add constraint mrs_id_league_key unique (id, league_id);

-- One open version and one approved version per fixture (a pending correction
-- may coexist with the approved result it would replace).
drop index public.match_result_submissions_challenge_unique;
drop index public.match_result_submissions_match_unique;
create unique index mrs_one_open_per_challenge on public.match_result_submissions (challenge_id)
  where challenge_id is not null and status in ('pending_confirmation', 'confirmed', 'disputed');
create unique index mrs_one_approved_per_challenge on public.match_result_submissions (challenge_id)
  where challenge_id is not null and status = 'approved';
create unique index mrs_one_open_per_match on public.match_result_submissions (match_id)
  where match_id is not null and status in ('pending_confirmation', 'confirmed', 'disputed');
create unique index mrs_one_approved_per_match on public.match_result_submissions (match_id)
  where match_id is not null and status = 'approved';
create index mrs_supersedes_idx on public.match_result_submissions (supersedes_id);

-- -----------------------------------------------------------------------------
-- 4. TEAM GAMES (one row per individual game in a team fixture version)
-- -----------------------------------------------------------------------------
create table public.match_result_games (
  id             uuid    not null default gen_random_uuid(),
  submission_id  uuid    not null,
  league_id      uuid    not null,
  game_no        integer not null,
  home_player_id uuid    not null,
  away_player_id uuid    not null,
  home_frames    integer not null,
  away_frames    integer not null,
  constraint match_result_games_pkey primary key (id),
  constraint mrg_game_no_positive  check (game_no > 0),
  constraint mrg_frames_non_negative check (home_frames >= 0 and away_frames >= 0),
  constraint mrg_distinct_players  check (home_player_id <> away_player_id),
  constraint mrg_no_draw           check (home_frames <> away_frames),
  constraint mrg_submission_game_key unique (submission_id, game_no),
  constraint mrg_submission_fkey foreign key (submission_id, league_id)
    references public.match_result_submissions(id, league_id) on delete cascade,
  constraint mrg_league_fkey foreign key (league_id) references public.leagues(id),
  constraint mrg_home_player_fkey foreign key (home_player_id, league_id) references public.players(id, league_id),
  constraint mrg_away_player_fkey foreign key (away_player_id, league_id) references public.players(id, league_id)
);
create index mrg_home_player_idx on public.match_result_games (home_player_id);
create index mrg_away_player_idx on public.match_result_games (away_player_id);

-- -----------------------------------------------------------------------------
-- 5. STATS LINES (one per player per game; game_no NULL for a 1v1) — D9, D12
-- -----------------------------------------------------------------------------
-- A missing line means "not recorded" (counts as 0). Cross-checks that need
-- frames won/played are enforced by the functions.
create table public.match_result_player_stats (
  id                 uuid        not null default gen_random_uuid(),
  submission_id      uuid        not null,
  league_id          uuid        not null,
  player_id          uuid        not null,
  game_no            integer,
  golden_breaks      integer     not null default 0,
  run_out_bnf        integer     not null default 0,
  dry_breaks         integer     not null default 0,
  successful_breaks  integer     not null default 0,
  pots_made          integer     not null default 0,
  shots_taken        integer     not null default 0,
  entered_by_user_id uuid        not null,
  entered_by_role    text        not null,
  entered_at         timestamptz not null default now(),
  constraint match_result_player_stats_pkey primary key (id),
  constraint mrps_game_no_positive check (game_no is null or game_no > 0),
  constraint mrps_non_negative check (golden_breaks >= 0 and run_out_bnf >= 0 and dry_breaks >= 0
    and successful_breaks >= 0 and pots_made >= 0 and shots_taken >= 0),
  constraint mrps_pots_le_shots check (pots_made <= shots_taken),
  constraint mrps_specials_le_successful check (golden_breaks + run_out_bnf <= successful_breaks),
  constraint mrps_entered_by_role_check check (entered_by_role in ('player', 'organiser')),
  constraint mrps_submission_fkey foreign key (submission_id, league_id)
    references public.match_result_submissions(id, league_id) on delete cascade,
  constraint mrps_game_fkey foreign key (submission_id, game_no)
    references public.match_result_games(submission_id, game_no) on delete cascade,
  constraint mrps_league_fkey foreign key (league_id) references public.leagues(id),
  constraint mrps_player_fkey foreign key (player_id, league_id) references public.players(id, league_id),
  constraint mrps_entered_by_fkey foreign key (entered_by_user_id) references auth.users(id)
);
create unique index mrps_one_line_per_player_game
  on public.match_result_player_stats (submission_id, player_id, coalesce(game_no, 0));
create index mrps_player_idx on public.match_result_player_stats (player_id);

-- -----------------------------------------------------------------------------
-- 6. RESPONSES (one per required side; final)
-- -----------------------------------------------------------------------------
create table public.match_result_responses (
  id                   uuid        not null default gen_random_uuid(),
  submission_id        uuid        not null,
  league_id            uuid        not null,
  side                 text        not null,
  response             text        not null,
  responded_by_user_id uuid        not null,
  responded_player_id  uuid        not null,
  reason               text,
  responded_at         timestamptz not null default now(),
  constraint match_result_responses_pkey primary key (id),
  constraint mrr_side_check     check (side in ('home', 'away')),
  constraint mrr_response_check check (response in ('confirmed', 'disputed')),
  constraint mrr_dispute_reason check (response <> 'disputed' or length(btrim(coalesce(reason, ''))) >= 3),
  constraint mrr_one_per_side unique (submission_id, side),
  constraint mrr_submission_fkey foreign key (submission_id, league_id)
    references public.match_result_submissions(id, league_id) on delete cascade,
  constraint mrr_league_fkey foreign key (league_id) references public.leagues(id),
  constraint mrr_player_fkey foreign key (responded_player_id, league_id) references public.players(id, league_id),
  constraint mrr_user_fkey foreign key (responded_by_user_id) references auth.users(id)
);
create index mrr_player_idx on public.match_result_responses (responded_player_id);

-- -----------------------------------------------------------------------------
-- 7. OPENING STATS (starting balance; official total = opening + approved)
-- -----------------------------------------------------------------------------
create table public.player_opening_stats (
  player_id         uuid        not null,
  played            integer     not null default 0,
  wins              integer     not null default 0,
  losses            integer     not null default 0,
  frames_won        integer     not null default 0,
  frames_lost       integer     not null default 0,
  golden_breaks     integer     not null default 0,
  run_out_bnf       integer     not null default 0,
  dry_breaks        integer     not null default 0,
  successful_breaks integer     not null default 0,
  pots_made         integer     not null default 0,
  shots_taken       integer     not null default 0,
  form              jsonb       not null default '[]'::jsonb,
  captured_at       timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint player_opening_stats_pkey primary key (player_id),
  constraint pos_non_negative check (played >= 0 and wins >= 0 and losses >= 0 and frames_won >= 0
    and frames_lost >= 0 and golden_breaks >= 0 and run_out_bnf >= 0 and dry_breaks >= 0
    and successful_breaks >= 0 and pots_made >= 0 and shots_taken >= 0),
  constraint pos_form_array check (jsonb_typeof(form) = 'array'),
  constraint pos_player_fkey foreign key (player_id) references public.players(id) on delete cascade
);

-- -----------------------------------------------------------------------------
-- 8. AUDIT LOG (append-only; NO foreign keys so it survives every deletion)
-- -----------------------------------------------------------------------------
create table public.result_audit_log (
  id                   bigint      generated always as identity,
  league_id            uuid        not null,
  fixture_type         text,
  fixture_id           uuid,
  submission_id        uuid,
  action               text        not null,
  actor_user_id        uuid,
  actor_role           text        not null,
  reason               text,
  participant_user_ids uuid[]      not null default '{}',
  details              jsonb       not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  constraint result_audit_log_pkey primary key (id),
  constraint ral_fixture_check check ((fixture_type is null) = (fixture_id is null)
    and (fixture_type is null or fixture_type in ('challenge', 'match'))),
  constraint ral_action_check check (action in (
    'submitted', 'stats_entered', 'confirmed', 'disputed', 'withdrawn',
    'approved', 'approved_override', 'rejected', 'correction_proposed', 'superseded', 'reversed',
    'opening_stats_initialised', 'opening_stats_changed',
    'player_archived', 'player_restored', 'player_deleted',
    'submission_deleted', 'league_deleted')),
  constraint ral_actor_role_check check (actor_role in ('owner', 'organiser', 'player', 'non_member', 'system'))
);
create index result_audit_log_league_idx       on public.result_audit_log (league_id, created_at);
create index result_audit_log_submission_idx   on public.result_audit_log (submission_id);
create index result_audit_log_participants_idx on public.result_audit_log using gin (participant_user_ids);

-- Immutability: applies to EVERY role, including the owner.
create function public._result_audit_log_immutable()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  raise exception 'result_audit_log is append-only: % is not allowed.', tg_op;
end;
$function$;
revoke all on function public._result_audit_log_immutable() from public, anon, authenticated, service_role;

create trigger result_audit_log_no_update_delete
  before update or delete on public.result_audit_log
  for each row execute function public._result_audit_log_immutable();
create trigger result_audit_log_no_truncate
  before truncate on public.result_audit_log
  for each statement execute function public._result_audit_log_immutable();

-- -----------------------------------------------------------------------------
-- 9. VIEW: one row per player per approved game (1v1 = one game)
-- -----------------------------------------------------------------------------
-- security_invoker: the caller's own RLS applies to every underlying table.
create view public.result_player_lines with (security_invoker = true) as
with approved as (
  select s.id, s.league_id, s.challenge_id, s.match_id, s.home_score, s.away_score, s.organiser_reviewed_at
    from public.match_result_submissions s
   where s.status = 'approved'
), lines as (
  select a.id as submission_id, a.league_id, 'challenge'::text as fixture_type, a.challenge_id as fixture_id,
         c.match_date as fixture_date, a.organiser_reviewed_at as approved_at, null::integer as game_no,
         x.player_id, x.side, x.frames_won, x.frames_lost
    from approved a
    join public.challenges c on c.id = a.challenge_id
    cross join lateral (values
      (c.player_a_id, 'home'::text, a.home_score, a.away_score),
      (c.player_b_id, 'away'::text, a.away_score, a.home_score)) as x(player_id, side, frames_won, frames_lost)
  union all
  select a.id, a.league_id, 'match'::text, a.match_id,
         m.match_date, a.organiser_reviewed_at, g.game_no,
         x.player_id, x.side, x.frames_won, x.frames_lost
    from approved a
    join public.matches m on m.id = a.match_id
    join public.match_result_games g on g.submission_id = a.id
    cross join lateral (values
      (g.home_player_id, 'home'::text, g.home_frames, g.away_frames),
      (g.away_player_id, 'away'::text, g.away_frames, g.home_frames)) as x(player_id, side, frames_won, frames_lost)
)
select l.submission_id, l.league_id, l.fixture_type, l.fixture_id, l.fixture_date, l.approved_at, l.game_no,
       l.player_id, l.side, (l.frames_won > l.frames_lost) as won, l.frames_won, l.frames_lost,
       (st.id is not null) as stats_recorded,
       coalesce(st.golden_breaks, 0)     as golden_breaks,
       coalesce(st.run_out_bnf, 0)       as run_out_bnf,
       coalesce(st.dry_breaks, 0)        as dry_breaks,
       coalesce(st.successful_breaks, 0) as successful_breaks,
       coalesce(st.pots_made, 0)         as pots_made,
       coalesce(st.shots_taken, 0)       as shots_taken
  from lines l
  left join public.match_result_player_stats st
    on st.submission_id = l.submission_id
   and st.player_id = l.player_id
   and st.game_no is not distinct from l.game_no;

-- -----------------------------------------------------------------------------
-- 10. ROW LEVEL SECURITY (policies are created in 0004)
-- -----------------------------------------------------------------------------
alter table public.match_result_games        enable row level security;
alter table public.match_result_player_stats enable row level security;
alter table public.match_result_responses    enable row level security;
alter table public.player_opening_stats      enable row level security;
alter table public.result_audit_log          enable row level security;

-- -----------------------------------------------------------------------------
-- 11. GRANTS (Supabase grants ALL on new public tables/views by default)
-- -----------------------------------------------------------------------------
revoke all on table
  public.match_result_games, public.match_result_player_stats, public.match_result_responses,
  public.player_opening_stats, public.result_audit_log, public.result_player_lines
from public, anon, authenticated, service_role;
grant select on table
  public.match_result_games, public.match_result_player_stats, public.match_result_responses,
  public.player_opening_stats, public.result_audit_log, public.result_player_lines
to authenticated, service_role;

-- Result versions are written only by the result functions.
revoke insert, update, delete, truncate on table public.match_result_submissions from service_role;

commit;
