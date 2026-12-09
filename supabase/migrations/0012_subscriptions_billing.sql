-- =============================================================================
-- RackStats — 0012_subscriptions_billing.sql   (subscriptions and payments)
-- =============================================================================
-- PURPOSE
--   Turns the existing (unused) public.subscriptions table into the single
--   source of truth for paid plans, and adds what verified payments need:
--     * public.billing_plans     prices and allowances (the ONE place prices live)
--     * public.billing_settings  free league allowance, grace days, checkout TTL
--     * public.billing_checkouts one row per checkout a signed-in user starts
--     * public.billing_events    append-only log of verified provider events
--                                (unique event key = webhook idempotency)
--   and server-side entitlement enforcement:
--     * create_league refuses a new league beyond the owner's plan allowance
--       (existing leagues are never touched; nobody loses a league)
--     * get_player_insights returns advanced stats only to Player Premium users
--
-- WHO CAN DO WHAT (API roles)
--   anon            billing_catalog() only (pricing page).
--   authenticated   billing_catalog(), my_billing_status(),
--                   billing_create_checkout() (creates a PENDING checkout for
--                   the caller only; it grants nothing), get_player_insights(),
--                   SELECT own rows of subscriptions (existing policy).
--                   NO insert/update/delete on any billing table: a user can
--                   never grant themselves a plan, by browser or by API.
--   service_role    billing_apply_payfast_event() and the manage functions,
--                   called ONLY by the server (Vercel functions in api/) AFTER
--                   the PayFast notification was verified (signature, source
--                   host, server postback, merchant, amount, currency).
--   A browser redirect to a "success" page changes nothing in this database.
--
-- ALSO FIXES (audit finding H2): anon and authenticated held every privilege
--   on public.subscriptions (incl. TRUNCATE). After this migration only
--   authenticated SELECT remains (RLS: own rows only), plus service_role.
--
-- REQUIRES: the baseline (0000) and 0003 (schema rackstats_private).
--   Independent of 0010/0011. The 7c9221d frontend keeps working after it
--   (create_league keeps its exact signature; SELECT on subscriptions stays).
-- EXISTING DATA: every existing subscriptions row is kept unchanged.
-- ROLLBACK: supabase/rollback/0012_down.sql (refuses once real payments exist).
-- RUN IT WHOLE. Single transaction: any error changes nothing.
-- =============================================================================
begin;

do $guard$
declare
  v_cols text;
begin
  if to_regclass('public.billing_plans') is not null or to_regclass('public.billing_events') is not null then
    raise exception 'ABORTED: migration 0012 has already been applied. Nothing was changed.';
  end if;
  if to_regnamespace('rackstats_private') is null then
    raise exception 'ABORTED: migration 0003 (schema rackstats_private) has not been applied. Nothing was changed.';
  end if;
  if to_regprocedure('public.create_league(text,text)') is null then
    raise exception 'ABORTED: public.create_league(text, text) not found. Nothing was changed.';
  end if;
  -- Byte order (collate "C"), so the comparison does not depend on the
  -- database's collation (Live uses a linguistic one).
  select string_agg(a.attname::text, ',' order by a.attname::text collate "C") into v_cols
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.subscriptions'::regclass and a.attnum > 0 and not a.attisdropped;
  if v_cols is distinct from 'additional_leagues,amount_cents,billing_interval,cancel_at_period_end,created_at,currency,current_period_end,current_period_start,id,payment_provider,plan,provider_customer_id,provider_subscription_id,status,subscription_type,updated_at,user_id' then
    raise exception 'ABORTED: public.subscriptions does not have the baseline columns (found %). Nothing was changed.', v_cols;
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. Plans and settings (central configuration)
-- -----------------------------------------------------------------------------
create table public.billing_plans (
  plan                    text    not null,
  billing_interval        text    not null,
  subscription_type       text    not null,
  label                   text    not null,
  amount_cents            integer not null,
  currency                text    not null default 'ZAR',
  included_leagues        integer,          -- organiser plans: NULL = unlimited
  additional_league_cents integer,          -- NULL = extra leagues not sold
  max_additional_leagues  integer not null default 0,
  is_active               boolean not null default true,
  sort_order              integer not null default 0,
  constraint billing_plans_pkey primary key (plan, billing_interval),
  constraint billing_plans_interval_check check (billing_interval in ('monthly', 'annual')),
  constraint billing_plans_type_check check (
    (subscription_type = 'player' and plan = 'player_pro')
    or (subscription_type = 'organiser' and plan in ('organiser_pro', 'club'))),
  constraint billing_plans_amount_check check (amount_cents > 0),
  constraint billing_plans_currency_check check (currency = 'ZAR'),
  constraint billing_plans_included_check check (included_leagues is null or included_leagues >= 0),
  constraint billing_plans_extra_check check (
    (additional_league_cents is null and max_additional_leagues = 0)
    or (additional_league_cents > 0 and max_additional_leagues > 0))
);

