-- =============================================================================
-- RackStats — rollback/0012_down.sql   (reverses 0012_subscriptions_billing.sql)
-- =============================================================================
-- Removes the billing tables, functions and subscriptions columns added by
-- 0012, restores public.create_league EXACTLY as in 0000_baseline.sql (copied
-- verbatim by a script) and restores the baseline privileges on
-- public.subscriptions (WARNING: that re-opens audit finding H2 — anon and
-- authenticated get every table privilege back, as in the baseline).
--
-- REFUSES (changing nothing) once anything real happened: any PayFast-backed
-- subscription row, any recorded notification/provider call/user action, or
-- any completed checkout. From then on, fix forward instead: payment history
-- must never be dropped.
-- Roll back the FRONTEND first: the app at this commit calls the 0012
-- functions (Membership page, insights).
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.billing_events') is null or to_regclass('public.billing_plans') is null then
    raise exception 'ABORTED: migration 0012 is not applied. Nothing was changed.';
  end if;
  if exists (select 1 from public.billing_events) then
    raise exception 'ABORTED: billing_events has rows (real billing activity). Fix forward instead. Nothing was changed.';
  end if;
  if exists (select 1 from public.billing_checkouts where status in ('completed', 'superseded')) then
    raise exception 'ABORTED: completed checkouts exist. Fix forward instead. Nothing was changed.';
  end if;
  if exists (select 1 from public.subscriptions
              where payment_provider = 'payfast' or grace_until is not null or cancelled_at is not null
                 or last_payment_at is not null or scheduled_plan is not null) then
    raise exception 'ABORTED: subscriptions hold 0012 billing data. Fix forward instead. Nothing was changed.';
  end if;
end
$guard$;

drop function public.billing_catalog();
drop function public.my_billing_status();
drop function public.billing_create_checkout(text, text, integer);
drop function public.get_player_insights(uuid);
drop function public.billing_apply_payfast_event(jsonb);
drop function public.billing_get_subscription(uuid, text);
drop function public.billing_mark_cancelled(uuid, text, text);
drop function public.billing_schedule_change(uuid, text, text, integer);
drop function public.billing_clear_scheduled_change(uuid, text);
drop function public.billing_log_provider_call(uuid, text, text, text);

-- Baseline create_league (verbatim from 0000_baseline.sql). CREATE OR REPLACE
-- keeps its owner and EXECUTE privileges.
CREATE OR REPLACE FUNCTION public.create_league(p_name text, p_season text DEFAULT '2026 Season'::text)
 RETURNS TABLE(id uuid, name text, season text, invite_code text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_user_id uuid;
  new_league_id uuid;
begin
  current_user_id := (select auth.uid());

  if current_user_id is null then
    raise exception 'You must be logged in to create a league.';
  end if;

  if p_name is null or length(trim(p_name)) < 2 then
    raise exception 'League name must be at least 2 characters.';
  end if;

  insert into public.leagues (user_id, name, season)
  values (
    current_user_id,
    trim(p_name),
    coalesce(nullif(trim(p_season), ''), '2026 Season')
  )
  returning leagues.id into new_league_id;

  insert into public.league_members (league_id, user_id, role)
  values (new_league_id, current_user_id, 'owner');

  return query
  select l.id, l.name, l.season, l.invite_code
  from public.leagues l
  where l.id = new_league_id;
end;
$function$;

drop table public.billing_events;
drop function public._billing_events_immutable();
drop table public.billing_checkouts;
drop function rackstats_private.user_entitlements(uuid);
drop function rackstats_private.subscription_is_entitled(text, timestamptz, timestamptz);
drop function rackstats_private.subscription_effective_status(text, timestamptz, timestamptz);
drop function rackstats_private.billing_setting(text);
drop table public.billing_settings;
drop table public.billing_plans;

drop index public.subscriptions_provider_subscription_id_key;
alter table public.subscriptions
  drop constraint subscriptions_scheduled_check,
  drop constraint subscriptions_currency_check,
  drop column grace_until,
  drop column cancelled_at,
  drop column last_payment_at,
  drop column scheduled_plan,
  drop column scheduled_additional_leagues,
  drop column scheduled_amount_cents;

-- Baseline privileges on subscriptions (0000_baseline.sql section 7).
grant select, insert, update, delete, truncate, references, trigger, maintain
  on table public.subscriptions to anon, authenticated;

do $check$
begin
  if to_regclass('public.billing_events') is not null or to_regprocedure('public.my_billing_status()') is not null then
    raise exception 'ABORTED: self-check failed (0012 objects remain). Nothing was changed.';
  end if;
  if not has_table_privilege('anon', 'public.subscriptions', 'TRUNCATE')
     or not has_function_privilege('authenticated', 'public.create_league(text,text)', 'EXECUTE') then
    raise exception 'ABORTED: self-check failed (baseline privileges not restored). Nothing was changed.';
  end if;
end
$check$;

commit;
