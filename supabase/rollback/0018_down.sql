-- =============================================================================
-- RackStats — rollback/0018_down.sql   (reverses 0018)
-- =============================================================================
-- Removes the document library, import history and unverified imported
-- results, their storage policies and functions.
-- REFUSES (changing nothing) while any document or import exists: import
-- history is an audit record, and storage files cannot be deleted with SQL
-- (remove them in Storage → league-documents first). Records created BY
-- imports (players, teams, draft competitions) are ordinary records and stay.
-- The empty private bucket is left in place; delete it in the dashboard.
-- Roll back the FRONTEND first. RUN IT WHOLE. Single transaction. Re-runnable.
-- =============================================================================

begin;

do $guard$
begin
  if exists (select 1 from storage.objects o where o.bucket_id = 'league-documents') then
    raise exception 'ABORTED: the league-documents bucket still holds files. Nothing was changed.';
  end if;
  if to_regclass('public.league_imports') is not null then
    if exists (select 1 from public.league_imports) or exists (select 1 from public.league_documents) then
      raise exception 'ABORTED: documents or import history exist. Nothing was changed.';
    end if;
  end if;
end
$guard$;

drop policy if exists "RackStats documents: view" on storage.objects;
drop policy if exists "RackStats documents: upload own reserved name" on storage.objects;
drop policy if exists "RackStats documents: delete removed" on storage.objects;

drop function if exists public.import_apply(uuid, text, text, uuid, jsonb, text);
drop function if exists public.remove_document(uuid);
drop function if exists public.commit_document_upload(uuid);
drop function if exists public.begin_document_upload(uuid, text, text, text, integer, text, uuid);
drop table if exists public.league_import_results;
drop table if exists public.league_imports;
drop table if exists public.league_documents;
drop function if exists public._league_imports_immutable();
drop function if exists rackstats_private.clean_name(text);
drop function if exists rackstats_private.can_delete_document(text);
drop function if exists rackstats_private.can_read_document(text);
drop function if exists rackstats_private.document_upload_allowed(text);

commit;