insert into public.billing_plans
  (plan, billing_interval, subscription_type, label, amount_cents, included_leagues, additional_league_cents, max_additional_leagues, sort_order)
values
  ('player_pro',    'monthly', 'player',    'Player Premium',  4900, null, null,  0, 10),
  ('player_pro',    'annual',  'player',    'Player Premium', 49900, null, null,  0, 11),
  ('organiser_pro', 'monthly', 'organiser', 'Organiser',      14900,    3, 10000, 20, 20),
  ('club',          'monthly', 'organiser', 'Club',           39900, null, null,  0, 30);

create table public.billing_settings (
  key         text    not null,
  int_value   integer not null,
  description text    not null,
  constraint billing_settings_pkey primary key (key),
  constraint billing_settings_value_check check (int_value >= 0)
);

insert into public.billing_settings (key, int_value, description) values
  ('free_owned_leagues',      1, 'Leagues a user without an organiser plan may own (create).'),
  ('grace_days',              7, 'Days a plan stays usable after a missed renewal or failed payment.'),
  ('checkout_ttl_minutes',  120, 'Minutes before an unpaid checkout is treated as expired.');

-- -----------------------------------------------------------------------------
-- 2. Subscriptions: extra lifecycle columns (existing rows unchanged)
-- -----------------------------------------------------------------------------
alter table public.subscriptions
  add column grace_until                  timestamptz,
  add column cancelled_at                 timestamptz,
  add column last_payment_at              timestamptz,
  add column scheduled_plan               text,
  add column scheduled_additional_leagues integer,
  add column scheduled_amount_cents       integer,
  add constraint subscriptions_scheduled_check check (
    (scheduled_plan is null and scheduled_additional_leagues is null and scheduled_amount_cents is null)
    or (scheduled_plan is not null and scheduled_additional_leagues >= 0 and scheduled_amount_cents > 0)),
  add constraint subscriptions_currency_check check (currency = 'ZAR');

create unique index subscriptions_provider_subscription_id_key
  on public.subscriptions (payment_provider, provider_subscription_id)
  where provider_subscription_id is not null;

-- -----------------------------------------------------------------------------
-- 3. Checkouts and events
-- -----------------------------------------------------------------------------
create table public.billing_checkouts (
  id                       uuid        not null default gen_random_uuid(),
  user_id                  uuid        not null,
  subscription_type        text        not null,
  plan                     text        not null,
  billing_interval         text        not null,
  additional_leagues       integer     not null default 0,
  amount_cents             integer     not null,
  currency                 text        not null default 'ZAR',
  provider                 text        not null default 'payfast',
  status                   text        not null default 'pending',
  provider_subscription_id text,
  created_at               timestamptz not null default now(),
  expires_at               timestamptz not null,
  completed_at             timestamptz,
  constraint billing_checkouts_pkey primary key (id),
  constraint billing_checkouts_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade,
  constraint billing_checkouts_plan_fkey foreign key (plan, billing_interval) references public.billing_plans(plan, billing_interval),
  constraint billing_checkouts_status_check check (status in ('pending', 'completed', 'failed', 'cancelled', 'expired', 'superseded')),
  constraint billing_checkouts_type_check check (subscription_type in ('player', 'organiser')),
  constraint billing_checkouts_extra_check check (additional_leagues >= 0),
  constraint billing_checkouts_amount_check check (amount_cents > 0),
  constraint billing_checkouts_currency_check check (currency = 'ZAR'),
  constraint billing_checkouts_provider_check check (provider = 'payfast')
);
create index billing_checkouts_user_idx on public.billing_checkouts (user_id, created_at desc);
create unique index billing_checkouts_provider_subscription_id_key
  on public.billing_checkouts (provider, provider_subscription_id)
  where provider_subscription_id is not null;

