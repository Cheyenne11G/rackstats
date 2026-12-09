-- =============================================================================
-- RackStats — 0015_my_game_and_organiser_hub.sql
-- =============================================================================
-- PURPOSE
--   Read functions for My Game and the Organiser Hub, and "Add me as a
--   player" for owners and organisers. All four are SECURITY DEFINER, decide
--   everything from auth.uid() inside the database, and are executable by
--   signed-in users (authenticated) only:
--
--   my_player_profiles()     The caller's OWN linked player profiles (one per
--                            league), only in leagues the caller still belongs
--                            to. Basic statistics and recent form only: no
--                            email, no account id, no Signature Stats (those
--                            stay behind Player Premium in get_player_insights).
--   my_fixtures(p_limit)     The caller's own 1v1 challenges and their current
--                            team's fixtures, in leagues they still belong to.
--                            Nothing a league member cannot already read.
--   organiser_hub_summary()  Per-league counts for leagues where the caller is
--                            owner or organiser (players, teams, fixtures,
--                            open results). Counts only, no personal data.
--   add_me_as_player(p_league_id, p_name, p_allow_similar)
--                            Creates the caller's linked player profile in a
--                            league they own or organise (players join with an
--                            invitation code instead). One linked profile per
--                            account per league (existing unique index). If an
--                            UNLINKED player with the same name already exists
--                            it refuses (hint possible_duplicate) unless
--                            p_allow_similar is true, so a duplicate is only
--                            created deliberately. Players start at zero, as
--                            the players guard requires.
--
-- WHAT DOES NOT CHANGE: no table, column, policy, trigger, table privilege,
--   price, plan or league allowance. Organisers who play are participants, so
--   the results workflow already refuses to let them review their own fixtures
--   (D5, unchanged).
--
-- ENVIRONMENTS: Staging, then Live after 0014. Requires 0002 and 0003.
--   Safe to re-run.
-- ROLLBACK: supabase/rollback/0015_down.sql (drops the four functions; player
--   profiles created with add_me_as_player stay, as they may have history).
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'players' and column_name = 'archived_at') then
    raise exception 'ABORTED: players.archived_at not found (migration 0002 is not applied). Nothing was changed.';
  end if;
  if to_regclass('public.match_result_submissions') is null
     or not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and table_name = 'match_result_submissions' and column_name = 'league_id') then
    raise exception 'ABORTED: public.match_result_submissions (with league_id) not found. Nothing was changed.';
  end if;
  if to_regprocedure('public._trg_players_guard()') is null then
    raise exception 'ABORTED: the players guard (migration 0003) is not applied. Nothing was changed.';
  end if;
  if to_regclass('public.players_league_user_unique') is null then
    raise exception 'ABORTED: unique index players_league_user_unique not found. Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- my_player_profiles
-- -----------------------------------------------------------------------------
create or replace function public.my_player_profiles()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'player_id', p.id, 'league_id', l.id, 'league_name', l.name, 'season', l.season,
             'member_role', m.role, 'name', p.name, 'team_id', p.team_id, 'team_name', t.name,
             'rank', p.rank, 'played', p.played, 'wins', p.wins, 'losses', p.losses,
             'frames_won', p.frames_won, 'frames_lost', p.frames_lost, 'form', p.form,
             'avatar', p.avatar, 'archived', p.archived_at is not null)
           order by l.name, l.id), '[]'::jsonb)
      from public.players p
      join public.leagues l on l.id = p.league_id
      join public.league_members m on m.league_id = p.league_id and m.user_id = v_uid
      left join public.teams t on t.id = p.team_id
     where p.user_id = v_uid);
end;
$function$;

