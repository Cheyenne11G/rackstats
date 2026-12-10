-- =============================================================================
-- RackStats — rollback/0020_down.sql   (reverses 0020)
-- =============================================================================
-- Removes the imported-result verification route and restores import_apply
-- and mrs_created_via_check exactly as 0018 / 0002 left them.
-- KEPT ON PURPOSE (security fix, not part of the feature): 0020's protection
-- of 0018's import history stays. service_role keeps SELECT only on
-- league_imports and league_import_results, and the TRUNCATE triggers
-- league_imports_no_truncate / league_import_results_no_truncate stay. Audit
-- security is never weakened by a rollback.
-- REFUSES (changing nothing) while any decision on an imported result or any
-- result version created from an import exists: they are audit records, and
-- the old constraint would reject 'organiser_import' versions. The decisions
-- table is locked (ACCESS EXCLUSIVE) before that check, so no decision can be
-- added between the check and the DROP TABLE.
-- Fixtures created for imported results are ordinary fixtures and stay.
-- Roll back the FRONTEND first. RUN IT WHOLE. Single transaction. Re-runnable.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.league_import_results') is null then
    raise exception 'ABORTED: public.league_import_results not found (0018 is not applied). Nothing was changed.';
  end if;
  if to_regclass('public.league_import_result_actions') is not null then
    -- Lock BEFORE checking for decisions, held until this transaction ends:
    -- no Link / Submit / Dismiss can add a decision between this check and the
    -- DROP TABLE below (it waits, then fails once the table is gone).
    execute 'lock table public.league_import_result_actions in access exclusive mode';
    if exists (select 1 from public.league_import_result_actions) then
      raise exception 'ABORTED: decisions on imported results exist. Nothing was changed.';
    end if;
  end if;
  if exists (select 1 from public.match_result_submissions where created_via = 'organiser_import') then
    raise exception 'ABORTED: result versions created from imports exist. Nothing was changed.';
  end if;
end
$guard$;

drop function if exists public.my_import_submissions(uuid);
drop function if exists public.league_imported_results(uuid);
drop function if exists public.organiser_dismiss_imported_result(uuid, text);
drop function if exists public.organiser_submit_imported_result(uuid, uuid, integer, text);
drop function if exists public.organiser_link_imported_result(uuid, uuid);
drop function if exists rackstats_private.import_check_fixture(uuid, uuid, uuid, uuid);
drop function if exists rackstats_private.import_result_for_action(uuid);
drop function if exists rackstats_private.import_result_state(uuid);
drop table if exists public.league_import_result_actions;
drop function if exists public._league_import_actions_immutable();
drop trigger if exists match_result_submissions_import_no_self_override on public.match_result_submissions;
drop function if exists public._trg_import_no_self_override();

alter table public.match_result_submissions drop constraint if exists mrs_import_check;
alter table public.match_result_submissions drop constraint if exists mrs_created_via_check;
alter table public.match_result_submissions
  add constraint mrs_created_via_check check (created_via in ('player', 'organiser_correction'));

-- import_apply exactly as in 0018 (privileges are kept by CREATE OR REPLACE).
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
      -- Link to the matching fixture when there is exactly one (never changed).
      v_fixture := null;
      if coalesce(v_row ->> 'type', 'player') <> 'team' then
        select c.id into v_fixture from public.challenges c
         where c.league_id = p_league_id and ((c.player_a_id, c.player_b_id) = (v_home, v_away) or (c.player_a_id, c.player_b_id) = (v_away, v_home))
           and (v_date is null or c.match_date::date = v_date)
         limit 1;
        insert into public.league_import_results (league_id, import_id, fixture_type, challenge_id, home_name, away_name, played_on, home_score, away_score)
        values (p_league_id, v_import, 'challenge', v_fixture, v_hname, v_aname, v_date, v_hs, v_as);
      else
        select m.id into v_fixture from public.matches m
         where m.league_id = p_league_id and ((m.home_team_id, m.away_team_id) = (v_home, v_away) or (m.home_team_id, m.away_team_id) = (v_away, v_home))
           and (v_date is null or m.match_date::date = v_date)
         limit 1;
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

commit;