-- No foreign keys on purpose: the log is append-only, so deleting a user or
-- checkout must never need to update it. Stores no names, emails or card data.
create table public.billing_events (
  id                       bigint      generated always as identity,
  provider                 text        not null,
  event_key                text        not null,
  kind                     text        not null,
  user_id                  uuid,
  checkout_id              uuid,
  subscription_type        text,
  payment_status           text,
  amount_cents             integer,
  provider_payment_id      text,
  provider_subscription_id text,
  outcome                  text        not null,
  detail                   text,
  created_at               timestamptz not null default now(),
  constraint billing_events_pkey primary key (id),
  constraint billing_events_event_key_key unique (provider, event_key),
  constraint billing_events_kind_check check (kind in ('notification', 'provider_api', 'user_action'))
);
create index billing_events_user_idx on public.billing_events (user_id, created_at desc);

create function public._billing_events_immutable()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  raise exception 'billing_events is append-only: % is not allowed.', tg_op;
end;
$function$;
create trigger billing_events_no_update before update or delete on public.billing_events
  for each row execute function public._billing_events_immutable();
create trigger billing_events_no_truncate before truncate on public.billing_events
  for each statement execute function public._billing_events_immutable();

-- -----------------------------------------------------------------------------
-- 4. Privileges and RLS
-- -----------------------------------------------------------------------------
-- H2: subscriptions keeps only SELECT for authenticated (RLS: own rows).
revoke all on table public.subscriptions from anon, authenticated;
grant select on table public.subscriptions to authenticated;
grant all on table public.subscriptions to service_role;

revoke all on table public.billing_plans, public.billing_settings, public.billing_checkouts, public.billing_events
  from public, anon, authenticated;
grant select on table public.billing_plans, public.billing_settings to service_role;
grant select, insert, update on table public.billing_checkouts to service_role;
grant select, insert on table public.billing_events to service_role;
revoke all on sequence public.billing_events_id_seq from public, anon, authenticated;

alter table public.billing_plans     enable row level security;
alter table public.billing_settings  enable row level security;
alter table public.billing_checkouts enable row level security;
alter table public.billing_events    enable row level security;
-- No policies: API roles read billing data only through the functions below.

revoke all on function public._billing_events_immutable() from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. Entitlement helpers (not callable by API roles)
-- -----------------------------------------------------------------------------
create function rackstats_private.billing_setting(p_key text)
 returns integer
 language sql
 stable security invoker
 set search_path to ''
as $function$
  select s.int_value from public.billing_settings s where s.key = p_key;
$function$;

-- Effective status from the stored status and the clock (no scheduler needed):
--   active       paid period running (NULL period end = manual grant)
--   renewal_due  period ended, renewal not yet confirmed, within grace
--   past_due     a renewal payment failed, within grace
--   cancelled    cancelled, paid period still running
--   pending / expired   not entitled
create function rackstats_private.subscription_effective_status(
  p_status text, p_period_end timestamptz, p_grace_until timestamptz)
 returns text
 language sql
 stable security invoker
 set search_path to ''
as $function$
  select case
    when p_status = 'active' and (p_period_end is null or p_period_end > now()) then 'active'
    when p_status = 'active'
         and p_period_end + make_interval(days => rackstats_private.billing_setting('grace_days')) > now() then 'renewal_due'
    when p_status = 'past_due'
         and coalesce(p_grace_until, p_period_end + make_interval(days => rackstats_private.billing_setting('grace_days'))) > now() then 'past_due'
    when p_status = 'cancelled' and p_period_end > now() then 'cancelled'
    when p_status = 'pending' then 'pending'
    else 'expired'
  end;
$function$;

create function rackstats_private.subscription_is_entitled(
  p_status text, p_period_end timestamptz, p_grace_until timestamptz)
 returns boolean
 language sql
 stable security invoker
 set search_path to ''
as $function$
  select rackstats_private.subscription_effective_status(p_status, p_period_end, p_grace_until)
         in ('active', 'renewal_due', 'past_due', 'cancelled');
$function$;

-- Entitlements of one user, decided only from database rows.
create function rackstats_private.user_entitlements(p_user_id uuid)
 returns jsonb
 language plpgsql
 stable security invoker
 set search_path to ''
as $function$
declare
  v_player  public.subscriptions;
  v_org     public.subscriptions;
  v_premium boolean := false;
  v_plan    text := 'free';
  v_limit   integer;
  v_owned   integer;
  v_inc     integer;
