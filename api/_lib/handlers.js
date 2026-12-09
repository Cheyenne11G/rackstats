// Billing request handlers, written as plain functions of (request, deps) so
// they can be tested without Vercel, Supabase or PayFast. The thin files in
// api/billing/ adapt them to Vercel's (req, res).
import {
  buildSubscriptionCheckout, notificationParamString, notificationSignature, safeEqualHex,
  randToCents, payfastIps, confirmWithPayfast, payfastSubscriptionCall
} from './payfast.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLANS = new Set(['player_pro', 'organiser_pro', 'club']);
const INTERVALS = new Set(['monthly', 'annual']);
const TYPES = new Set(['player', 'organiser']);

const reply = (status, json) => ({ status, json });
const unavailable = () => reply(503, { error: 'billing_unavailable', message: 'Payments are not available yet.' });

// Postgres errors raised by our functions carry a human-readable message.
const dbMessage = (error, fallback) =>
  (error && typeof error.message === 'string' && error.message.length < 300) ? error.message : fallback;

function bearer(headers) {
  const h = headers?.authorization || headers?.Authorization || '';
  const m = /^Bearer\s+([A-Za-z0-9._-]+)$/.exec(String(h).trim());
  return m ? m[1] : null;
}

async function authenticate(headers, deps) {
  const jwt = bearer(headers);
  if (!jwt) return { error: reply(401, { error: 'unauthenticated', message: 'Please sign in again.' }) };
  const { data, error } = await deps.admin().auth.getUser(jwt);
  if (error || !data?.user?.id) return { error: reply(401, { error: 'unauthenticated', message: 'Please sign in again.' }) };
  return { jwt, user: data.user };
}

