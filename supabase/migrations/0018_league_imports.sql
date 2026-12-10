-- =============================================================================
-- RackStats — 0018_league_imports.sql   (Organiser imports and documents)
-- =============================================================================
-- PURPOSE
--   CSV / PDF imports and a private document library for each league,
--   for owners and organisers only.
--
--   Documents: private bucket "league-documents" (10 MB, PDF or CSV). The
--     same pattern as profile pictures (0016): begin_document_upload reserves
--     a random object name; the storage INSERT policy allows an upload only to
--     the caller's own reservation; commit_document_upload re-checks owner,
--     size and type against the declared values. Only the league's owner and
--     organisers can read (short-lived signed URLs) or remove documents.
--     Removing a document never changes records imported from it; a
--     replacement is a new document linked to the old one.
--   Imports: import_apply validates every row again in the database and
--     applies the whole import in one transaction.
--     * players / teams: new unlinked players or teams (existing names are
--       skipped, never overwritten);
--     * fixtures / team_fixtures: a DRAFT competition ("imported schedule");
--       nothing is published until the organiser publishes it (0017);
--     * results: UNVERIFIED historical results, stored apart. They never
--       change a fixture, a result or a standing; official results still come
--       only from the existing submit / confirm / approve workflow.
--     The same import sent twice (same kind and rows) is not applied again:
--     the earlier summary is returned. Every import is kept in
--     public.league_imports (append-only history).
--   Text fields starting with = + - @ or a control character are refused, so
--   imported names can never act as spreadsheet formulas.
--
-- NOT CHANGED: existing tables, policies and grants; results workflow;
--   avatar storage; prices and allowances.
-- ENVIRONMENTS: Staging first. Requires 0017 and Supabase Storage.
-- ROLLBACK: supabase/rollback/0018_down.sql (refuses while documents or
--   imports exist). RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.competitions') is null then
    raise exception 'ABORTED: migration 0017 (competitions) is not applied. Nothing was changed.';
  end if;
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise exception 'ABORTED: Supabase Storage not found. Nothing was changed.';
  end if;
  if exists (select 1 from storage.buckets b where b.id = 'league-documents') then
    raise exception 'ABORTED: a bucket named "league-documents" already exists. Nothing was changed.';
  end if;
  if to_regclass('public.league_documents') is not null then
    raise exception 'ABORTED: public.league_documents already exists. Nothing was changed.';
  end if;