-- -----------------------------------------------------------------------------
-- my_fixtures
-- -----------------------------------------------------------------------------
create or replace function public.my_fixtures(p_limit integer default 200)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_uid   uuid := (select auth.uid());
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 500);
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  return (
    with me as (
      select p.id, p.league_id, p.team_id
        from public.players p
        join public.league_members m on m.league_id = p.league_id and m.user_id = v_uid
       where p.user_id = v_uid
    ), rows as (
      select 'challenge'::text as type, c.id, c.league_id, c.match_date, c.status, me.id as my_player_id,
             (c.player_a_id = me.id) as mine_first,
             case when c.player_a_id = me.id then c.score_a else c.score_b end as my_score,
             case when c.player_a_id = me.id then c.score_b else c.score_a end as opponent_score,
             o.name as opponent_name, c.race_to, c.venue_id, c.table_number
        from public.challenges c
        join me on me.league_id = c.league_id and me.id in (c.player_a_id, c.player_b_id)
        left join public.players o on o.id = case when c.player_a_id = me.id then c.player_b_id else c.player_a_id end
      union all
      select 'team', mt.id, mt.league_id, mt.match_date, mt.status, me.id,
             (mt.home_team_id = me.team_id),
             case when mt.home_team_id = me.team_id then mt.home_score else mt.away_score end,
             case when mt.home_team_id = me.team_id then mt.away_score else mt.home_score end,
             case when mt.home_team_id = me.team_id then coalesce(ta.name, mt.away_team) else coalesce(th.name, mt.home_team) end,
             null::integer, mt.venue_id, mt.table_number
        from public.matches mt
        join me on me.league_id = mt.league_id and me.team_id is not null and me.team_id in (mt.home_team_id, mt.away_team_id)
        left join public.teams th on th.id = mt.home_team_id
        left join public.teams ta on ta.id = mt.away_team_id
    )
    select coalesce(jsonb_agg(jsonb_build_object(
             'type', r.type, 'id', r.id, 'league_id', r.league_id, 'league_name', l.name,
             'date', r.match_date, 'status', r.status, 'my_player_id', r.my_player_id,
             'side', case when r.type = 'challenge' then case when r.mine_first then 'a' else 'b' end
                          else case when r.mine_first then 'home' else 'away' end end,
             'my_score', r.my_score, 'opponent_score', r.opponent_score, 'opponent_name', r.opponent_name,
             'race_to', r.race_to, 'venue_name', v.name, 'table', r.table_number)
           order by r.match_date desc nulls last, r.id), '[]'::jsonb)
      from (select * from rows order by match_date desc nulls last, id limit v_limit) r
      join public.leagues l on l.id = r.league_id
      left join public.venues v on v.id = r.venue_id);
end;
$function$;

-- -----------------------------------------------------------------------------
-- organiser_hub_summary
-- -----------------------------------------------------------------------------
create or replace function public.organiser_hub_summary()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'league_id', l.id, 'name', l.name, 'season', l.season, 'role', m.role,
             'players_active', (select count(*) from public.players p where p.league_id = l.id and p.archived_at is null),
             'players_archived', (select count(*) from public.players p where p.league_id = l.id and p.archived_at is not null),
             'teams', (select count(*) from public.teams t where t.league_id = l.id),
             'members', (select count(*) from public.league_members x where x.league_id = l.id),
             'fixtures_upcoming',
               (select count(*) from public.matches mt where mt.league_id = l.id and lower(coalesce(mt.status, '')) not in ('finished', 'completed'))
             + (select count(*) from public.challenges c where c.league_id = l.id and lower(coalesce(c.status, '')) not in ('finished', 'completed')),
             'fixtures_finished',
               (select count(*) from public.matches mt where mt.league_id = l.id and lower(coalesce(mt.status, '')) in ('finished', 'completed'))
             + (select count(*) from public.challenges c where c.league_id = l.id and lower(coalesce(c.status, '')) in ('finished', 'completed')),
             'results_pending_confirmation', (select count(*) from public.match_result_submissions s where s.league_id = l.id and s.status = 'pending_confirmation'),
             'results_confirmed', (select count(*) from public.match_result_submissions s where s.league_id = l.id and s.status = 'confirmed'),
             'results_disputed', (select count(*) from public.match_result_submissions s where s.league_id = l.id and s.status = 'disputed'),
             'i_play_here', exists (select 1 from public.players p where p.league_id = l.id and p.user_id = v_uid))
           order by l.name, l.id), '[]'::jsonb)
      from public.leagues l
      join public.league_members m on m.league_id = l.id and m.user_id = v_uid and m.role in ('owner', 'organiser'));
