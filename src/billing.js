// Subscriptions and payments — browser side. The browser NEVER decides what a
// user has paid for: plans come from the database (my_billing_status), prices
// from billing_catalog, and a plan only changes after PayFast's verified
// notification reaches the server. Returning from PayFast changes nothing.

// Plan copy (features). Prices are NOT here: they come from billing_catalog.
export const PLAN_COPY = {
  player_free: {
    label: 'Player Free',
    blurb: 'Everything you need to play in your league.',
    features: ['Join leagues', 'Fixtures, results and standings', 'Submit, confirm and dispute results', 'Your player statistics and recent form']
  },
  player_pro: {
    label: 'Player Premium',
    blurb: 'Get more from your game with advanced insights.',
    features: ['Everything in Player Free', 'Signature stats: breaks, run-outs, pots', 'Break and pot success rates', 'Head-to-head records', 'Advanced trends: monthly win rate and streaks']
  },
  organiser_free: {
    label: 'Organiser Free',
    blurb: 'Run your first league at no cost.',
    features: ['Own and manage 1 league', 'Fixtures, results review and standings', 'Teams, players and venues', 'Opening stats and player archive']
  },
  organiser_pro: {
    label: 'Organiser',
    blurb: 'For organisers running several leagues.',
    features: ['Everything in Organiser Free', 'Own up to 3 leagues', 'Add more leagues at R100/month each']
  },
  club: {
    label: 'Club',
    blurb: 'For established clubs.',
    features: ['Everything in Organiser', 'Unlimited leagues']
  }
};

export const formatRand = cents => {
  if (!Number.isInteger(cents)) return '';
  const r = cents / 100;
  return `R${Number.isInteger(r) ? r : r.toFixed(2)}`;
};

export const formatDate = iso => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
};

export const STATUS_TEXT = {
  active: 'Active',
  renewal_due: 'Renewal due',
  past_due: 'Payment failed',
  cancelled: 'Cancelled',
  pending: 'Pending',
  expired: 'Expired'
};

// One sentence explaining a subscription's state.
export function describeSubscription(sub, graceDays) {
  if (!sub) return '';
  const end = formatDate(sub.current_period_end);
  switch (sub.effective_status) {
    case 'active':
      if (sub.scheduled_plan) {
        return `Renews ${end}. Changes to ${PLAN_COPY[sub.scheduled_plan]?.label ?? sub.scheduled_plan}` +
          `${sub.scheduled_additional_leagues ? ` + ${sub.scheduled_additional_leagues} extra` : ''} (${formatRand(sub.scheduled_amount_cents)}) from then.`;
      }
      return end ? `Renews ${end}.` : 'Active.';
    case 'renewal_due':
      return `Your renewal on ${end} has not been confirmed yet. Your plan stays active for up to ${graceDays ?? 7} days while PayFast retries.`;
    case 'past_due':
      return `Your last payment failed. Your plan stays active until ${formatDate(sub.grace_until)}; please update your card at PayFast.`;
    case 'cancelled':
      return `Cancelled. You keep your plan until ${end}, then it ends. You will not be charged again.`;
    case 'expired':
      return 'This plan has ended. Choose a plan below to subscribe again.';
    default:
      return '';
  }
}

export function subscriptionOf(status, type) {
  return status?.subscriptions?.find(s => s.subscription_type === type) ?? null;
}

// A subscription that is still giving the user its plan.
export const isEntitledStatus = s => ['active', 'renewal_due', 'past_due', 'cancelled'].includes(s?.effective_status);

export const priceOf = (catalog, plan, interval) =>
  catalog?.find(p => p.plan === plan && p.billing_interval === interval) ?? null;

export const checkoutAmount = (catalogRow, additionalLeagues = 0) =>
  catalogRow ? catalogRow.amount_cents + additionalLeagues * (catalogRow.additional_league_cents ?? 0) : null;

