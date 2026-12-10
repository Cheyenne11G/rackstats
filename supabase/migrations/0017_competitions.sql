-- =============================================================================
-- RackStats — 0017_competitions.sql   (fixture generator: competitions)
-- =============================================================================
-- PURPOSE
--   Round-robin, knockout and group → knockout competitions built ON the
--   existing fixtures. A competition records rounds, groups and bracket slots;
--   each playable slot is an ordinary public.challenges (1v1) or public.matches
--   (team) row, so results go through the existing submit / confirm / dispute /
--   approve / correct / reverse workflow unchanged and standings stay official.
--
--   * Drafts (status 'draft') create NO fixtures. They can be saved, edited,
--     regenerated and deleted freely (competition_save_draft /
--     competition_delete_draft), with an optimistic version check.
--   * competition_publish creates the fixtures once (version check + row lock,
--     so a retry cannot publish twice). Published competitions are never
--     overwritten by the generator.
--   * Progression: a knockout winner goes through ONLY when the fixture becomes
--     Finished, which the existing fixture guard allows only through result
--     approval. A trigger then fills the next round and creates its fixture.
--     Pending, confirmed, disputed or rejected results never progress anyone.
--     If an approved result is reversed or corrected to another winner, the
--     progression is undone — refused if a later round already has a result.
--     A drawn knockout fixture is marked 'tied' until an organiser picks the
--     winner with a reason (competition_resolve_tie, audited).
--   * Groups → knockout: competition_set_group_qualifiers takes the organiser's
--     final group tables once every group fixture is official, checks them
--     against the official results and the competition's tie-break rules (wins,
--     then frame difference / frames won in the chosen order; head-to-head and
--     remaining ties need a written note), then fills the bracket.
--   * Fixtures of a competition keep their players: the guard refuses manual
--     changes of players/teams/league (date, venue and table stay editable).
--
-- SECURITY: every write is a SECURITY DEFINER function that checks the caller
--   is the league's owner or an organiser. League members can READ
--   competitions (as they can read fixtures); account ids are not readable.
--   Audit: public.competition_events (append-only), read through
--   competition_history (organisers only, no account ids).
--
-- NOT CHANGED: existing tables' columns, policies and grants; the results
--   workflow functions; prices and allowances.
-- ENVIRONMENTS: Staging first. Requires 0002–0004 (results workflow).
-- ROLLBACK: supabase/rollback/0017_down.sql (refuses once a competition is
--   published). RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regprocedure('rackstats_private.fixture_has_history(text,uuid)') is null
     or to_regprocedure('public._trg_fixture_guard()') is null then
    raise exception 'ABORTED: the results workflow (0002–0004) is not applied. Nothing was changed.';
  end if;
  if to_regclass('public.competitions') is not null then
    raise exception 'ABORTED: public.competitions already exists. Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
create table public.competitions (
  id               uuid primary key default gen_random_uuid(),
  league_id        uuid not null references public.leagues(id) on delete cascade,
  name             text not null,
  format           text not null,
  participant_type text not null,
  status           text not null default 'draft',
  settings         jsonb not null default '{}',
  version          integer not null default 1,
  created_by       uuid references auth.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  published_at     timestamptz,
  published_by     uuid references auth.users(id) on delete set null,
  constraint competitions_name_check check (length(btrim(name)) between 1 and 80),
  constraint competitions_format_check check (format in ('round_robin', 'knockout', 'group_knockout', 'imported')),
  constraint competitions_participant_type_check check (participant_type in ('player', 'team')),
  constraint competitions_status_check check (status in ('draft', 'published', 'completed')),
  constraint competitions_settings_check check (jsonb_typeof(settings) = 'object' and length(settings::text) <= 8000)
);
create index competitions_league_idx on public.competitions (league_id, created_at);

create table public.competition_entries (
  id             uuid primary key default gen_random_uuid(),
  competition_id uuid not null references public.competitions(id) on delete cascade,
  player_id      uuid references public.players(id),
  team_id        uuid references public.teams(id),
  seed           integer not null,
  group_no       integer,
  constraint competition_entries_one_participant check (num_nonnulls(player_id, team_id) = 1),
  constraint competition_entries_seed_check check (seed >= 1),
  constraint competition_entries_group_check check (group_no is null or group_no between 1 and 16),
  constraint competition_entries_player_key unique (competition_id, player_id),
  constraint competition_entries_team_key unique (competition_id, team_id)
);

create table public.competition_matches (
  id              uuid primary key default gen_random_uuid(),
  competition_id  uuid not null references public.competitions(id) on delete cascade,
  stage           text not null,
  group_no        integer,
  round_no        integer not null,
  slot_no         integer not null,
  leg             integer not null default 1,
  home_entry_id   uuid references public.competition_entries(id),
  away_entry_id   uuid references public.competition_entries(id),
  home_source     jsonb,
  away_source     jsonb,
  is_bye          boolean not null default false,
  winner_entry_id uuid references public.competition_entries(id),
  loser_entry_id  uuid references public.competition_entries(id),
  challenge_id    uuid unique references public.challenges(id) on delete set null,
  match_id        uuid unique references public.matches(id) on delete set null,
  scheduled_at    timestamptz,
  table_number    text,
  state           text not null default 'draft',
  tie_note        text,
  constraint competition_matches_stage_check check (stage in ('league', 'group', 'knockout', 'third_place')),
  constraint competition_matches_round_check check (round_no between 1 and 500 and slot_no between 1 and 1000),
  constraint competition_matches_leg_check check (leg in (1, 2)),
  constraint competition_matches_state_check check (state in ('draft', 'waiting', 'scheduled', 'bye', 'decided', 'tied')),
  constraint competition_matches_one_fixture check (num_nonnulls(challenge_id, match_id) <= 1),
  constraint competition_matches_distinct check (home_entry_id is null or away_entry_id is null or home_entry_id <> away_entry_id),
  constraint competition_matches_table_check check (table_number is null or length(table_number) <= 10)
);
create index competition_matches_competition_idx on public.competition_matches (competition_id, round_no, slot_no);