begin
  select * into v_player from public.subscriptions s where s.user_id = p_user_id and s.subscription_type = 'player';
  select * into v_org    from public.subscriptions s where s.user_id = p_user_id and s.subscription_type = 'organiser';

  if found and rackstats_private.subscription_is_entitled(v_org.status, v_org.current_period_end, v_org.grace_until) then
    v_plan := v_org.plan;
  end if;
  if v_player.id is not null
     and rackstats_private.subscription_is_entitled(v_player.status, v_player.current_period_end, v_player.grace_until) then
    v_premium := true;
  end if;

  if v_plan = 'club' then
    v_limit := null;  -- unlimited
  elsif v_plan = 'organiser_pro' then
    select bp.included_leagues into v_inc from public.billing_plans bp
     where bp.plan = 'organiser_pro' and bp.billing_interval = v_org.billing_interval;
    v_limit := coalesce(v_inc, 3) + greatest(v_org.additional_leagues, 0);
  else
    v_limit := coalesce(rackstats_private.billing_setting('free_owned_leagues'), 1);
  end if;

  select count(*)::integer into v_owned from public.leagues l where l.user_id = p_user_id;

  return jsonb_build_object(
    'player_premium', v_premium,
    'organiser_plan', v_plan,
    'league_limit',   v_limit,
    'owned_leagues',  v_owned,
    'can_create_league', v_limit is null or v_owned < v_limit);
end;
$function$;

revoke all on function rackstats_private.billing_setting(text) from public, anon, authenticated, service_role;
revoke all on function rackstats_private.subscription_effective_status(text, timestamptz, timestamptz) from public, anon, authenticated, service_role;
revoke all on function rackstats_private.subscription_is_entitled(text, timestamptz, timestamptz) from public, anon, authenticated, service_role;
revoke all on function rackstats_private.user_entitlements(uuid) from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. create_league: same signature, result and behaviour, plus the allowance
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_league(p_name text, p_season text DEFAULT '2026 Season'::text)
 RETURNS TABLE(id uuid, name text, season text, invite_code text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_user_id uuid;
  new_league_id uuid;
  v_ent jsonb;
begin
  current_user_id := (select auth.uid());

  if current_user_id is null then
    raise exception 'You must be logged in to create a league.';
  end if;

  if p_name is null or length(trim(p_name)) < 2 then
    raise exception 'League name must be at least 2 characters.';
  end if;

  -- One league creation per user at a time, so two requests cannot both pass
  -- the allowance check.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.create_league:' || current_user_id::text, 0));
  v_ent := rackstats_private.user_entitlements(current_user_id);
  if not (v_ent ->> 'can_create_league')::boolean then
    raise exception 'Your plan allows % league(s) and you already own %. Upgrade your plan on the Membership page to create more.',
      v_ent ->> 'league_limit', v_ent ->> 'owned_leagues'
      using errcode = 'P0001', hint = 'league_limit_reached';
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

-- -----------------------------------------------------------------------------
-- 7. Functions for signed-in users
-- -----------------------------------------------------------------------------
create function public.billing_catalog()
 returns table(plan text, billing_interval text, subscription_type text, label text, amount_cents integer,
               currency text, included_leagues integer, additional_league_cents integer, max_additional_leagues integer)
 language sql
 stable security definer
 set search_path to ''
as $function$
  select bp.plan, bp.billing_interval, bp.subscription_type, bp.label, bp.amount_cents,
         bp.currency, bp.included_leagues, bp.additional_league_cents, bp.max_additional_leagues
    from public.billing_plans bp
   where bp.is_active
   order by bp.sort_order, bp.billing_interval;
$function$;

create function public.my_billing_status()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  return jsonb_build_object(
    'entitlements', rackstats_private.user_entitlements(v_uid),
    'free_owned_leagues', rackstats_private.billing_setting('free_owned_leagues'),
    'grace_days', rackstats_private.billing_setting('grace_days'),
    'subscriptions', coalesce((
      select jsonb_agg(jsonb_build_object(
               'subscription_type', s.subscription_type,
               'plan', s.plan,
               'billing_interval', s.billing_interval,
               'additional_leagues', s.additional_leagues,
               'amount_cents', s.amount_cents,
               'currency', s.currency,
               'status', s.status,
               'effective_status', rackstats_private.subscription_effective_status(s.status, s.current_period_end, s.grace_until),
               'current_period_start', s.current_period_start,
               'current_period_end', s.current_period_end,
               'grace_until', s.grace_until,
               'cancel_at_period_end', s.cancel_at_period_end,
               'cancelled_at', s.cancelled_at,
               'last_payment_at', s.last_payment_at,
               'scheduled_plan', s.scheduled_plan,
               'scheduled_additional_leagues', s.scheduled_additional_leagues,
               'scheduled_amount_cents', s.scheduled_amount_cents)
             order by s.subscription_type)
        from public.subscriptions s where s.user_id = v_uid), '[]'::jsonb),
    'pending_checkouts', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'subscription_type', c.subscription_type, 'plan', c.plan,
               'billing_interval', c.billing_interval, 'amount_cents', c.amount_cents,
               'created_at', c.created_at) order by c.created_at desc)
        from public.billing_checkouts c
       where c.user_id = v_uid and c.status = 'pending' and c.expires_at > now()), '[]'::jsonb),
    'history', coalesce((
      select jsonb_agg(h.item order by h.created_at desc)
        from (select e.created_at,
                     jsonb_build_object('created_at', e.created_at, 'subscription_type', e.subscription_type,
                                        'payment_status', e.payment_status, 'amount_cents', e.amount_cents,
                                        'outcome', e.outcome) as item
                from public.billing_events e
               where e.user_id = v_uid and e.kind in ('notification', 'user_action')
                 and e.outcome not like 'rejected%' and e.outcome not in ('duplicate', 'ignored')
               order by e.created_at desc
               limit 24) h), '[]'::jsonb));