end;
$function$;

-- -----------------------------------------------------------------------------
-- add_me_as_player
-- -----------------------------------------------------------------------------
create or replace function public.add_me_as_player(p_league_id uuid, p_name text, p_allow_similar boolean default false)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid  uuid := (select auth.uid());
  v_name text := btrim(coalesce(p_name, ''));
  v_id   uuid;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  if not exists (select 1 from public.league_members m
                  where m.league_id = p_league_id and m.user_id = v_uid and m.role in ('owner', 'organiser')) then
    raise exception 'Only the league''s owner or organisers can add themselves as a player. Players join with an invitation code.';
  end if;
  if length(v_name) = 0 or length(v_name) > 80 then
    raise exception 'Enter your player name (1 to 80 characters).';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.add_me_as_player:' || p_league_id::text || ':' || v_uid::text, 0));
  if exists (select 1 from public.players p where p.league_id = p_league_id and p.user_id = v_uid) then
    raise exception 'You already have a player profile in this league.';
  end if;
  if not coalesce(p_allow_similar, false)
     and exists (select 1 from public.players p
                  where p.league_id = p_league_id and p.user_id is null and lower(btrim(p.name)) = lower(v_name)) then
    raise exception 'A player named "%" already exists in this league without a linked account. If that is you, ask for it to be linked instead of creating a second profile.', v_name
      using errcode = 'P0001', hint = 'possible_duplicate';
  end if;
  insert into public.players (league_id, user_id, name)
  values (p_league_id, v_uid, v_name)
  on conflict (league_id, user_id) where user_id is not null do nothing
  returning id into v_id;
  if v_id is null then
    raise exception 'You already have a player profile in this league.';
  end if;
  return v_id;
end;
$function$;

-- -----------------------------------------------------------------------------
-- Privileges: signed-in users only.
-- -----------------------------------------------------------------------------
revoke all on function public.my_player_profiles() from public, anon, authenticated, service_role;
revoke all on function public.my_fixtures(integer) from public, anon, authenticated, service_role;
revoke all on function public.organiser_hub_summary() from public, anon, authenticated, service_role;
revoke all on function public.add_me_as_player(uuid, text, boolean) from public, anon, authenticated, service_role;
grant execute on function public.my_player_profiles() to authenticated;
grant execute on function public.my_fixtures(integer) to authenticated;
grant execute on function public.organiser_hub_summary() to authenticated;
grant execute on function public.add_me_as_player(uuid, text, boolean) to authenticated;

do $check$
declare
  v_fn text;
  v_p  pg_catalog.pg_proc;
begin
  foreach v_fn in array array['public.my_player_profiles()', 'public.my_fixtures(integer)',
                              'public.organiser_hub_summary()', 'public.add_me_as_player(uuid,text,boolean)'] loop
    select * into v_p from pg_catalog.pg_proc where oid = to_regprocedure(v_fn);
    if not found or not v_p.prosecdef or v_p.proconfig is distinct from array['search_path=""'] then
      raise exception 'ABORTED: self-check failed (% is missing or not SECURITY DEFINER with an empty search_path). Nothing was changed.', v_fn;
    end if;
    if has_function_privilege('anon', v_fn, 'EXECUTE') or not has_function_privilege('authenticated', v_fn, 'EXECUTE')
       or exists (select 1 from aclexplode(v_p.proacl) x where x.grantee = 0) then
      raise exception 'ABORTED: self-check failed (% must be executable by authenticated only). Nothing was changed.', v_fn;
    end if;
  end loop;
end
$check$;

commit;