create table public.competition_events (
  id             bigint generated always as identity primary key,
  league_id      uuid not null,
  competition_id uuid,
  action         text not null,
  actor_user_id  uuid,
  details        jsonb not null default '{}',
  created_at     timestamptz not null default now()
);
create index competition_events_competition_idx on public.competition_events (competition_id, id);

create function public._competition_events_immutable()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  raise exception 'competition_events is append-only.';
end;
$function$;
create trigger competition_events_no_update before update or delete on public.competition_events
  for each row execute function public._competition_events_immutable();

-- RLS: members read; nobody writes directly (functions only).
alter table public.competitions enable row level security;
alter table public.competition_entries enable row level security;
alter table public.competition_matches enable row level security;
alter table public.competition_events enable row level security;
revoke all on table public.competitions, public.competition_entries, public.competition_matches, public.competition_events
  from public, anon, authenticated;
revoke all on sequence public.competition_events_id_seq from public, anon, authenticated;
grant select (id, league_id, name, format, participant_type, status, settings, version, created_at, updated_at, published_at)
  on public.competitions to authenticated;
grant select on public.competition_entries, public.competition_matches to authenticated;
grant all on public.competitions, public.competition_entries, public.competition_matches to service_role;
grant select on public.competition_events to service_role;

create policy "Members can view league competitions" on public.competitions
  as permissive for select to authenticated
  using (public.is_league_member(league_id));
create policy "Members can view competition entries" on public.competition_entries
  as permissive for select to authenticated
  using (exists (select 1 from public.competitions c where c.id = competition_id and public.is_league_member(c.league_id)));
create policy "Members can view competition matches" on public.competition_matches
  as permissive for select to authenticated
  using (exists (select 1 from public.competitions c where c.id = competition_id and public.is_league_member(c.league_id)));

-- -----------------------------------------------------------------------------
-- 2. Private helpers
-- -----------------------------------------------------------------------------
create function rackstats_private.league_role(p_league_id uuid)
 returns text
 language sql
 stable security definer
 set search_path to ''
as $function$
  select m.role from public.league_members m where m.league_id = p_league_id and m.user_id = (select auth.uid());
$function$;

create function rackstats_private.require_organiser(p_league_id uuid)
 returns text
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_role text;
begin
  if (select auth.uid()) is null then
    raise exception 'You must be logged in.';
  end if;
  v_role := rackstats_private.league_role(p_league_id);
  if v_role is null or v_role not in ('owner', 'organiser') then
    raise exception 'Only the league''s owner or organisers can do this.';
  end if;
  return v_role;
end;
$function$;

create function rackstats_private.competition_log(p_league_id uuid, p_competition_id uuid, p_action text, p_details jsonb)
 returns void
 language sql
 security definer
 set search_path to ''
as $function$
  insert into public.competition_events (league_id, competition_id, action, actor_user_id, details)
  values (p_league_id, p_competition_id, p_action, (select auth.uid()), coalesce(p_details, '{}'));
$function$;

create function rackstats_private.is_finished(p_status text)
 returns boolean
 language sql
 immutable
 set search_path to ''
as $function$
  select lower(regexp_replace(btrim(coalesce(p_status, '')), '[\s-]+', '_', 'g')) in ('finished', 'completed');
$function$;

