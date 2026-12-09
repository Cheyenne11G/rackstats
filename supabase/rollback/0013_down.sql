-- =============================================================================
-- RackStats — rollback/0013_down.sql   (reverses 0013 ON STAGING ONLY)
-- =============================================================================
-- Restores Staging's previous state exactly: SELECT, UPDATE, USAGE on
-- public.result_audit_log_id_seq for anon and authenticated.
-- WARNING: this re-opens the defect 0013 removed. Nothing in the app needs it.
-- DO NOT run on Live: Live never had these grants (0013 changed nothing
-- there), so "rolling back" would ADD privileges Live never had.
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.result_audit_log_id_seq') is null then
    raise exception 'ABORTED: public.result_audit_log_id_seq not found. Nothing was changed.';
  end if;
end
$guard$;

grant select, update, usage on sequence public.result_audit_log_id_seq to anon, authenticated;

commit;
