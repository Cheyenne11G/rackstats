-- =============================================================================
-- RackStats — 0014_billing_grace_from_period_end.sql   (fix forward for 0012)
-- =============================================================================
-- PURPOSE
--   Fixes the grace period set by a PayFast FAILED notification. 0012 set
--     grace_until = greatest(now(), period end) + grace_days
--   so a failure notice arriving AFTER the period end started the 7 days from
--   its arrival: 4 days late gave 11 days of grace, and a notice for a plan
--   that had already expired gave it 7 more days of access.
--   From now on:
--     grace_until = period end + grace_days   (now() only when there is no
--                                              period end)
--   so a late notice can neither lengthen grace nor restore an expired plan
--   (it is marked past_due with a grace end already in the past, which reads
--   as expired). A grace end already set is kept, as before: repeated
--   failures never extend it, and a later successful renewal clears it.
--
-- WHAT CHANGES
--   Only public.billing_apply_payfast_event(jsonb), replaced in place
--   (CREATE OR REPLACE keeps its owner and privileges: EXECUTE for
--   service_role only). The function is otherwise 0012's, copied verbatim by
--   a script; only the grace line (and its comment) differs. No table, row,
--   price, plan, league allowance, grant or policy changes.
--
-- EXISTING ROWS ARE NOT RECALCULATED: a subscription already past_due keeps
--   the grace_until 0012 gave it (at most 7 days beyond the corrected value).
--   Check after applying:
--     select count(*) from public.subscriptions
--      where grace_until > current_period_end + interval '7 days';
--
-- ENVIRONMENTS: Staging (0012 applied there), then Live with 0012.
--   Requires 0012. Safe to re-run.
-- ROLLBACK: supabase/rollback/0014_down.sql. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
declare
  v_src text;
begin
  select p.prosrc into v_src from pg_catalog.pg_proc p
   where p.oid = to_regprocedure('public.billing_apply_payfast_event(jsonb)');
  if v_src is null then
    raise exception 'ABORTED: public.billing_apply_payfast_event(jsonb) not found (migration 0012 is not applied). Nothing was changed.';
  end if;
  if strpos(v_src, 'grace_until = coalesce(s.grace_until, greatest(now(), coalesce(s.current_period_end, now())) + make_interval(days => v_grace)),') = 0 and strpos(v_src, 'grace_until = coalesce(s.grace_until, coalesce(s.current_period_end, now()) + make_interval(days => v_grace)),') = 0 then
    raise exception 'ABORTED: billing_apply_payfast_event differs from the 0012/0014 versions (changed by something else). Nothing was changed.';
  end if;
end
$guard$;

