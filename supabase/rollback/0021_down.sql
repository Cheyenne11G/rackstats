-- =============================================================================
-- RackStats — rollback/0021_down.sql   (reverses 0021)
-- =============================================================================
-- Restores the six foreign keys exactly as 0018 created them (same names and
-- ON DELETE actions). That brings back the original failures (deleting a
-- league with imports, a matched fixture or an importing account fails).
-- REFUSES (changing nothing) while any import row points at a league,
-- document, account or fixture that no longer exists: restoring the keys
-- would need those rows changed or deleted, and they are audit records.
-- RUN IT WHOLE. Single transaction. Re-runnable.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.league_imports') is null or to_regclass('public.league_import_results') is null then
    raise exception 'ABORTED: 0018 is not applied. Nothing was changed.';
  end if;
  if exists (select 1 from public.league_imports i where not exists (select 1 from public.leagues l where l.id = i.league_id))
     or exists (select 1 from public.league_import_results r where not exists (select 1 from public.leagues l where l.id = r.league_id)) then
    raise exception 'ABORTED: import history of a deleted league exists. Nothing was changed.';
  end if;
  if exists (select 1 from public.league_imports i where i.document_id is not null
                and not exists (select 1 from public.league_documents d where d.id = i.document_id))
     or exists (select 1 from public.league_imports i where i.created_by is not null
                and not exists (select 1 from auth.users u where u.id = i.created_by))
     or exists (select 1 from public.league_import_results r where r.challenge_id is not null
                and not exists (select 1 from public.challenges c where c.id = r.challenge_id))
     or exists (select 1 from public.league_import_results r where r.match_id is not null
                and not exists (select 1 from public.matches m where m.id = r.match_id)) then
    raise exception 'ABORTED: import history refers to a deleted document, account or fixture. Nothing was changed.';
  end if;
end
$guard$;

alter table public.league_imports drop constraint if exists league_imports_league_id_fkey;
alter table public.league_imports drop constraint if exists league_imports_document_id_fkey;
alter table public.league_imports drop constraint if exists league_imports_created_by_fkey;
alter table public.league_import_results drop constraint if exists league_import_results_league_id_fkey;
alter table public.league_import_results drop constraint if exists league_import_results_challenge_id_fkey;
alter table public.league_import_results drop constraint if exists league_import_results_match_id_fkey;

alter table public.league_imports
  add constraint league_imports_league_id_fkey foreign key (league_id) references public.leagues(id) on delete cascade,
  add constraint league_imports_document_id_fkey foreign key (document_id) references public.league_documents(id),
  add constraint league_imports_created_by_fkey foreign key (created_by) references auth.users(id) on delete set null;
alter table public.league_import_results
  add constraint league_import_results_league_id_fkey foreign key (league_id) references public.leagues(id) on delete cascade,
  add constraint league_import_results_challenge_id_fkey foreign key (challenge_id) references public.challenges(id) on delete set null,
  add constraint league_import_results_match_id_fkey foreign key (match_id) references public.matches(id) on delete set null;

commit;
