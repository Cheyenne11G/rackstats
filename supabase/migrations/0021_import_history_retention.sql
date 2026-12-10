-- =============================================================================
-- RackStats — 0021_import_history_retention.sql   (PROPOSED: not in the launch
--   order until approved; see docs/LIVE_LAUNCH.md)
-- =============================================================================
-- PROBLEM
--   0018's import history (league_imports, league_import_results) is
--   append-only, but six foreign keys try to CHANGE or DELETE those rows when
--   something they point at goes away, and the append-only trigger refuses:
--     * deleting a league that has any import fails (ON DELETE CASCADE);
--     * deleting a fixture an imported result matched fails (SET NULL);
--     * deleting an account that ran an import fails (SET NULL);
--     * league_imports.document_id blocks the documents' cascade.
-- FIX (no row is deleted or changed; audit protection is not weakened)
--   Drop those six foreign keys. Import history then outlives its league,
--   fixture or account, exactly like the other audit logs (result_audit_log,
--   competition_events, league_import_result_actions), which have no foreign
--   key to leagues. The append-only and no-TRUNCATE triggers stay as they are.
--   After a league is deleted nobody holds a role in it, so its import history
--   is invisible to every app user (RLS: owners and organisers of the league);
--   service_role can still read it. The existing league-deletion audit entry
--   (result_audit_log 'league_deleted') is unchanged.
--   Kept: league_import_results.import_id → league_imports (both append-only)
--   and league_import_result_actions.result_id (0020).
-- NOT CHANGED: league_documents (its rows are deleted with the league as
--   before). NOTE: the files of a deleted league stay in the private
--   league-documents bucket, unreachable from the app; remove them in Storage.
-- ENVIRONMENTS: after 0018 (and 0020, if applied). Staging first.
-- ROLLBACK: supabase/rollback/0021_down.sql (refuses while any row would
--   break a restored key). RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_n integer;
begin
  if to_regclass('public.league_imports') is null or to_regclass('public.league_import_results') is null then
    raise exception 'ABORTED: migration 0018 (league imports) is not applied. Nothing was changed.';
  end if;
  select count(*) into v_n from pg_catalog.pg_constraint
   where contype = 'f' and conname in ('league_imports_league_id_fkey', 'league_imports_document_id_fkey', 'league_imports_created_by_fkey',
                                       'league_import_results_league_id_fkey', 'league_import_results_challenge_id_fkey',
                                       'league_import_results_match_id_fkey')
     and conrelid in ('public.league_imports'::regclass, 'public.league_import_results'::regclass);
  if v_n = 0 then
    raise exception 'ABORTED: the foreign keys are already removed (0021 already applied?). Nothing was changed.';
  elsif v_n <> 6 then
    raise exception 'ABORTED: expected 6 foreign keys from 0018, found %. Nothing was changed.', v_n;
  end if;
end
$guard$;

alter table public.league_imports
  drop constraint league_imports_league_id_fkey,
  drop constraint league_imports_document_id_fkey,
  drop constraint league_imports_created_by_fkey;
alter table public.league_import_results
  drop constraint league_import_results_league_id_fkey,
  drop constraint league_import_results_challenge_id_fkey,
  drop constraint league_import_results_match_id_fkey;

do $check$
begin
  if (select count(*) from pg_catalog.pg_constraint where contype = 'f'
       and conrelid in ('public.league_imports'::regclass, 'public.league_import_results'::regclass)) <> 1
     or not exists (select 1 from pg_catalog.pg_constraint where conname = 'league_import_results_import_id_fkey'
                     and conrelid = 'public.league_import_results'::regclass) then
    raise exception 'ABORTED: self-check failed (foreign keys). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_trigger where not tgisinternal
       and tgrelid in ('public.league_imports'::regclass, 'public.league_import_results'::regclass)) < 2 then
    raise exception 'ABORTED: self-check failed (append-only triggers). Nothing was changed.';
  end if;
end
$check$;

commit;