create or replace function public.billing_apply_payfast_event(p_event jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_key     text := p_event ->> 'event_key';
  v_status  text := upper(coalesce(p_event ->> 'payment_status', ''));
  v_token   text := nullif(p_event ->> 'token', '');
  v_pfid    text := nullif(p_event ->> 'pf_payment_id', '');
  v_amount  integer;
  v_chk     public.billing_checkouts;
  v_sub     public.subscriptions;
  v_has_sub boolean := false;
  v_outcome text;
  v_detail  text;
  v_cancel  text;
  v_months  integer;
  v_start   timestamptz;
  v_grace   integer := rackstats_private.billing_setting('grace_days');
begin
  if v_key is null or length(v_key) = 0 or length(v_key) > 200 then
    raise exception 'event_key is required.';
  end if;
  begin
    v_amount := (p_event ->> 'amount_cents')::integer;
  exception when others then
    v_amount := null;
  end;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.billing_event:' || v_key, 0));
  if exists (select 1 from public.billing_events e where e.provider = 'payfast' and e.event_key = v_key) then
    return jsonb_build_object('outcome', 'duplicate');
  end if;

  if coalesce(p_event ->> 'm_payment_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    -- A recurring notification without our checkout id: find the checkout by
    -- the subscription token, which a verified first payment bound to it.
    if v_token is not null then
      select * into v_chk from public.billing_checkouts c
       where c.provider = 'payfast' and c.provider_subscription_id = v_token for update;
    end if;
    if v_token is null or not found then
      v_outcome := 'rejected_unknown_checkout';
    end if;
  else
    select * into v_chk from public.billing_checkouts c where c.id = (p_event ->> 'm_payment_id')::uuid for update;
    if not found then
      v_outcome := 'rejected_unknown_checkout';
    end if;
  end if;

  if v_outcome is null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.billing:' || v_chk.user_id::text, 0));
    select * into v_sub from public.subscriptions s
     where s.user_id = v_chk.user_id and s.subscription_type = v_chk.subscription_type for update;
    v_has_sub := found;
    v_months := case v_chk.billing_interval when 'annual' then 12 else 1 end;

    if v_status = 'COMPLETE' then
      if v_amount is null then
        v_outcome := 'rejected_amount';
      elsif v_token is not null and v_has_sub and v_sub.provider_subscription_id = v_token
            and v_chk.provider_subscription_id = v_token then
        -- Renewal of the current subscription.
        if v_amount = v_sub.scheduled_amount_cents then
          v_sub.plan := v_sub.scheduled_plan;
          v_sub.additional_leagues := v_sub.scheduled_additional_leagues;
          v_sub.amount_cents := v_sub.scheduled_amount_cents;
          v_sub.scheduled_plan := null;
          v_sub.scheduled_additional_leagues := null;
          v_sub.scheduled_amount_cents := null;
          v_detail := 'scheduled change applied';
        elsif v_amount <> v_sub.amount_cents then
          v_outcome := 'rejected_amount';
          v_detail := format('expected %s cents', v_sub.amount_cents);
        end if;
        if v_outcome is null then
          v_months := case v_sub.billing_interval when 'annual' then 12 else 1 end;
          v_start := greatest(now(), coalesce(v_sub.current_period_end, now()));
          update public.subscriptions s set
              plan = v_sub.plan, additional_leagues = v_sub.additional_leagues, amount_cents = v_sub.amount_cents,
              status = 'active', current_period_start = v_start,
              current_period_end = v_start + make_interval(months => v_months),
              grace_until = null, last_payment_at = now(),
              -- Kept when PayFast charged the old amount (its update was not
              -- in effect yet for this charge): it applies at a later renewal.
              scheduled_plan = v_sub.scheduled_plan, scheduled_additional_leagues = v_sub.scheduled_additional_leagues,
              scheduled_amount_cents = v_sub.scheduled_amount_cents,
              updated_at = now()
           where s.id = v_sub.id;
          v_outcome := 'renewed';
        end if;
      elsif v_chk.provider_subscription_id is null and v_chk.status in ('pending', 'expired') then
        -- First payment of a new checkout: activation (or upgrade).
        if v_amount <> v_chk.amount_cents then
          v_outcome := 'rejected_amount';
          v_detail := format('expected %s cents', v_chk.amount_cents);
        elsif v_token is null then
          v_outcome := 'rejected_missing_token';
        elsif exists (select 1 from public.billing_checkouts c where c.provider = 'payfast' and c.provider_subscription_id = v_token)
           or exists (select 1 from public.subscriptions s where s.payment_provider = 'payfast' and s.provider_subscription_id = v_token) then
          v_outcome := 'rejected_token_in_use';
        else
          if v_has_sub and v_sub.provider_subscription_id is not null
             and rackstats_private.subscription_effective_status(v_sub.status, v_sub.current_period_end, v_sub.grace_until) <> 'expired'
             and v_sub.status <> 'cancelled' then
            v_cancel := v_sub.provider_subscription_id;  -- superseded: the server cancels it at PayFast
            update public.billing_checkouts c set status = 'superseded'
             where c.provider = 'payfast' and c.provider_subscription_id = v_cancel;
          end if;
          update public.billing_checkouts c set status = 'completed', provider_subscription_id = v_token, completed_at = now()
           where c.id = v_chk.id;
          insert into public.subscriptions as s (user_id, subscription_type, plan, billing_interval, status, additional_leagues,
                 amount_cents, currency, payment_provider, provider_subscription_id, current_period_start, current_period_end,
                 cancel_at_period_end, cancelled_at, grace_until, last_payment_at)
          values (v_chk.user_id, v_chk.subscription_type, v_chk.plan, v_chk.billing_interval, 'active', v_chk.additional_leagues,
                  v_chk.amount_cents, v_chk.currency, 'payfast', v_token, now(), now() + make_interval(months => v_months),
                  false, null, null, now())
          on conflict (user_id, subscription_type) do update set
              plan = excluded.plan, billing_interval = excluded.billing_interval, status = 'active',
              additional_leagues = excluded.additional_leagues, amount_cents = excluded.amount_cents,
              currency = excluded.currency, payment_provider = 'payfast',
              provider_subscription_id = excluded.provider_subscription_id,
              current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
              cancel_at_period_end = false, cancelled_at = null, grace_until = null, last_payment_at = now(),
              scheduled_plan = null, scheduled_additional_leagues = null, scheduled_amount_cents = null,
              updated_at = now();
          v_outcome := 'activated';
        end if;
      elsif v_token is not null and v_chk.provider_subscription_id = v_token and v_chk.status = 'superseded' then
        -- A payment on a subscription that was replaced: needs a refund review,
        -- and the server cancels the old token again.
        v_outcome := 'superseded_payment';
        v_cancel := v_token;
      else
        v_outcome := 'rejected_mismatch';
      end if;

    elsif v_status = 'FAILED' then
      if v_token is not null and v_has_sub and v_sub.provider_subscription_id = v_token and v_chk.provider_subscription_id = v_token then
        update public.subscriptions s set
            status = case when s.status = 'cancelled' then 'cancelled' else 'past_due' end,
            -- Grace runs from the paid-through date, never from when this notice
            -- arrived: a late FAILED cannot lengthen grace or restore an expired
            -- plan. The current date is used only when there is no period end.
            grace_until = coalesce(s.grace_until, coalesce(s.current_period_end, now()) + make_interval(days => v_grace)),
            updated_at = now()
         where s.id = v_sub.id;
        v_outcome := 'payment_failed';
      elsif v_chk.status = 'pending' then
        update public.billing_checkouts c set status = 'failed' where c.id = v_chk.id;
        v_outcome := 'checkout_failed';
      else
        v_outcome := 'ignored';
      end if;

    elsif v_status = 'CANCELLED' then
      if v_token is not null and v_has_sub and v_sub.provider_subscription_id = v_token and v_chk.provider_subscription_id = v_token then
        update public.subscriptions s set
            status = case when s.status = 'expired' then 'expired' else 'cancelled' end,
            cancel_at_period_end = true, cancelled_at = coalesce(s.cancelled_at, now()),
            scheduled_plan = null, scheduled_additional_leagues = null, scheduled_amount_cents = null,
            updated_at = now()
         where s.id = v_sub.id;
        v_outcome := 'cancelled';
      elsif v_chk.status = 'pending' then
        update public.billing_checkouts c set status = 'cancelled' where c.id = v_chk.id;
        v_outcome := 'checkout_cancelled';
      else
        v_outcome := 'ignored';
      end if;

    elsif v_status = 'PENDING' then
      v_outcome := 'ignored';
    else
      v_outcome := 'rejected_status';
    end if;
  end if;

  insert into public.billing_events (provider, event_key, kind, user_id, checkout_id, subscription_type, payment_status,
                                     amount_cents, provider_payment_id, provider_subscription_id, outcome, detail)
  values ('payfast', v_key, 'notification', v_chk.user_id, v_chk.id, v_chk.subscription_type, left(v_status, 20),
          v_amount, left(v_pfid, 64), left(v_token, 64), v_outcome, v_detail);

  return jsonb_build_object('outcome', v_outcome, 'cancel_token', v_cancel, 'user_id', v_chk.user_id);
end;
$function$;

do $check$
declare
  v_fn regprocedure := to_regprocedure('public.billing_apply_payfast_event(jsonb)');
  v_p  pg_catalog.pg_proc;
begin
  select * into v_p from pg_catalog.pg_proc where oid = v_fn;
  if strpos(v_p.prosrc, 'grace_until = coalesce(s.grace_until, coalesce(s.current_period_end, now()) + make_interval(days => v_grace)),') = 0 or strpos(v_p.prosrc, 'grace_until = coalesce(s.grace_until, greatest(now(), coalesce(s.current_period_end, now())) + make_interval(days => v_grace)),') > 0 then
    raise exception 'ABORTED: self-check failed (grace calculation not as expected). Nothing was changed.';
  end if;
  if not v_p.prosecdef or v_p.proconfig is distinct from array['search_path=""'] then
    raise exception 'ABORTED: self-check failed (security definer / search_path changed). Nothing was changed.';
  end if;
  if has_function_privilege('anon', v_fn, 'EXECUTE') or has_function_privilege('authenticated', v_fn, 'EXECUTE')
     or exists (select 1 from aclexplode(v_p.proacl) x where x.grantee = 0)
     or not has_function_privilege('service_role', v_fn, 'EXECUTE') then
    raise exception 'ABORTED: self-check failed (EXECUTE must be service_role only). Nothing was changed.';
  end if;
end
$check$;

commit;