// POST /api/billing/checkout  { plan, billingInterval, additionalLeagues }
// Creates a pending checkout AS THE USER (the database computes the price)
// and returns the signed PayFast form. Grants nothing.
export async function handleCheckout({ method, headers, body }, deps) {
  if (method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  const config = deps.config();
  if (!config) return unavailable();
  const auth = await authenticate(headers, deps);
  if (auth.error) return auth.error;

  const plan = body?.plan;
  const billingInterval = body?.billingInterval;
  const extra = body?.additionalLeagues ?? 0;
  if (!PLANS.has(plan) || !INTERVALS.has(billingInterval) || !Number.isInteger(extra) || extra < 0 || extra > 100) {
    return reply(400, { error: 'invalid_request', message: 'Choose a valid plan.' });
  }
  const { data, error } = await deps.asUser(auth.jwt).rpc('billing_create_checkout', {
    p_plan: plan, p_billing_interval: billingInterval, p_additional_leagues: extra
  });
  if (error) return reply(400, { error: 'checkout_refused', message: dbMessage(error, 'The checkout could not be started.') });
  const checkout = Array.isArray(data) ? data[0] : data;
  if (!checkout?.checkout_id || !UUID.test(checkout.checkout_id) || !Number.isInteger(checkout.amount_cents)) {
    return reply(500, { error: 'checkout_failed', message: 'The checkout could not be started.' });
  }
  if (checkout.currency !== 'ZAR') return reply(500, { error: 'checkout_failed', message: 'Unsupported currency.' });
  const form = buildSubscriptionCheckout({ config, checkout, buyerEmail: auth.user.email, baseUrl: config.baseUrl });
  return reply(200, { action: form.action, fields: form.fields, amount_cents: checkout.amount_cents });
}

// POST /api/billing/notify  (PayFast ITN, application/x-www-form-urlencoded)
// Only a notification that passes ALL checks reaches the database:
//   1 signature (passphrase), 2 merchant id, 3 source host, 4 PayFast server
//   confirmation, 5 amount format, 6 currency (if sent) = ZAR.
// The database then checks the checkout, the amount and the token owner, and
// records the event once (idempotent).
export async function handleNotify({ method, rawBody, ip }, deps) {
  if (method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  const config = deps.config();
  if (!config) return unavailable();
  if (typeof rawBody !== 'string' || rawBody.length === 0 || rawBody.length > 20000) {
    return reply(400, { error: 'invalid_notification' });
  }
  const reject = reason => {
    deps.log?.('billing notify rejected', reason);  // reason only, never the payload
    return reply(400, { error: 'invalid_notification' });
  };
  // The signature covers only the fields BEFORE "signature". Use only those,
  // so nothing unsigned (a field appended after the signature, or a repeated
  // field) can stand in for a signed value.
  const pairs = [...new URLSearchParams(rawBody)];
  const sigAt = pairs.findIndex(([k]) => k === 'signature');
  if (sigAt < 1) return reject('format');
  const signed = pairs.slice(0, sigAt);
  if (new Set(pairs.map(([k]) => k)).size !== pairs.length) return reject('format');
  const data = { ...Object.fromEntries(signed), signature: pairs[sigAt][1] };

  const expected = notificationSignature(pairs, config.passphrase);
  if (!safeEqualHex(String(data.signature || '').toLowerCase(), expected)) return reject('signature');
  if (data.merchant_id !== config.merchantId) return reject('merchant');
  const ips = await deps.payfastIps();
  if (!ip || !ips.has(ip)) return reject('source');
  if (!(await deps.confirm({ mode: config.mode, paramString: notificationParamString(pairs) }))) return reject('confirmation');
  if (data.currency !== undefined && data.currency !== 'ZAR') return reject('currency');
  const amountCents = randToCents(data.amount_gross);
  const status = String(data.payment_status || '').toUpperCase();
  if (status === 'COMPLETE' && amountCents === null) return reject('amount');
  if (!data.pf_payment_id && !data.token) return reject('identifiers');

  const event = {
    event_key: `${data.pf_payment_id || 'token:' + data.token}:${status}`,
    payment_status: status,
    m_payment_id: data.m_payment_id || '',
    pf_payment_id: data.pf_payment_id || '',
    token: data.token || '',
    amount_cents: amountCents
  };
  const admin = deps.admin();
  const { data: result, error } = await admin.rpc('billing_apply_payfast_event', { p_event: event });
  if (error) {
    deps.log?.('billing notify: database error');
    return reply(500, { error: 'not_processed' });  // PayFast retries
  }
  if (result?.cancel_token) {
    // A replaced subscription must stop billing at PayFast.
    let outcome = 'cancelled_superseded';
    try {
      await deps.payfastCall({ config, token: result.cancel_token, action: 'cancel' });
    } catch {
      outcome = 'cancel_superseded_failed';
    }
    await admin.rpc('billing_log_provider_call', {
      p_user_id: result.user_id ?? null, p_action: 'cancel', p_token: result.cancel_token, p_outcome: outcome
    });
  }
  return reply(200, { received: true, outcome: result?.outcome ?? null });
}

// POST /api/billing/manage  { action: 'cancel' | 'change', subscriptionType, plan, additionalLeagues }
//   cancel: PayFast stops future billing first; then the plan is marked
//           cancelled and stays usable until the end of the paid period.
//   change: a cheaper plan from the next billing date (PayFast amount updated).
export async function handleManage({ method, headers, body }, deps) {
  if (method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  const config = deps.config();
  if (!config) return unavailable();
  const auth = await authenticate(headers, deps);
  if (auth.error) return auth.error;
  const type = body?.subscriptionType;
  if (!TYPES.has(type)) return reply(400, { error: 'invalid_request', message: 'Unknown subscription.' });
  const admin = deps.admin();
  const userId = auth.user.id;

  const { data: sub, error: subErr } = await admin.rpc('billing_get_subscription', { p_user_id: userId, p_subscription_type: type });
  if (subErr) return reply(500, { error: 'failed', message: 'Your subscription could not be loaded.' });
  if (!sub || sub.payment_provider !== 'payfast' || !sub.token) {
    return reply(400, { error: 'no_subscription', message: 'You have no paid subscription to manage.' });
  }

  if (body?.action === 'cancel') {
    if (sub.status === 'cancelled' || sub.effective_status === 'expired') {
      return reply(400, { error: 'already_cancelled', message: 'This subscription is already cancelled.' });
    }
    try {
      await deps.payfastCall({ config, token: sub.token, action: 'cancel' });
    } catch {
      await admin.rpc('billing_log_provider_call', { p_user_id: userId, p_action: 'cancel', p_token: sub.token, p_outcome: 'failed' });
      return reply(502, { error: 'provider_failed', message: 'PayFast could not cancel the subscription. Nothing was changed; please try again.' });
    }
    const { data, error } = await admin.rpc('billing_mark_cancelled', { p_user_id: userId, p_subscription_type: type, p_token: sub.token });
    if (error) {
      // PayFast also sends a CANCELLED notification, which completes this.
      return reply(202, { outcome: 'cancel_pending', message: 'Cancelled at PayFast; your account will update shortly.' });
    }
    return reply(200, { outcome: 'cancelled', current_period_end: data?.current_period_end ?? null });
  }

  if (body?.action === 'change') {
    const plan = body?.plan;
    const extra = body?.additionalLeagues ?? 0;
    if (!PLANS.has(plan) || !Number.isInteger(extra) || extra < 0 || extra > 100) {
      return reply(400, { error: 'invalid_request', message: 'Choose a valid plan.' });
    }
    const { data: change, error } = await admin.rpc('billing_schedule_change', {
      p_user_id: userId, p_subscription_type: type, p_plan: plan, p_additional_leagues: extra
    });
    if (error) return reply(400, { error: 'change_refused', message: dbMessage(error, 'The plan could not be changed.') });
    try {
      await deps.payfastCall({ config, token: change.token, action: 'update', body: { amount: change.amount_cents } });
    } catch {
      // PayFast still charges what it charged before, so put the schedule back
      // exactly as it was (a renewal must keep matching an expected amount).
      const restored = sub.scheduled_plan
        ? await admin.rpc('billing_schedule_change', {
          p_user_id: userId, p_subscription_type: type,
          p_plan: sub.scheduled_plan, p_additional_leagues: sub.scheduled_additional_leagues ?? 0
        })
        : await admin.rpc('billing_clear_scheduled_change', { p_user_id: userId, p_subscription_type: type });
      if (restored.error) deps.log?.('billing manage: could not restore the previous schedule');
      await admin.rpc('billing_log_provider_call', {
        p_user_id: userId, p_action: 'update', p_token: change.token,
        p_outcome: restored.error ? 'failed_restore_failed' : 'failed'
      });
      return reply(502, { error: 'provider_failed', message: 'PayFast could not update the subscription. Nothing was changed; please try again.' });
    }
    await admin.rpc('billing_log_provider_call', { p_user_id: userId, p_action: 'update', p_token: change.token, p_outcome: change.outcome });
    return reply(200, { outcome: change.outcome, amount_cents: change.amount_cents, effective_from: change.effective_from ?? null });
  }

  return reply(400, { error: 'invalid_request', message: 'Unknown action.' });
}

// Production dependencies (real Supabase, PayFast, DNS).
export async function productionDeps() {
  const { loadBillingConfig, BillingConfigError } = await import('./config.js');
  let config = null;
  try {
    config = loadBillingConfig();
  } catch (err) {
    if (!(err instanceof BillingConfigError)) throw err;
    console.warn('billing disabled:', err.problems?.join('; '));
  }
  const { createClient } = await import('@supabase/supabase-js');
  const opts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
  let adminClient = null;
  return {
    config: () => config,
    admin: () => (adminClient ??= createClient(config.supabaseUrl, config.secretKey, opts)),
    asUser: jwt => createClient(config.supabaseUrl, config.publishableKey, {
      ...opts, global: { headers: { Authorization: `Bearer ${jwt}` } }
    }),
    payfastIps: () => payfastIps(),
    confirm: args => confirmWithPayfast(args),
    payfastCall: args => payfastSubscriptionCall(args),
    log: (...a) => console.warn(...a)
  };
}