end;
$function$;

-- Starts a checkout for the CALLER. Grants nothing: only a verified payment
-- notification (service_role) can activate a plan. The price is computed here
-- from billing_plans, never taken from the browser.
create function public.billing_create_checkout(p_plan text, p_billing_interval text, p_additional_leagues integer default 0)
 returns table(checkout_id uuid, subscription_type text, plan text, billing_interval text,
               additional_leagues integer, amount_cents integer, currency text, item_name text)
 language plpgsql
 security definer
 set search_path to ''
as $function$
#variable_conflict use_column
declare
  v_uid   uuid := (select auth.uid());
  v_bp    public.billing_plans;
  v_extra integer := coalesce(p_additional_leagues, 0);
  v_amt   integer;
  v_sub   public.subscriptions;
  v_id    uuid;
  v_name  text;
begin
  if v_uid is null then
    raise exception 'You must be logged in to subscribe.';
  end if;
  select * into v_bp from public.billing_plans bp
   where bp.plan = p_plan and bp.billing_interval = p_billing_interval and bp.is_active;
  if not found then
    raise exception 'That plan is not available.';
  end if;
  if v_extra < 0 or v_extra > v_bp.max_additional_leagues then
    raise exception 'Additional leagues must be between 0 and %.', v_bp.max_additional_leagues;
  end if;
  v_amt := v_bp.amount_cents + v_extra * coalesce(v_bp.additional_league_cents, 0);

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.billing:' || v_uid::text, 0));

  select * into v_sub from public.subscriptions s
   where s.user_id = v_uid and s.subscription_type = v_bp.subscription_type;
  if found
     and rackstats_private.subscription_effective_status(v_sub.status, v_sub.current_period_end, v_sub.grace_until)
         in ('active', 'renewal_due', 'past_due') then
    if v_sub.plan = v_bp.plan and v_sub.billing_interval = v_bp.billing_interval and v_sub.additional_leagues = v_extra then
      raise exception 'You are already on this plan.';
    end if;
    if v_amt <= v_sub.amount_cents then
      raise exception 'Moving to a cheaper plan is done with "Change plan" and takes effect at your next billing date.';
    end if;
  end if;

  update public.billing_checkouts c set status = 'expired'
   where c.user_id = v_uid and c.subscription_type = v_bp.subscription_type and c.status = 'pending';

  v_name := 'RackStats ' || v_bp.label
            || case when v_extra > 0 then ' + ' || v_extra || ' extra league' || case when v_extra > 1 then 's' else '' end else '' end
            || case when v_bp.billing_interval = 'annual' then ' (annual)' else ' (monthly)' end;

  insert into public.billing_checkouts (user_id, subscription_type, plan, billing_interval, additional_leagues, amount_cents, currency, expires_at)
  values (v_uid, v_bp.subscription_type, v_bp.plan, v_bp.billing_interval, v_extra, v_amt, v_bp.currency,
          now() + make_interval(mins => rackstats_private.billing_setting('checkout_ttl_minutes')))
  returning id into v_id;

  return query select v_id, v_bp.subscription_type, v_bp.plan, v_bp.billing_interval, v_extra, v_amt, v_bp.currency, v_name;
end;
$function$;