end
$guard$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('league-documents', 'league-documents', false, 10485760, array['application/pdf', 'text/csv']);

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
create table public.league_documents (
  id           uuid primary key default gen_random_uuid(),
  league_id    uuid not null references public.leagues(id) on delete cascade,
  kind         text not null,
  source       text not null,
  filename     text not null,
  object_name  text not null unique,
  size_bytes   integer not null,
  sha256       text not null,
  status       text not null default 'uploading',
  replaces_id  uuid references public.league_documents(id),
  uploaded_by  uuid references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  removed_at   timestamptz,
  constraint league_documents_kind_check check (kind in ('players', 'teams', 'fixtures', 'team_fixtures', 'results', 'rules', 'other')),
  constraint league_documents_source_check check (source in ('csv', 'pdf')),
  constraint league_documents_status_check check (status in ('uploading', 'uploaded', 'removed')),
  constraint league_documents_filename_check check (length(filename) between 1 and 200 and filename !~ '[[:cntrl:]/\\]'),
  constraint league_documents_object_check check (object_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  constraint league_documents_size_check check (size_bytes between 1 and 10485760),
  constraint league_documents_sha_check check (sha256 ~ '^[0-9a-f]{64}$')
);
create index league_documents_league_idx on public.league_documents (league_id, created_at);

create table public.league_imports (
  id          uuid primary key default gen_random_uuid(),
  league_id   uuid not null references public.leagues(id) on delete cascade,
  kind        text not null,
  source      text not null,
  document_id uuid references public.league_documents(id),
  rows_hash   text not null,
  summary     jsonb not null,
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  constraint league_imports_kind_check check (kind in ('players', 'teams', 'fixtures', 'team_fixtures', 'results')),
  constraint league_imports_source_check check (source in ('csv', 'pdf')),
  constraint league_imports_once unique (league_id, kind, rows_hash)
);

create table public.league_import_results (
  id             uuid primary key default gen_random_uuid(),
  league_id      uuid not null references public.leagues(id) on delete cascade,
  import_id      uuid not null references public.league_imports(id) deferrable initially deferred,  -- the import row is written last, in the same transaction
  fixture_type   text,
  challenge_id   uuid references public.challenges(id) on delete set null,
  match_id       uuid references public.matches(id) on delete set null,
  home_name      text not null,
  away_name      text not null,
  played_on      date,
  home_score     integer not null,
  away_score     integer not null,
  status         text not null default 'unverified',
  created_at     timestamptz not null default now(),
  constraint league_import_results_status_check check (status = 'unverified'),
  constraint league_import_results_scores_check check (home_score between 0 and 99 and away_score between 0 and 99)
);

create function public._league_imports_immutable()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  raise exception 'Import history is append-only.';
end;
$function$;
create trigger league_imports_no_change before update or delete on public.league_imports
  for each row execute function public._league_imports_immutable();
create trigger league_import_results_no_change before update or delete on public.league_import_results
  for each row execute function public._league_imports_immutable();

alter table public.league_documents enable row level security;
alter table public.league_imports enable row level security;
alter table public.league_import_results enable row level security;
revoke all on table public.league_documents, public.league_imports, public.league_import_results from public, anon, authenticated;
grant select (id, league_id, kind, source, filename, object_name, size_bytes, sha256, status, replaces_id, created_at, removed_at)
  on public.league_documents to authenticated;
grant select (id, league_id, kind, source, document_id, summary, created_at) on public.league_imports to authenticated;
grant select (id, league_id, import_id, fixture_type, challenge_id, match_id, home_name, away_name, played_on, home_score, away_score, status, created_at)
  on public.league_import_results to authenticated;

create policy "Organisers can view league documents" on public.league_documents
  as permissive for select to authenticated
  using (public.has_league_role(league_id, array['owner', 'organiser']));
create policy "Organisers can view league imports" on public.league_imports
  as permissive for select to authenticated
  using (public.has_league_role(league_id, array['owner', 'organiser']));
create policy "Organisers can view imported results" on public.league_import_results
  as permissive for select to authenticated
  using (public.has_league_role(league_id, array['owner', 'organiser']));

-- -----------------------------------------------------------------------------
-- 2. Storage helpers and policies
-- -----------------------------------------------------------------------------
create function rackstats_private.document_upload_allowed(p_name text)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (select 1 from public.league_documents d
                  where d.object_name = p_name and d.status = 'uploading' and d.uploaded_by = (select auth.uid())
                    and public.has_league_role(d.league_id, array['owner', 'organiser']));
$function$;

create function rackstats_private.can_read_document(p_name text)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (select 1 from public.league_documents d
                  where d.object_name = p_name and d.status <> 'removed'
                    and public.has_league_role(d.league_id, array['owner', 'organiser']));
$function$;

create function rackstats_private.can_delete_document(p_name text)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (select 1 from public.league_documents d
                  where d.object_name = p_name and d.status in ('removed', 'uploading')
                    and public.has_league_role(d.league_id, array['owner', 'organiser']));
$function$;

create policy "RackStats documents: view" on storage.objects
  as permissive for select to authenticated
  using (bucket_id = 'league-documents' and (rackstats_private.can_read_document(name) or rackstats_private.can_delete_document(name)));
create policy "RackStats documents: upload own reserved name" on storage.objects
  as permissive for insert to authenticated
  with check (bucket_id = 'league-documents' and rackstats_private.document_upload_allowed(name));
create policy "RackStats documents: delete removed" on storage.objects
  as permissive for delete to authenticated
  using (bucket_id = 'league-documents' and rackstats_private.can_delete_document(name));

-- -----------------------------------------------------------------------------
-- 3. Text checks shared by the import functions
-- -----------------------------------------------------------------------------
-- A clean display name: 1-80 characters, no control characters, and not
-- starting with a spreadsheet formula character.
create function rackstats_private.clean_name(p_value text)
 returns text
 language plpgsql
 immutable
 set search_path to ''
as $function$
declare
  v text := btrim(regexp_replace(coalesce(p_value, ''), '\s+', ' ', 'g'));
begin
  if length(v) not between 1 and 80 or v ~ '[[:cntrl:]]' or left(v, 1) in ('=', '+', '-', '@') then
    return null;
  end if;
  return v;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 4. Document functions
-- -----------------------------------------------------------------------------
create function public.begin_document_upload(p_league_id uuid, p_filename text, p_kind text, p_source text,
                                             p_size integer, p_sha256 text, p_replaces uuid default null)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_name text := gen_random_uuid()::text;
  v_file text := btrim(regexp_replace(coalesce(p_filename, ''), '^.*[/\\]', ''));
  v_id   uuid;
  v_max  integer := case when p_source = 'csv' then 1048576 else 10485760 end;
begin
  perform rackstats_private.require_organiser(p_league_id);
  if p_source not in ('csv', 'pdf') then
    raise exception 'Only CSV and PDF files can be uploaded.';
  end if;
  if p_kind not in ('players', 'teams', 'fixtures', 'team_fixtures', 'results', 'rules', 'other') then
    raise exception 'Choose what the document contains.';
  end if;
  if length(v_file) not between 1 and 200 or v_file ~ '[[:cntrl:]]' then
    raise exception 'The file name is not valid.';
  end if;
  if p_size is null or p_size < 1 or p_size > v_max then
    raise exception 'The file is too large (CSV up to 1 MB, PDF up to 10 MB).';
  end if;
  if coalesce(p_sha256, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'The file fingerprint is missing.';
  end if;
  if p_replaces is not null and not exists (select 1 from public.league_documents d where d.id = p_replaces and d.league_id = p_league_id) then
    raise exception 'The document being replaced was not found.';
  end if;
  if (select count(*) from public.league_documents d where d.league_id = p_league_id and d.status = 'uploading') >= 20 then
    raise exception 'Too many unfinished uploads in this league. Please try again later.';
  end if;
  insert into public.league_documents (league_id, kind, source, filename, object_name, size_bytes, sha256, replaces_id, uploaded_by)
  values (p_league_id, p_kind, p_source, v_file, v_name, p_size, p_sha256, p_replaces, (select auth.uid()))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'object_name', v_name);
end;
$function$;

create function public.commit_document_upload(p_document_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_d public.league_documents;
  v_o record;
  v_type text;
begin
  select * into v_d from public.league_documents where id = p_document_id for update;
  if not found then
    raise exception 'Document not found.';
  end if;
  perform rackstats_private.require_organiser(v_d.league_id);
  if v_d.status <> 'uploading' or v_d.uploaded_by is distinct from (select auth.uid()) then
    raise exception 'This upload cannot be completed.';
  end if;
  select o.owner_id, o.metadata into v_o from storage.objects o where o.bucket_id = 'league-documents' and o.name = v_d.object_name;
  if not found then
    raise exception 'The uploaded file was not found. Please try again.';
  end if;
  if v_o.owner_id is distinct from (select auth.uid())::text then
    raise exception 'The uploaded file does not belong to this account.';
  end if;
  if coalesce((v_o.metadata ->> 'size')::bigint, -1) <> v_d.size_bytes then
    raise exception 'The uploaded file does not match the file that was checked.';
  end if;
  v_type := case when v_d.source = 'csv' then 'text/csv' else 'application/pdf' end;
  if coalesce(v_o.metadata ->> 'mimetype', '') <> v_type then
    raise exception 'The uploaded file type does not match.';
  end if;
  update public.league_documents set status = 'uploaded' where id = v_d.id;
end;
$function$;

-- Marks a document removed and returns its object name for the app to delete.
create function public.remove_document(p_document_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_d public.league_documents;
begin
  select * into v_d from public.league_documents where id = p_document_id for update;
  if not found then
    raise exception 'Document not found.';
  end if;
  perform rackstats_private.require_organiser(v_d.league_id);
  update public.league_documents set status = 'removed', removed_at = coalesce(removed_at, now()) where id = v_d.id;
  return v_d.object_name;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 5. import_apply
-- -----------------------------------------------------------------------------
create function public.import_apply(p_league_id uuid, p_kind text, p_source text, p_document_id uuid, p_rows jsonb, p_name text default null)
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

-- -----------------------------------------------------------------------------
-- 6. Privileges
-- -----------------------------------------------------------------------------
revoke all on function rackstats_private.document_upload_allowed(text), rackstats_private.can_read_document(text),
  rackstats_private.can_delete_document(text), rackstats_private.clean_name(text), public._league_imports_immutable()
  from public, anon, authenticated, service_role;
grant execute on function rackstats_private.document_upload_allowed(text), rackstats_private.can_read_document(text),
  rackstats_private.can_delete_document(text) to authenticated;
revoke all on function public.begin_document_upload(uuid, text, text, text, integer, text, uuid), public.commit_document_upload(uuid),
  public.remove_document(uuid), public.import_apply(uuid, text, text, uuid, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function public.begin_document_upload(uuid, text, text, text, integer, text, uuid), public.commit_document_upload(uuid),
  public.remove_document(uuid), public.import_apply(uuid, text, text, uuid, jsonb, text) to authenticated;

do $check$
begin
  if not exists (select 1 from storage.buckets where id = 'league-documents' and not public and file_size_limit = 10485760) then
    raise exception 'ABORTED: self-check failed (league-documents bucket). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'RackStats documents:%') <> 3 then
    raise exception 'ABORTED: self-check failed (document storage policies). Nothing was changed.';
  end if;
  if has_table_privilege('anon', 'public.league_documents', 'SELECT') or has_table_privilege('anon', 'public.league_imports', 'SELECT') then
    raise exception 'ABORTED: self-check failed (anon can read imports). Nothing was changed.';
  end if;
end
$check$;

commit;
