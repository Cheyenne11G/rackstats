-- =============================================================================
-- RackStats — rollback/0019_down.sql   (reverses 0019)
-- =============================================================================
-- Restores public.competition_events exactly as 0017 left it: service_role
-- gets ALL table privileges back (the Supabase default it inherited) and the
-- TRUNCATE trigger is removed.
-- LIMITATIONS:
--   * This RE-OPENS the gap 0019 closed: service_role can TRUNCATE the
--     competition audit log again. UPDATE and DELETE stay blocked by the
--     append-only row trigger from 0017.
--   * No rows are changed.
--   * Not needed before 0017_down (dropping the table removes the trigger);
--     roll back in reverse order anyway: 0019_down, 0018_down, 0017_down.
-- RUN IT WHOLE. Single transaction. Safe to re-run.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.competition_events') is null then
    raise exception 'ABORTED: public.competition_events not found. Nothing was changed.';
  end if;
end
$guard$;

drop trigger if exists competition_events_no_truncate on public.competition_events;
grant all on table public.competition_events to service_role;

commit;
