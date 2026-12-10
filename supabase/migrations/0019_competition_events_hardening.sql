-- =============================================================================
-- RackStats — 0019_competition_events_hardening.sql   (fix forward for 0017)
-- =============================================================================
-- PURPOSE
--   Makes the competition audit log (public.competition_events) match what
--   0017 intended and what the other audit logs already have:
--   * service_role: SELECT only. 0017 granted SELECT but never revoked the ALL
--     that Supabase's default privileges give service_role on every new table
--     in public (0009 removed those defaults for anon and authenticated only).
--   * TRUNCATE blocked, like billing_events (0012) and result_audit_log
--     (0002). The append-only row trigger already blocks UPDATE and DELETE,
--     but row triggers do not fire on TRUNCATE.
--
-- WHAT CHANGES: only public.competition_events (its service_role grants and a
--   new statement trigger, competition_events_no_truncate, reusing
--   public._competition_events_immutable()). No other table, sequence,
--   function, policy or grant. Audit rows are still written by
--   rackstats_private.competition_log, which runs as the table owner and does
--   not use service_role's grants.
--
-- ENVIRONMENTS: Staging (0017 applied) and Live, any time after 0017.
-- ROLLBACK: supabase/rollback/0019_down.sql. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.competition_events') is null then
    raise exception 'ABORTED: public.competition_events not found (migration 0017 is not applied). Nothing was changed.';
  end if;
  if to_regprocedure('public._competition_events_immutable()') is null then
    raise exception 'ABORTED: public._competition_events_immutable() not found (migration 0017 is incomplete). Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_trigger
              where tgrelid = 'public.competition_events'::regclass and tgname = 'competition_events_no_truncate') then
    raise exception 'ABORTED: trigger competition_events_no_truncate already exists (0019 already applied?). Nothing was changed.';
  end if;
  if not exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'public.competition_events'::regclass and tgname = 'competition_events_no_update') then
    raise exception 'ABORTED: the append-only trigger competition_events_no_update is missing. Nothing was changed.';
  end if;
end
$guard$;

revoke all on table public.competition_events from service_role;
grant select on table public.competition_events to service_role;

create trigger competition_events_no_truncate before truncate on public.competition_events
  for each statement execute function public._competition_events_immutable();

do $check$
begin
  if not has_table_privilege('service_role', 'public.competition_events', 'SELECT')
     or has_table_privilege('service_role', 'public.competition_events', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') then  -- MAINTAIN: PostgreSQL 17 (Staging and Live)
    raise exception 'ABORTED: self-check failed (service_role must have SELECT only on competition_events). Nothing was changed.';
  end if;
  if has_table_privilege('anon', 'public.competition_events', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     or has_table_privilege('authenticated', 'public.competition_events', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') then
    raise exception 'ABORTED: self-check failed (API roles must have no access to competition_events). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_trigger
       where tgrelid = 'public.competition_events'::regclass and not tgisinternal
         and tgname in ('competition_events_no_update', 'competition_events_no_truncate')
         and tgfoid = 'public._competition_events_immutable()'::regprocedure) <> 2 then
    raise exception 'ABORTED: self-check failed (append-only triggers). Nothing was changed.';
  end if;
end
$check$;

commit;