-- Creates the fixture for a slot whose two entries are known.
create function rackstats_private.competition_create_fixture(p_cm_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_cm public.competition_matches;
  v_c  public.competitions;
  v_h  public.competition_entries;
  v_a  public.competition_entries;
  v_id uuid;
  v_race integer;
  v_games integer;
  v_venue uuid;
begin
  select * into v_cm from public.competition_matches where id = p_cm_id for update;
  if v_cm.challenge_id is not null or v_cm.match_id is not null or v_cm.home_entry_id is null or v_cm.away_entry_id is null then
    return;
  end if;
  select * into v_c from public.competitions where id = v_cm.competition_id;
  select * into v_h from public.competition_entries where id = v_cm.home_entry_id;
  select * into v_a from public.competition_entries where id = v_cm.away_entry_id;
  v_race := nullif(v_c.settings ->> 'raceTo', '')::integer;
  v_games := nullif(v_c.settings ->> 'gamesCount', '')::integer;
  v_venue := nullif(v_c.settings ->> 'venueId', '')::uuid;
  if v_venue is not null and not exists (select 1 from public.venues v where v.id = v_venue and v.league_id = v_c.league_id) then
    v_venue := null;
  end if;
  if v_c.participant_type = 'player' then
    insert into public.challenges (league_id, player_a_id, player_b_id, race_to, match_date, venue_id, table_number, status)
    values (v_c.league_id, v_h.player_id, v_a.player_id, v_race, v_cm.scheduled_at, v_venue, v_cm.table_number, 'Upcoming')
    returning id into v_id;
    update public.competition_matches set challenge_id = v_id, state = 'scheduled' where id = p_cm_id;
  else
    insert into public.matches (league_id, home_team, away_team, home_team_id, away_team_id, match_date, venue_id,
                                table_number, race_to, games_count, status)
    values (v_c.league_id, (select t.name from public.teams t where t.id = v_h.team_id), (select t.name from public.teams t where t.id = v_a.team_id),
            v_h.team_id, v_a.team_id, v_cm.scheduled_at, v_venue, v_cm.table_number, v_race, v_games, 'Upcoming')
    returning id into v_id;
    update public.competition_matches set match_id = v_id, state = 'scheduled' where id = p_cm_id;
  end if;
end;
$function$;

-- Marks the competition completed when nothing is left to play, or back to
-- published when something re-opened.
create function rackstats_private.competition_refresh_status(p_competition_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  update public.competitions c
     set status = case when exists (select 1 from public.competition_matches m
                                     where m.competition_id = c.id and m.state not in ('decided', 'bye'))
                       then 'published' else 'completed' end,
         updated_at = now()
   where c.id = p_competition_id and c.status in ('published', 'completed');
end;
$function$;

-- Fills the slots fed by a decided slot and creates their fixtures.
create function rackstats_private.competition_propagate(p_cm_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_cm public.competition_matches;
  v_d  public.competition_matches;
  v_entry uuid;
begin
  select * into v_cm from public.competition_matches where id = p_cm_id;
  if v_cm.state not in ('decided', 'bye') then
    return;
  end if;
  for v_d in select * from public.competition_matches d
              where d.competition_id = v_cm.competition_id
                and (d.home_source ->> 'winnerOf' = p_cm_id::text or d.away_source ->> 'winnerOf' = p_cm_id::text
                     or d.home_source ->> 'loserOf' = p_cm_id::text or d.away_source ->> 'loserOf' = p_cm_id::text)
              for update
  loop
    if v_d.home_source ->> 'winnerOf' = p_cm_id::text then
      update public.competition_matches set home_entry_id = v_cm.winner_entry_id where id = v_d.id;
    elsif v_d.home_source ->> 'loserOf' = p_cm_id::text then
      update public.competition_matches set home_entry_id = v_cm.loser_entry_id where id = v_d.id;
    end if;
    if v_d.away_source ->> 'winnerOf' = p_cm_id::text then
      update public.competition_matches set away_entry_id = v_cm.winner_entry_id where id = v_d.id;
    elsif v_d.away_source ->> 'loserOf' = p_cm_id::text then
      update public.competition_matches set away_entry_id = v_cm.loser_entry_id where id = v_d.id;
    end if;
    select * into v_d from public.competition_matches where id = v_d.id;
    if v_d.is_bye then
      -- A bye slot fed by an earlier round: the one known entry goes through.
      v_entry := coalesce(v_d.home_entry_id, v_d.away_entry_id);
      if v_entry is not null and v_d.state <> 'bye' then
        update public.competition_matches set state = 'bye', winner_entry_id = v_entry where id = v_d.id;
        perform rackstats_private.competition_propagate(v_d.id);
      end if;
    elsif v_d.home_entry_id is not null and v_d.away_entry_id is not null and v_d.state = 'waiting' then
      perform rackstats_private.competition_create_fixture(v_d.id);
    end if;
  end loop;
  perform rackstats_private.competition_refresh_status(v_cm.competition_id);
end;
$function$;

-- Undoes what a slot's result fed forward. Refuses if a later round already
-- has result history; removes later fixtures that have none.
create function rackstats_private.competition_unwind(p_cm_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_d public.competition_matches;
begin
  for v_d in select * from public.competition_matches d
              where d.home_source ->> 'winnerOf' = p_cm_id::text or d.away_source ->> 'winnerOf' = p_cm_id::text
                 or d.home_source ->> 'loserOf' = p_cm_id::text or d.away_source ->> 'loserOf' = p_cm_id::text
              for update
  loop
    if (v_d.challenge_id is not null and rackstats_private.fixture_has_history('challenge', v_d.challenge_id))
       or (v_d.match_id is not null and rackstats_private.fixture_has_history('match', v_d.match_id)) then
      raise exception 'A later round of this competition already has a result. Reverse that result first.';
    end if;
    perform rackstats_private.competition_unwind(v_d.id);
    update public.competition_matches
       set challenge_id = null, match_id = null, winner_entry_id = null, loser_entry_id = null, tie_note = null,
           -- Only the side fed by the changed match; the other side keeps its player.
           home_entry_id = case when p_cm_id::text in (home_source ->> 'winnerOf', home_source ->> 'loserOf') then null else home_entry_id end,
           away_entry_id = case when p_cm_id::text in (away_source ->> 'winnerOf', away_source ->> 'loserOf') then null else away_entry_id end,
           state = 'waiting'
     where id = v_d.id;
    if v_d.challenge_id is not null then delete from public.challenges where id = v_d.challenge_id; end if;
    if v_d.match_id is not null then delete from public.matches where id = v_d.match_id; end if;
  end loop;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 3. Triggers on the existing fixture tables
-- -----------------------------------------------------------------------------
-- (a) A competition fixture keeps its league and participants.
create function public._trg_competition_fixture_guard()
 returns trigger
 language plpgsql
 security invoker
 set search_path to ''
as $function$
begin
  if rackstats_private.is_trusted_writer() then
    return new;
  end if;
  if tg_table_name = 'challenges' then
    if (new.league_id, new.player_a_id, new.player_b_id) is distinct from (old.league_id, old.player_a_id, old.player_b_id)
       and exists (select 1 from public.competition_matches m where m.challenge_id = old.id) then
      raise exception 'This fixture belongs to a competition, so its players are set by the competition.';
    end if;
  else
    if (new.league_id, new.home_team_id, new.away_team_id) is distinct from (old.league_id, old.home_team_id, old.away_team_id)
       and exists (select 1 from public.competition_matches m where m.match_id = old.id) then
      raise exception 'This fixture belongs to a competition, so its teams are set by the competition.';
    end if;
  end if;
  return new;
end;
$function$;
create trigger challenges_competition_guard before update on public.challenges
  for each row execute function public._trg_competition_fixture_guard();
create trigger matches_competition_guard before update on public.matches
  for each row execute function public._trg_competition_fixture_guard();

-- (b) Official results drive progression. Only a change of status to or from
-- Finished, or of the score while Finished, matters: Finished is set only by
-- the result workflow (approval, correction, reversal).
create function public._trg_competition_fixture_result()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_cm     public.competition_matches;
  v_new_f  boolean := rackstats_private.is_finished(new.status);
  v_old_f  boolean := rackstats_private.is_finished(old.status);
  v_h      integer;
  v_a      integer;
  v_winner uuid;
  v_loser  uuid;
begin
  if tg_table_name = 'challenges' then
    select * into v_cm from public.competition_matches where challenge_id = new.id for update;
    v_h := new.score_a; v_a := new.score_b;
  else
    select * into v_cm from public.competition_matches where match_id = new.id for update;
    v_h := new.home_score; v_a := new.away_score;
  end if;
  if not found or (not v_new_f and not v_old_f) then
    return null;
  end if;
  if v_new_f then
    if coalesce(v_h, 0) > coalesce(v_a, 0) then v_winner := v_cm.home_entry_id; v_loser := v_cm.away_entry_id;
    elsif coalesce(v_a, 0) > coalesce(v_h, 0) then v_winner := v_cm.away_entry_id; v_loser := v_cm.home_entry_id;
    end if;
    if v_cm.state = 'decided' and v_cm.winner_entry_id is not distinct from v_winner then
      return null;  -- same winner (e.g. corrected frames): nothing moves
    end if;
    if v_cm.state in ('decided', 'tied') then
      perform rackstats_private.competition_unwind(v_cm.id);
    end if;
    update public.competition_matches
       set winner_entry_id = v_winner, loser_entry_id = v_loser, tie_note = null,
           state = case when v_winner is null then 'tied' else 'decided' end
     where id = v_cm.id;
    if v_winner is not null then
      perform rackstats_private.competition_propagate(v_cm.id);
    elsif v_cm.stage in ('league', 'group') then
      -- A drawn league/group fixture is final for the table.
      update public.competition_matches set state = 'decided' where id = v_cm.id;
      perform rackstats_private.competition_refresh_status(v_cm.competition_id);
    end if;
  else
    -- Reversed: no longer official.
    perform rackstats_private.competition_unwind(v_cm.id);
    update public.competition_matches set winner_entry_id = null, loser_entry_id = null, tie_note = null, state = 'scheduled'
     where id = v_cm.id;
    perform rackstats_private.competition_refresh_status(v_cm.competition_id);
  end if;
  return null;
end;
$function$;
create trigger challenges_competition_result after update of status, score_a, score_b on public.challenges
  for each row execute function public._trg_competition_fixture_result();
create trigger matches_competition_result after update of status, home_score, away_score on public.matches
  for each row execute function public._trg_competition_fixture_result();

-- -----------------------------------------------------------------------------
-- 4. Public functions (signed-in owners and organisers)
-- -----------------------------------------------------------------------------
create function public.competition_save_draft(
  p_league_id uuid, p_competition_id uuid, p_expected_version integer, p_name text, p_format text,
  p_participant_type text, p_settings jsonb, p_entries jsonb, p_matches jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_role  text := rackstats_private.require_organiser(p_league_id);
  v_c     public.competitions;
  v_e     jsonb;
  v_m     jsonb;
  v_pid   uuid;
  v_keys  jsonb := '{}';
  v_entry jsonb := '{}';      -- participant id -> entry id
  v_eid   uuid;
  v_side  text;
  v_src   jsonb;
  v_hid   uuid;
  v_aid   uuid;
  v_hsrc  jsonb;
  v_asrc  jsonb;
  v_legs  integer := coalesce(nullif(p_settings ->> 'legs', '')::integer, 1);
  v_n     integer;
  v_groups integer;
begin
  if p_format not in ('round_robin', 'knockout', 'group_knockout', 'imported') then
    raise exception 'Choose a fixture format.';
  end if;
  if p_participant_type not in ('player', 'team') then
    raise exception 'Choose players or teams.';
  end if;
  if length(btrim(coalesce(p_name, ''))) not between 1 and 80 then
    raise exception 'Enter a competition name (1 to 80 characters).';
  end if;
  if jsonb_typeof(p_settings) is distinct from 'object' or length(p_settings::text) > 8000 then
    raise exception 'Invalid competition settings.';
  end if;
  if v_legs not in (1, 2) then
    raise exception 'Choose single or double round-robin.';
  end if;
  if jsonb_typeof(p_entries) is distinct from 'array' or jsonb_array_length(p_entries) not between 2 and 128 then
    raise exception 'Choose between 2 and 128 participants.';
  end if;
  if jsonb_typeof(p_matches) is distinct from 'array' or jsonb_array_length(p_matches) not between 1 and 3000 then
    raise exception 'The schedule is empty or too large.';
  end if;
  v_groups := nullif(p_settings ->> 'groupCount', '')::integer;

  if p_competition_id is null then
    insert into public.competitions (league_id, name, format, participant_type, settings, created_by)
    values (p_league_id, btrim(p_name), p_format, p_participant_type, p_settings, (select auth.uid()))
    returning * into v_c;
  else
    select * into v_c from public.competitions where id = p_competition_id for update;
    if not found or v_c.league_id <> p_league_id then
      raise exception 'Competition not found.';
    end if;
    if v_c.status <> 'draft' then
      raise exception 'This competition is published. Published fixtures are never overwritten.';
    end if;
    if v_c.version <> coalesce(p_expected_version, -1) then
      raise exception 'This draft was changed elsewhere. Reload it before saving.';
    end if;
    delete from public.competition_matches where competition_id = v_c.id;
    delete from public.competition_entries where competition_id = v_c.id;
    update public.competitions
       set name = btrim(p_name), format = p_format, participant_type = p_participant_type, settings = p_settings,
           version = version + 1, updated_at = now()
     where id = v_c.id
    returning * into v_c;
  end if;

  -- Entries: players or teams of THIS league, not archived, each once.
  for v_e in select * from jsonb_array_elements(p_entries) loop
    v_pid := nullif(v_e ->> 'participantId', '')::uuid;
    if p_participant_type = 'player' then
      if not exists (select 1 from public.players p where p.id = v_pid and p.league_id = p_league_id and p.archived_at is null) then
        raise exception 'Every participant must be an active player in this league.';
      end if;
    elsif not exists (select 1 from public.teams t where t.id = v_pid and t.league_id = p_league_id) then
      raise exception 'Every participant must be a team in this league.';
    end if;
    if v_entry ? v_pid::text then
      raise exception 'A participant is listed twice.';
    end if;
    if p_format = 'group_knockout' and ((v_e ->> 'groupNo') is null or (v_e ->> 'groupNo')::integer not between 1 and coalesce(v_groups, 0)) then
      raise exception 'Every participant needs a group.';
    end if;
    insert into public.competition_entries (competition_id, player_id, team_id, seed, group_no)
    values (v_c.id, case when p_participant_type = 'player' then v_pid end, case when p_participant_type = 'team' then v_pid end,
            (v_e ->> 'seed')::integer, case when p_format = 'group_knockout' then (v_e ->> 'groupNo')::integer end)
    returning id into v_eid;
    v_entry := v_entry || jsonb_build_object(v_pid::text, v_eid);
  end loop;

  -- Slot keys -> ids (so later rounds can refer to earlier ones).
  for v_m in select * from jsonb_array_elements(p_matches) loop
    if length(coalesce(v_m ->> 'key', '')) not between 1 and 40 or v_keys ? (v_m ->> 'key') then
      raise exception 'Every match needs its own key.';
    end if;
    v_keys := v_keys || jsonb_build_object(v_m ->> 'key', gen_random_uuid());
  end loop;

  for v_m in select * from jsonb_array_elements(p_matches) loop
    if (v_m ->> 'stage') not in ('league', 'group', 'knockout', 'third_place')
       or (p_format in ('round_robin', 'imported') and v_m ->> 'stage' <> 'league')
       or (p_format = 'knockout' and v_m ->> 'stage' not in ('knockout', 'third_place'))
       or (p_format = 'group_knockout' and v_m ->> 'stage' = 'league') then
      raise exception 'A match has a stage that does not fit this format.';
    end if;
    v_hid := null; v_aid := null; v_hsrc := null; v_asrc := null;
    foreach v_side in array array['home', 'away'] loop
      v_src := v_m -> v_side;
      v_eid := null;
      if v_src is null or jsonb_typeof(v_src) = 'null' then
        v_src := null;
      elsif v_src ? 'entry' then
        if not (v_entry ? (v_src ->> 'entry')) then
          raise exception 'A match uses a participant who is not in this competition.';
        end if;
        v_eid := (v_entry ->> (v_src ->> 'entry'))::uuid;
        v_src := null;
      elsif v_src ? 'winnerOf' or v_src ? 'loserOf' then
        if v_m ->> 'stage' not in ('knockout', 'third_place') or not (v_keys ? coalesce(v_src ->> 'winnerOf', v_src ->> 'loserOf')) then
          raise exception 'A match refers to a round that does not exist.';
        end if;
        v_src := case when v_src ? 'winnerOf' then jsonb_build_object('winnerOf', v_keys ->> (v_src ->> 'winnerOf'))
                      else jsonb_build_object('loserOf', v_keys ->> (v_src ->> 'loserOf')) end;
      elsif v_src ? 'group' then
        if p_format <> 'group_knockout' or v_m ->> 'stage' <> 'knockout'
           or (v_src ->> 'group')::integer not between 1 and coalesce(v_groups, 0)
           or (v_src ->> 'position')::integer not between 1 and 64 then
          raise exception 'A knockout slot refers to a group position that does not exist.';
        end if;
        v_src := jsonb_build_object('group', (v_src ->> 'group')::integer, 'position', (v_src ->> 'position')::integer);
      else
        raise exception 'A match side is not valid.';
      end if;
      if v_side = 'home' then v_hid := v_eid; v_hsrc := v_src; else v_aid := v_eid; v_asrc := v_src; end if;
    end loop;
    if v_hid is not null and v_hid = v_aid then
      raise exception 'A participant cannot play themselves.';
    end if;
    if coalesce((v_m ->> 'bye')::boolean, false) then
      if v_m ->> 'stage' <> 'knockout' or num_nonnulls(v_hid, v_aid, v_hsrc, v_asrc) <> 1 then
        raise exception 'A bye must have exactly one participant.';
      end if;
    elsif num_nonnulls(v_hid, v_hsrc) <> 1 or num_nonnulls(v_aid, v_asrc) <> 1 then
      raise exception 'Every match needs two sides.';
    end if;
    if v_m ->> 'stage' = 'group' and (
         (select e.group_no from public.competition_entries e where e.id = v_hid) is distinct from (v_m ->> 'groupNo')::integer
      or (select e.group_no from public.competition_entries e where e.id = v_aid) is distinct from (v_m ->> 'groupNo')::integer) then
      raise exception 'A group match must be between two players of that group.';
    end if;
    insert into public.competition_matches (id, competition_id, stage, group_no, round_no, slot_no, leg,
           home_entry_id, away_entry_id, home_source, away_source, is_bye, scheduled_at, table_number, state)
    values ((v_keys ->> (v_m ->> 'key'))::uuid, v_c.id, v_m ->> 'stage', nullif(v_m ->> 'groupNo', '')::integer,
            (v_m ->> 'roundNo')::integer, (v_m ->> 'slotNo')::integer, coalesce(nullif(v_m ->> 'leg', '')::integer, 1),
            v_hid, v_aid, v_hsrc, v_asrc, coalesce((v_m ->> 'bye')::boolean, false),
            nullif(v_m ->> 'scheduledAt', '')::timestamptz, nullif(btrim(coalesce(v_m ->> 'tableNumber', '')), ''), 'draft');
  end loop;

  -- No pairing more often than the number of legs (round-robin and groups).
  if p_format <> 'imported' then
    select max(n) into v_n from (
      select count(*) n from public.competition_matches m
       where m.competition_id = v_c.id and m.stage in ('league', 'group') and m.home_entry_id is not null and m.away_entry_id is not null
       group by least(m.home_entry_id, m.away_entry_id), greatest(m.home_entry_id, m.away_entry_id)) x;
    if coalesce(v_n, 0) > v_legs then
      raise exception 'The same pairing appears more than % time(s).', v_legs;
    end if;
  end if;

  perform rackstats_private.competition_log(p_league_id, v_c.id, 'draft_saved',
    jsonb_build_object('version', v_c.version, 'format', p_format, 'entries', jsonb_array_length(p_entries), 'matches', jsonb_array_length(p_matches)));
  return jsonb_build_object('id', v_c.id, 'version', v_c.version);
end;
$function$;

create function public.competition_delete_draft(p_competition_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_c public.competitions;
begin
  select * into v_c from public.competitions where id = p_competition_id for update;
  if not found then
    raise exception 'Competition not found.';
  end if;
  perform rackstats_private.require_organiser(v_c.league_id);
  if v_c.status <> 'draft' then
    raise exception 'Only drafts can be deleted. Published fixtures are kept.';
  end if;
  delete from public.competitions where id = v_c.id;
  perform rackstats_private.competition_log(v_c.league_id, null, 'draft_deleted', jsonb_build_object('competition_id', v_c.id, 'name', v_c.name));
end;
$function$;

create function public.competition_publish(p_competition_id uuid, p_expected_version integer)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_c  public.competitions;
  v_cm public.competition_matches;
  v_n  integer;
begin
  select * into v_c from public.competitions where id = p_competition_id for update;
  if not found then
    raise exception 'Competition not found.';
  end if;
  perform rackstats_private.require_organiser(v_c.league_id);
  if v_c.status <> 'draft' then
    raise exception 'This competition is already published.';
  end if;
  if v_c.version <> coalesce(p_expected_version, -1) then
    raise exception 'This draft was changed elsewhere. Reload it before publishing.';
  end if;
  if v_c.participant_type = 'player' and exists (
       select 1 from public.competition_entries e join public.players p on p.id = e.player_id
        where e.competition_id = v_c.id and (p.archived_at is not null or p.league_id <> v_c.league_id)) then
    raise exception 'A participant was archived since the draft was saved. Update the draft first.';
  end if;
  if v_c.participant_type = 'player' and coalesce(nullif(v_c.settings ->> 'raceTo', '')::integer, 0) < 1 then
    raise exception 'Set the race-to for this competition.';
  end if;

  update public.competition_matches set state = 'waiting' where competition_id = v_c.id;
  update public.competitions set status = 'published', published_at = now(), published_by = (select auth.uid()), updated_at = now(), version = version + 1
   where id = v_c.id;
  -- Playable now: both sides known. Byes go through at once.
  for v_cm in select * from public.competition_matches where competition_id = v_c.id order by round_no, slot_no loop
    if v_cm.is_bye then
      if coalesce(v_cm.home_entry_id, v_cm.away_entry_id) is not null then
        update public.competition_matches set state = 'bye', winner_entry_id = coalesce(v_cm.home_entry_id, v_cm.away_entry_id) where id = v_cm.id;
        perform rackstats_private.competition_propagate(v_cm.id);
      end if;
    elsif v_cm.home_entry_id is not null and v_cm.away_entry_id is not null then
      perform rackstats_private.competition_create_fixture(v_cm.id);
    end if;
  end loop;
  select count(*) into v_n from public.competition_matches where competition_id = v_c.id and num_nonnulls(challenge_id, match_id) = 1;
  perform rackstats_private.competition_log(v_c.league_id, v_c.id, 'published', jsonb_build_object('fixtures_created', v_n));
  return jsonb_build_object('fixtures_created', v_n);
end;
$function$;

-- Group tables confirmed by the organiser → knockout bracket filled.
create function public.competition_set_group_qualifiers(p_competition_id uuid, p_order jsonb, p_tie_note text default null)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_c     public.competitions;
  v_g     integer;
  v_q     integer;
  v_rules jsonb;
  v_list  jsonb;
  v_ids   uuid[];
  v_stats jsonb;
  v_prev  jsonb;
  v_cur   jsonb;
  v_rule  text;
  v_needs_note boolean := false;
  v_decided boolean;
  v_i     integer;
  v_cm    public.competition_matches;
  v_n     integer;
begin
  select * into v_c from public.competitions where id = p_competition_id for update;
  if not found then
    raise exception 'Competition not found.';
  end if;
  perform rackstats_private.require_organiser(v_c.league_id);
  if v_c.format <> 'group_knockout' or v_c.status = 'draft' then
    raise exception 'Only a published group stage can send players to the knockout.';
  end if;
  if exists (select 1 from public.competition_matches m where m.competition_id = v_c.id and m.stage = 'knockout'
              and (m.home_source ? 'group' and m.home_entry_id is not null or m.away_source ? 'group' and m.away_entry_id is not null)) then
    raise exception 'The knockout has already been filled from the group tables.';
  end if;
  if exists (select 1 from public.competition_matches m where m.competition_id = v_c.id and m.stage = 'group' and m.state <> 'decided') then
    raise exception 'Every group fixture needs an approved result first.';
  end if;
  v_q := (v_c.settings ->> 'qualifiersPerGroup')::integer;
  v_rules := coalesce(v_c.settings -> 'tieBreakers', '[]');
  if jsonb_typeof(p_order) is distinct from 'object' then
    raise exception 'Send the final table of every group.';
  end if;
  for v_g in select distinct e.group_no from public.competition_entries e where e.competition_id = v_c.id order by 1 loop
    v_list := p_order -> v_g::text;
    select array_agg((x)::uuid order by o) into v_ids from jsonb_array_elements_text(v_list) with ordinality t(x, o);
    if v_ids is null or cardinality(v_ids) <> (select count(*) from public.competition_entries e where e.competition_id = v_c.id and e.group_no = v_g)
       or exists (select 1 from unnest(v_ids) i where not exists (select 1 from public.competition_entries e where e.id = i and e.competition_id = v_c.id and e.group_no = v_g))
       or cardinality(v_ids) <> (select count(distinct i) from unnest(v_ids) i) then
      raise exception 'The table for group % must list each of its players exactly once.', v_g;
    end if;
    -- Official stats of the group, from approved results only.
    select jsonb_object_agg(e.id, jsonb_build_object(
             'wins', (select count(*) from public.competition_matches m where m.competition_id = v_c.id and m.stage = 'group' and m.winner_entry_id = e.id),
             'ff', coalesce((select sum(case when m.home_entry_id = e.id then coalesce(ch.score_a, mt.home_score) else coalesce(ch.score_b, mt.away_score) end)
                               from public.competition_matches m left join public.challenges ch on ch.id = m.challenge_id left join public.matches mt on mt.id = m.match_id
                              where m.competition_id = v_c.id and m.stage = 'group' and m.state = 'decided' and e.id in (m.home_entry_id, m.away_entry_id)), 0),
             'fa', coalesce((select sum(case when m.home_entry_id = e.id then coalesce(ch.score_b, mt.away_score) else coalesce(ch.score_a, mt.home_score) end)
                               from public.competition_matches m left join public.challenges ch on ch.id = m.challenge_id left join public.matches mt on mt.id = m.match_id
                              where m.competition_id = v_c.id and m.stage = 'group' and m.state = 'decided' and e.id in (m.home_entry_id, m.away_entry_id)), 0)))
      into v_stats
      from public.competition_entries e where e.competition_id = v_c.id and e.group_no = v_g;
    for v_i in 2 .. cardinality(v_ids) loop
      v_prev := v_stats -> v_ids[v_i - 1]::text;
      v_cur := v_stats -> v_ids[v_i]::text;
      if (v_cur ->> 'wins')::integer > (v_prev ->> 'wins')::integer then
        raise exception 'Group %: a player with more wins is placed lower. The table must follow the official results.', v_g;
      end if;
      if (v_cur ->> 'wins')::integer = (v_prev ->> 'wins')::integer then
        v_decided := false;
        for v_rule in select jsonb_array_elements_text(v_rules) loop
          if v_rule = 'head_to_head' then
            v_needs_note := true;  -- head-to-head ties are recorded with a note
            v_decided := true;
            exit;
          end if;
          if v_rule = 'frame_difference' and ((v_cur ->> 'ff')::integer - (v_cur ->> 'fa')::integer) <> ((v_prev ->> 'ff')::integer - (v_prev ->> 'fa')::integer)
             or v_rule = 'frames_won' and (v_cur ->> 'ff')::integer <> (v_prev ->> 'ff')::integer then
            if v_rule = 'frame_difference' and ((v_cur ->> 'ff')::integer - (v_cur ->> 'fa')::integer) > ((v_prev ->> 'ff')::integer - (v_prev ->> 'fa')::integer)
               or v_rule = 'frames_won' and (v_cur ->> 'ff')::integer > (v_prev ->> 'ff')::integer then
              raise exception 'Group %: the order does not follow the tie-break rules (%).', v_g, replace(v_rule, '_', ' ');
            end if;
            v_decided := true;
            exit;
          end if;
        end loop;
        if not v_decided then
          v_needs_note := true;
        end if;
      end if;
    end loop;
    -- Fill knockout slots that take this group's positions.
    update public.competition_matches m
       set home_entry_id = v_ids[(m.home_source ->> 'position')::integer]
     where m.competition_id = v_c.id and m.stage = 'knockout' and (m.home_source ->> 'group')::integer = v_g
       and (m.home_source ->> 'position')::integer <= v_q;
    update public.competition_matches m
       set away_entry_id = v_ids[(m.away_source ->> 'position')::integer]
     where m.competition_id = v_c.id and m.stage = 'knockout' and (m.away_source ->> 'group')::integer = v_g
       and (m.away_source ->> 'position')::integer <= v_q;
  end loop;
  if v_needs_note and length(btrim(coalesce(p_tie_note, ''))) < 5 then
    raise exception 'Some places are tied under the official results and the tie-break rules. Explain how they were decided (at least 5 characters).'
      using hint = 'tie_note_required';
  end if;
  for v_cm in select * from public.competition_matches m where m.competition_id = v_c.id and m.stage = 'knockout'
               and (m.home_source ? 'group' or m.away_source ? 'group') order by round_no, slot_no loop
    if v_cm.is_bye then
      update public.competition_matches set state = 'bye', winner_entry_id = coalesce(v_cm.home_entry_id, v_cm.away_entry_id) where id = v_cm.id;
      perform rackstats_private.competition_propagate(v_cm.id);
    elsif v_cm.home_entry_id is not null and v_cm.away_entry_id is not null then
      perform rackstats_private.competition_create_fixture(v_cm.id);
    end if;
  end loop;
  select count(*) into v_n from public.competition_matches where competition_id = v_c.id and stage = 'knockout' and num_nonnulls(challenge_id, match_id) = 1;
  perform rackstats_private.competition_log(v_c.league_id, v_c.id, 'group_tables_confirmed',
    jsonb_build_object('tables', p_order, 'tie_note', nullif(btrim(coalesce(p_tie_note, '')), ''), 'knockout_fixtures', v_n));
  return jsonb_build_object('knockout_fixtures', v_n);
end;
$function$;

-- A drawn knockout fixture: the organiser decides who goes through.
create function public.competition_resolve_tie(p_competition_match_id uuid, p_winner_participant_id uuid, p_reason text)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_cm public.competition_matches;
  v_c  public.competitions;
  v_w  uuid;
begin
  select * into v_cm from public.competition_matches where id = p_competition_match_id for update;
  if not found then
    raise exception 'Match not found.';
  end if;
  select * into v_c from public.competitions where id = v_cm.competition_id;
  perform rackstats_private.require_organiser(v_c.league_id);
  if v_cm.state <> 'tied' or v_cm.stage not in ('knockout', 'third_place') then
    raise exception 'Only a drawn knockout match needs a decision.';
  end if;
  if length(btrim(coalesce(p_reason, ''))) < 5 then
    raise exception 'Give a reason (at least 5 characters).';
  end if;
  select e.id into v_w from public.competition_entries e
   where e.id in (v_cm.home_entry_id, v_cm.away_entry_id) and p_winner_participant_id in (e.player_id, e.team_id);
  if v_w is null then
    raise exception 'Choose one of the two participants.';
  end if;
  update public.competition_matches
     set winner_entry_id = v_w, loser_entry_id = case when v_w = home_entry_id then away_entry_id else home_entry_id end,
         state = 'decided', tie_note = btrim(p_reason)
   where id = v_cm.id;
  perform rackstats_private.competition_propagate(v_cm.id);
  perform rackstats_private.competition_log(v_c.league_id, v_c.id, 'tie_resolved',
    jsonb_build_object('competition_match_id', v_cm.id, 'winner', p_winner_participant_id, 'reason', btrim(p_reason)));
end;
$function$;

-- Recreates a slot's fixture after an organiser deleted it (unplayed only).
create function public.competition_recreate_fixture(p_competition_match_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_cm public.competition_matches;
  v_c  public.competitions;
begin
  select * into v_cm from public.competition_matches where id = p_competition_match_id for update;
  if not found then
    raise exception 'Match not found.';
  end if;
  select * into v_c from public.competitions where id = v_cm.competition_id;
  perform rackstats_private.require_organiser(v_c.league_id);
  if v_c.status = 'draft' or v_cm.state <> 'scheduled' or v_cm.challenge_id is not null or v_cm.match_id is not null then
    raise exception 'This match already has its fixture.';
  end if;
  update public.competition_matches set state = 'waiting' where id = v_cm.id;
  perform rackstats_private.competition_create_fixture(v_cm.id);
  perform rackstats_private.competition_log(v_c.league_id, v_c.id, 'fixture_recreated', jsonb_build_object('competition_match_id', v_cm.id));
end;
$function$;

-- Audit trail for organisers (no account ids).
create function public.competition_history(p_league_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
begin
  perform rackstats_private.require_organiser(p_league_id);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'competition_id', e.competition_id, 'action', e.action,
                   'details', e.details, 'created_at', e.created_at) order by e.id desc), '[]'::jsonb)
            from (select * from public.competition_events where league_id = p_league_id order by id desc limit 200) e);
end;
$function$;

-- -----------------------------------------------------------------------------
-- 5. Function privileges
-- -----------------------------------------------------------------------------
revoke all on function rackstats_private.league_role(uuid), rackstats_private.require_organiser(uuid),
  rackstats_private.competition_log(uuid, uuid, text, jsonb), rackstats_private.is_finished(text),
  rackstats_private.competition_create_fixture(uuid), rackstats_private.competition_refresh_status(uuid),
  rackstats_private.competition_propagate(uuid), rackstats_private.competition_unwind(uuid),
  public._competition_events_immutable(), public._trg_competition_fixture_guard(), public._trg_competition_fixture_result()
  from public, anon, authenticated, service_role;
-- The guard trigger is SECURITY INVOKER and reads is_trusted_writer (already
-- executable by authenticated, 0004); nothing else is needed by API roles.
revoke all on function public.competition_save_draft(uuid, uuid, integer, text, text, text, jsonb, jsonb, jsonb),
  public.competition_delete_draft(uuid), public.competition_publish(uuid, integer),
  public.competition_set_group_qualifiers(uuid, jsonb, text), public.competition_resolve_tie(uuid, uuid, text),
  public.competition_recreate_fixture(uuid), public.competition_history(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.competition_save_draft(uuid, uuid, integer, text, text, text, jsonb, jsonb, jsonb),
  public.competition_delete_draft(uuid), public.competition_publish(uuid, integer),
  public.competition_set_group_qualifiers(uuid, jsonb, text), public.competition_resolve_tie(uuid, uuid, text),
  public.competition_recreate_fixture(uuid), public.competition_history(uuid)
  to authenticated;

commit;