-- Player Premium: advanced insights, enforced here (not in the browser).
create function public.get_player_insights(p_player_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_p   public.players;
  v_ent jsonb;
  v_h2h jsonb;
  v_recent jsonb;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into v_p from public.players p where p.id = p_player_id;
  if not found or not exists (select 1 from public.league_members m where m.league_id = v_p.league_id and m.user_id = v_uid) then
    raise exception 'Player not found.';
  end if;
  v_ent := rackstats_private.user_entitlements(v_uid);
  if not (v_ent ->> 'player_premium')::boolean then
    raise exception 'Player Premium is required to view performance insights.'
      using errcode = 'P0001', hint = 'premium_required';
  end if;

  select coalesce(jsonb_agg(x.item order by x.played desc, x.opponent), '[]'::jsonb) into v_h2h
    from (select o.name as opponent, count(*) as played,
                 jsonb_build_object('opponent', o.name, 'played', count(*),
                   'wins', count(*) filter (where (c.player_a_id = v_p.id and c.score_a > c.score_b) or (c.player_b_id = v_p.id and c.score_b > c.score_a)),
                   'losses', count(*) filter (where (c.player_a_id = v_p.id and c.score_a < c.score_b) or (c.player_b_id = v_p.id and c.score_b < c.score_a))) as item
            from public.challenges c
            join public.players o on o.id = case when c.player_a_id = v_p.id then c.player_b_id else c.player_a_id end
           where c.league_id = v_p.league_id and c.status = 'Finished'
             and (c.player_a_id = v_p.id or c.player_b_id = v_p.id)
           group by o.id, o.name) x;

  select coalesce(jsonb_agg(r.res order by r.match_date desc), '[]'::jsonb) into v_recent
    from (select c.match_date,
                 case when (c.player_a_id = v_p.id and c.score_a > c.score_b) or (c.player_b_id = v_p.id and c.score_b > c.score_a) then 'W'
                      when c.score_a = c.score_b then 'D' else 'L' end as res
            from public.challenges c
           where c.league_id = v_p.league_id and c.status = 'Finished'
             and (c.player_a_id = v_p.id or c.player_b_id = v_p.id)
           order by c.match_date desc nulls last
           limit 10) r;

  return jsonb_build_object(
    'player_id', v_p.id,
    'golden_breaks', v_p.golden_breaks,
    'run_out_bnf', v_p.run_out_bnf,
    'successful_breaks', v_p.successful_breaks,
    'dry_breaks', v_p.dry_breaks,
    'pots_made', v_p.pots_made,
    'shots_taken', v_p.shots_taken,
    'break_success_pct', case when v_p.successful_breaks + v_p.dry_breaks > 0
                              then round(100.0 * v_p.successful_breaks / (v_p.successful_breaks + v_p.dry_breaks)) end,
    'pot_success_pct', case when v_p.shots_taken > 0 then round(100.0 * v_p.pots_made / v_p.shots_taken) end,
    'frames_per_match', case when v_p.played > 0 then round((v_p.frames_won + v_p.frames_lost)::numeric / v_p.played, 1) end,
    'frame_win_pct', case when v_p.frames_won + v_p.frames_lost > 0
                          then round(100.0 * v_p.frames_won / (v_p.frames_won + v_p.frames_lost)) end,
    'head_to_head', v_h2h,
    'recent_1v1', v_recent);
end;
$function$;

-- -----------------------------------------------------------------------------
-- 8. Functions for the server only (service_role)
-- -----------------------------------------------------------------------------
-- Applies ONE verified PayFast notification. The caller (api/billing/notify.js)
-- has already checked the signature, source host, server postback, merchant
-- and currency. This function re-checks everything it can from its own rows:
-- the checkout exists, the amount matches the expected price, the token belongs
-- to this user's checkout/subscription. Idempotent: the same event twice is
-- recorded once and changes nothing the second time.
-- p_event: event_key, payment_status, m_payment_id, pf_payment_id, token, amount_cents
create function public.billing_apply_payfast_event(p_event jsonb)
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
            grace_until = coalesce(s.grace_until, greatest(now(), coalesce(s.current_period_end, now())) + make_interval(days => v_grace)),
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

-- The caller's subscription of one type, for the server's manage endpoint.
create function public.billing_get_subscription(p_user_id uuid, p_subscription_type text)
 returns jsonb
 language sql
 stable security definer
 set search_path to ''
as $function$
  select jsonb_build_object(
           'id', s.id, 'plan', s.plan, 'billing_interval', s.billing_interval, 'status', s.status,
           'effective_status', rackstats_private.subscription_effective_status(s.status, s.current_period_end, s.grace_until),
           'amount_cents', s.amount_cents, 'additional_leagues', s.additional_leagues,
           'payment_provider', s.payment_provider, 'token', s.provider_subscription_id,
           'current_period_end', s.current_period_end,
           'scheduled_plan', s.scheduled_plan, 'scheduled_additional_leagues', s.scheduled_additional_leagues,
           'scheduled_amount_cents', s.scheduled_amount_cents)
    from public.subscriptions s
   where s.user_id = p_user_id and s.subscription_type = p_subscription_type;
$function$;

-- Records a user's cancellation AFTER PayFast confirmed it (server only).
-- The plan stays usable until the end of the paid period.
create function public.billing_mark_cancelled(p_user_id uuid, p_subscription_type text, p_token text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_sub public.subscriptions;
begin
  select * into v_sub from public.subscriptions s
   where s.user_id = p_user_id and s.subscription_type = p_subscription_type for update;
  if not found or v_sub.provider_subscription_id is distinct from p_token then
    raise exception 'Subscription not found.';
  end if;
  update public.subscriptions s set status = 'cancelled', cancel_at_period_end = true,
         cancelled_at = coalesce(s.cancelled_at, now()),
         scheduled_plan = null, scheduled_additional_leagues = null, scheduled_amount_cents = null, updated_at = now()
   where s.id = v_sub.id and s.status in ('active', 'past_due', 'cancelled');
  insert into public.billing_events (provider, event_key, kind, user_id, subscription_type, provider_subscription_id, outcome)
  values ('payfast', 'user_cancel:' || v_sub.id || ':' || extract(epoch from clock_timestamp())::text, 'user_action',
          p_user_id, p_subscription_type, left(p_token, 64), 'cancelled_by_user');
  return jsonb_build_object('outcome', 'cancelled', 'current_period_end', v_sub.current_period_end);
end;
$function$;

-- Schedules a move to a cheaper plan (same billing interval) from the next
-- billing date. Choosing the current plan again clears a scheduled change.
-- Returns the amount the server must set at PayFast. Server only.
create function public.billing_schedule_change(p_user_id uuid, p_subscription_type text, p_plan text, p_additional_leagues integer)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_sub   public.subscriptions;
  v_bp    public.billing_plans;
  v_extra integer := coalesce(p_additional_leagues, 0);
  v_amt   integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rackstats.billing:' || p_user_id::text, 0));
  select * into v_sub from public.subscriptions s
   where s.user_id = p_user_id and s.subscription_type = p_subscription_type for update;
  if not found or v_sub.provider_subscription_id is null or v_sub.status <> 'active'
     or rackstats_private.subscription_effective_status(v_sub.status, v_sub.current_period_end, v_sub.grace_until) not in ('active', 'renewal_due') then
    raise exception 'You need an active paid plan to change it.';
  end if;
  select * into v_bp from public.billing_plans bp
   where bp.plan = p_plan and bp.billing_interval = v_sub.billing_interval and bp.is_active
     and bp.subscription_type = p_subscription_type;
  if not found then
    raise exception 'That plan is not available with your billing interval.';
  end if;
  if v_extra < 0 or v_extra > v_bp.max_additional_leagues then
    raise exception 'Additional leagues must be between 0 and %.', v_bp.max_additional_leagues;
  end if;
  v_amt := v_bp.amount_cents + v_extra * coalesce(v_bp.additional_league_cents, 0);

  if v_bp.plan = v_sub.plan and v_extra = v_sub.additional_leagues then
    update public.subscriptions s set scheduled_plan = null, scheduled_additional_leagues = null,
           scheduled_amount_cents = null, updated_at = now() where s.id = v_sub.id;
    return jsonb_build_object('outcome', 'schedule_cleared', 'token', v_sub.provider_subscription_id, 'amount_cents', v_sub.amount_cents);
  end if;
  if v_amt >= v_sub.amount_cents then
    raise exception 'That is an upgrade: choose it from the plans to pay and start it now.';
  end if;
  update public.subscriptions s set scheduled_plan = v_bp.plan, scheduled_additional_leagues = v_extra,
         scheduled_amount_cents = v_amt, updated_at = now() where s.id = v_sub.id;
  return jsonb_build_object('outcome', 'scheduled', 'token', v_sub.provider_subscription_id, 'amount_cents', v_amt,
                            'previous_amount_cents', v_sub.amount_cents, 'effective_from', v_sub.current_period_end);
end;
$function$;

-- Undoes a scheduled change when PayFast refused the amount update. Server only.
create function public.billing_clear_scheduled_change(p_user_id uuid, p_subscription_type text)
 returns void
 language sql
 security definer
 set search_path to ''
as $function$
  update public.subscriptions s set scheduled_plan = null, scheduled_additional_leagues = null,
         scheduled_amount_cents = null, updated_at = now()
   where s.user_id = p_user_id and s.subscription_type = p_subscription_type;
$function$;

-- Records the result of a provider API call made by the server (no payload).
create function public.billing_log_provider_call(p_user_id uuid, p_action text, p_token text, p_outcome text)
 returns void
 language sql
 security definer
 set search_path to ''
as $function$
  insert into public.billing_events (provider, event_key, kind, user_id, provider_subscription_id, outcome, detail)
  values ('payfast', 'api:' || left(coalesce(p_action, ''), 40) || ':' || gen_random_uuid()::text, 'provider_api',
          p_user_id, left(p_token, 64), left(coalesce(p_outcome, ''), 80), left(p_action, 40));
$function$;

-- -----------------------------------------------------------------------------
-- 9. Function privileges
-- -----------------------------------------------------------------------------
revoke all on function public.billing_catalog() from public, anon, authenticated, service_role;
revoke all on function public.my_billing_status() from public, anon, authenticated, service_role;
revoke all on function public.billing_create_checkout(text, text, integer) from public, anon, authenticated, service_role;
revoke all on function public.get_player_insights(uuid) from public, anon, authenticated, service_role;
revoke all on function public.billing_apply_payfast_event(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.billing_get_subscription(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.billing_mark_cancelled(uuid, text, text) from public, anon, authenticated, service_role;
revoke all on function public.billing_schedule_change(uuid, text, text, integer) from public, anon, authenticated, service_role;
revoke all on function public.billing_clear_scheduled_change(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.billing_log_provider_call(uuid, text, text, text) from public, anon, authenticated, service_role;

grant execute on function public.billing_catalog() to anon, authenticated, service_role;
grant execute on function public.my_billing_status() to authenticated;
grant execute on function public.billing_create_checkout(text, text, integer) to authenticated;
grant execute on function public.get_player_insights(uuid) to authenticated;
grant execute on function public.billing_apply_payfast_event(jsonb) to service_role;
grant execute on function public.billing_get_subscription(uuid, text) to service_role;
grant execute on function public.billing_mark_cancelled(uuid, text, text) to service_role;
grant execute on function public.billing_schedule_change(uuid, text, text, integer) to service_role;
grant execute on function public.billing_clear_scheduled_change(uuid, text) to service_role;
grant execute on function public.billing_log_provider_call(uuid, text, text, text) to service_role;

-- -----------------------------------------------------------------------------
-- 10. Self-check (aborts the whole migration if anything is off)
-- -----------------------------------------------------------------------------
do $check$
begin
  if exists (select 1 from information_schema.role_table_grants g
              where g.table_schema = 'public'
                and g.table_name in ('subscriptions', 'billing_plans', 'billing_settings', 'billing_checkouts', 'billing_events')
                and g.grantee in ('anon', 'PUBLIC')) then
    raise exception 'ABORTED: self-check failed (anon/PUBLIC still hold billing table privileges). Nothing was changed.';
  end if;
  if exists (select 1 from information_schema.role_table_grants g
              where g.table_schema = 'public'
                and g.table_name in ('subscriptions', 'billing_plans', 'billing_settings', 'billing_checkouts', 'billing_events')
                and g.grantee = 'authenticated'
                and not (g.table_name = 'subscriptions' and g.privilege_type = 'SELECT')) then
    raise exception 'ABORTED: self-check failed (authenticated holds billing write privileges). Nothing was changed.';
  end if;
  if has_function_privilege('authenticated', 'public.billing_apply_payfast_event(jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.billing_apply_payfast_event(jsonb)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.billing_mark_cancelled(uuid,text,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.billing_schedule_change(uuid,text,text,integer)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.billing_log_provider_call(uuid,text,text,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.billing_get_subscription(uuid,text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.billing_create_checkout(text,text,integer)', 'EXECUTE')
     or has_function_privilege('anon', 'public.my_billing_status()', 'EXECUTE') then
    raise exception 'ABORTED: self-check failed (server-only billing functions are callable by API roles). Nothing was changed.';
  end if;
  if (select count(*) from public.billing_plans) <> 4 then
    raise exception 'ABORTED: self-check failed (billing plans). Nothing was changed.';
  end if;
  if not has_function_privilege('authenticated', 'public.create_league(text,text)', 'EXECUTE') then
    raise exception 'ABORTED: self-check failed (create_league no longer executable). Nothing was changed.';
  end if;
end
$check$;

commit;