// What the plan card button should do for a target plan.
//   'subscribe'  no plan (or ended / cancelled): new checkout
//   'upgrade'    costs more than the current plan: new checkout, starts now
//   'downgrade'  cheaper, same interval: scheduled for the next billing date
//   'current'    already on it
//   'unavailable' cheaper on another interval (cancel, then resubscribe)
export function planAction({ current, plan, interval, additionalLeagues = 0, amountCents }) {
  if (!current || !['active', 'renewal_due', 'past_due'].includes(current.effective_status)) return 'subscribe';
  if (current.plan === plan && current.billing_interval === interval && current.additional_leagues === additionalLeagues) return 'current';
  if (amountCents > current.amount_cents) return 'upgrade';
  if (current.billing_interval === interval && current.effective_status !== 'past_due') return 'downgrade';
  return 'unavailable';
}

export async function loadBilling(client) {
  const [status, catalog] = await Promise.all([client.rpc('my_billing_status'), client.rpc('billing_catalog')]);
  if (status.error) return { ok: false, error: status.error.message || 'Your plan could not be loaded.' };
  if (catalog.error) return { ok: false, error: catalog.error.message || 'Prices could not be loaded.' };
  return { ok: true, status: status.data, catalog: catalog.data ?? [] };
}

async function postJson(fetchImpl, path, accessToken, body) {
  let res;
  try {
    res = await fetchImpl(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify(body)
    });
  } catch {
    return { ok: false, error: 'Could not reach the server. Check your connection and try again.' };
  }
  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) return { ok: false, status: res.status, error: json?.message || 'The request failed. Please try again.' };
  return { ok: true, data: json };
}

// Only PayFast's own checkout pages are accepted as a form target.
const ALLOWED_ACTIONS = ['https://www.payfast.co.za/eng/process', 'https://sandbox.payfast.co.za/eng/process'];

export async function startCheckout({ fetchImpl = fetch, accessToken, plan, billingInterval, additionalLeagues = 0 }) {
  const r = await postJson(fetchImpl, '/api/billing/checkout', accessToken, { plan, billingInterval, additionalLeagues });
  if (!r.ok) return r;
  if (!ALLOWED_ACTIONS.includes(r.data?.action) || !Array.isArray(r.data?.fields)) {
    return { ok: false, error: 'The payment page could not be opened.' };
  }
  return { ok: true, action: r.data.action, fields: r.data.fields };
}

// Posts the signed form to PayFast (full-page navigation).
export function submitPaymentForm(doc, action, fields) {
  const form = doc.createElement('form');
  form.method = 'POST';
  form.action = action;
  form.style.display = 'none';
  for (const [name, value] of fields) {
    const input = doc.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  doc.body.appendChild(form);
  form.submit();
}

export const cancelSubscription = ({ fetchImpl = fetch, accessToken, subscriptionType }) =>
  postJson(fetchImpl, '/api/billing/manage', accessToken, { action: 'cancel', subscriptionType });

export const changeSubscription = ({ fetchImpl = fetch, accessToken, subscriptionType, plan, additionalLeagues = 0 }) =>
  postJson(fetchImpl, '/api/billing/manage', accessToken, { action: 'change', subscriptionType, plan, additionalLeagues });

export async function loadInsights(client, playerId) {
  const { data, error } = await client.rpc('get_player_insights', { p_player_id: playerId });
  if (error) {
    const premium = error.hint === 'premium_required' || /Player Premium is required/.test(error.message || '');
    return { ok: false, premiumRequired: premium, error: premium ? null : (error.message || 'Insights could not be loaded.') };
  }
  return { ok: true, insights: data };
}

export const HISTORY_TEXT = {
  activated: 'Subscription started',
  renewed: 'Renewal payment',
  payment_failed: 'Payment failed',
  checkout_failed: 'Payment failed',
  cancelled: 'Cancelled at PayFast',
  checkout_cancelled: 'Checkout cancelled',
  cancelled_by_user: 'Cancelled by you',
  superseded_payment: 'Payment on a replaced plan (refund review)'
};

// Reads ?billing=return|cancelled from the URL once and removes it.
export function takeBillingReturn(win) {
  try {
    const url = new URL(win.location.href);
    const v = url.searchParams.get('billing');
    if (!v) return null;
    url.searchParams.delete('billing');
    win.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash);
    return v === 'return' || v === 'cancelled' ? v : null;
  } catch {
    return null;
  }
}
