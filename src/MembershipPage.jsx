import React, { useEffect, useState } from 'react';
import {
  PLAN_COPY, STATUS_TEXT, HISTORY_TEXT, formatRand, formatDate, describeSubscription, subscriptionOf,
  priceOf, checkoutAmount, planAction, startCheckout, submitPaymentForm, cancelSubscription, changeSubscription
} from './billing.js';

// Membership page: current plans, prices (from the database), checkout,
// change and cancel. Every plan shown as active comes from my_billing_status.
export default function MembershipPage({ supabase, billing, reload, setToast, returnState, clearReturn }) {
  const [busy, setBusy] = useState(null);
  const [playerInterval, setPlayerInterval] = useState('monthly');
  const status = billing?.status;
  const catalog = billing?.catalog ?? [];
  const ent = status?.entitlements;
  const playerSub = subscriptionOf(status, 'player');
  const orgSub = subscriptionOf(status, 'organiser');
  const orgRow = priceOf(catalog, 'organiser_pro', 'monthly');
  const [extra, setExtra] = useState(0);

  useEffect(() => {
    if (orgSub?.plan === 'organiser_pro') setExtra(orgSub.additional_leagues ?? 0);
  }, [orgSub?.plan, orgSub?.additional_leagues]);

  // After returning from PayFast: poll until the verified notification arrives.
  useEffect(() => {
    if (returnState !== 'return') return undefined;
    let n = 0;
    const t = setInterval(() => {
      n += 1;
      reload();
      if (n >= 12) clearInterval(t);
    }, 5000);
    return () => clearInterval(t);
  }, [returnState]); // eslint-disable-line react-hooks/exhaustive-deps

  const token = async () => (await supabase.auth.getSession()).data?.session?.access_token;

  const run = async (key, fn) => {
    if (busy) return;
    setBusy(key);
    try {
      const accessToken = await token();
      if (!accessToken) { setToast('Please sign in again.'); return; }
      await fn(accessToken);
    } finally {
      setBusy(null);
    }
  };

  const choose = (type, plan, interval, additionalLeagues, amountCents) => {
    const current = type === 'player' ? playerSub : orgSub;
    const action = planAction({ current, plan, interval, additionalLeagues, amountCents });
    if (action === 'current' || action === 'unavailable') return;
    if (action === 'downgrade') {
      if (!window.confirm(`Change to ${PLAN_COPY[plan].label}${additionalLeagues ? ` + ${additionalLeagues} extra` : ''} for ${formatRand(amountCents)} from your next billing date (${formatDate(current.current_period_end)})? You keep your current plan until then.`)) return;
      return run(`${plan}`, async accessToken => {
        const r = await changeSubscription({ accessToken, subscriptionType: type, plan, additionalLeagues });
        if (!r.ok) { setToast(r.error); return; }
        setToast(r.data.outcome === 'schedule_cleared' ? 'Scheduled change removed.' : 'Plan change scheduled for your next billing date.');
        reload();
      });
    }
    if (action === 'upgrade' && !window.confirm(`Upgrade now for ${formatRand(amountCents)}? Your new plan starts as soon as PayFast confirms the payment, and your current plan's billing stops (no refund for the unused part).`)) return;
    return run(`${plan}`, async accessToken => {
      const r = await startCheckout({ accessToken, plan, billingInterval: interval, additionalLeagues });
      if (!r.ok) { setToast(r.error); return; }
      submitPaymentForm(document, r.action, r.fields);
    });
  };

  const cancel = (type, sub) => {
    if (!window.confirm(`Cancel ${PLAN_COPY[sub.plan]?.label ?? sub.plan}? You will not be charged again and keep the plan until ${formatDate(sub.current_period_end)}.`)) return;
    return run(`cancel-${type}`, async accessToken => {
      const r = await cancelSubscription({ accessToken, subscriptionType: type });
      if (!r.ok) { setToast(r.error); return; }
      setToast('Subscription cancelled.');
      reload();
    });
  };

  const button = (type, plan, interval, additionalLeagues, amountCents) => {
    const current = type === 'player' ? playerSub : orgSub;
    const action = planAction({ current, plan, interval, additionalLeagues, amountCents });
    const label = { subscribe: 'Subscribe', upgrade: 'Upgrade', downgrade: 'Change plan', current: 'Current plan', unavailable: 'Cancel first to switch' }[action];
    return (
      <button
        className={action === 'current' || action === 'unavailable' ? 'secondary-btn' : 'primary-btn'}
        disabled={!!busy || action === 'current' || action === 'unavailable' || amountCents == null}
        onClick={() => choose(type, plan, interval, additionalLeagues, amountCents)}
      >
        {busy === plan ? 'Please wait…' : label}
      </button>
    );
  };

  const currentCard = (type, sub, freeLabel) => (
    <div className="billing-current">
      <div>
        <span className="eyebrow">{type === 'player' ? 'PLAYER' : 'ORGANISER'}</span>
        <h3>{sub && sub.effective_status !== 'expired' ? (PLAN_COPY[sub.plan]?.label ?? sub.plan) : freeLabel}</h3>
        {sub && sub.effective_status !== 'expired' && (
          <p>
            <span className={`pill billing-status-${sub.effective_status}`}>{STATUS_TEXT[sub.effective_status] ?? sub.effective_status}</span>{' '}
            {formatRand(sub.amount_cents)} / {sub.billing_interval === 'annual' ? 'year' : 'month'}
            {sub.plan === 'organiser_pro' && sub.additional_leagues > 0 ? ` · ${sub.additional_leagues} extra league${sub.additional_leagues > 1 ? 's' : ''}` : ''}
          </p>
        )}
        {sub && <p className="muted-copy">{describeSubscription(sub, status?.grace_days)}</p>}
        {type === 'organiser' && ent && (
          <p className="muted-copy">
            Leagues you own: <strong>{ent.owned_leagues}</strong> of {ent.league_limit == null ? 'unlimited' : ent.league_limit}
            {ent.league_limit != null && ent.owned_leagues > ent.league_limit ? ' (leagues created earlier are kept)' : ''}
          </p>
        )}
      </div>
      {sub && ['active', 'renewal_due', 'past_due'].includes(sub.effective_status) && sub.status !== 'cancelled' && (
        <button className="secondary-btn" disabled={!!busy} onClick={() => cancel(type, sub)}>
          {busy === `cancel-${type}` ? 'Please wait…' : 'Cancel subscription'}
        </button>
      )}
    </div>
  );

  const playerRow = priceOf(catalog, 'player_pro', playerInterval);
  const clubRow = priceOf(catalog, 'club', 'monthly');
  const orgAmount = checkoutAmount(orgRow, extra);
  const history = status?.history ?? [];

  return (
    <div className="page-stack">
      <div className="section-title"><div><div className="eyebrow">RACKSTATS PLANS</div><h2>Membership</h2><p>Playing in a league is free. Paid plans add insights and more leagues.</p></div></div>

      {returnState === 'return' && (
        <div className="callout billing-notice" role="status">
          <div><strong>Thanks — we are confirming your payment with PayFast.</strong>
            <p>Your plan activates as soon as PayFast confirms the payment (usually within a minute). This page updates by itself.</p></div>
          <button onClick={clearReturn}>Dismiss</button>
        </div>
      )}
      {returnState === 'cancelled' && (
        <div className="callout billing-notice" role="status">
          <div><strong>Payment cancelled.</strong><p>Nothing was charged and your plan has not changed.</p></div>
          <button onClick={clearReturn}>Dismiss</button>
        </div>
      )}

      {billing?.error && <div className="callout billing-notice" role="alert"><div><strong>Your plan could not be loaded.</strong><p>{billing.error}</p></div><button onClick={reload}>Try again</button></div>}
      {!billing && <p className="muted-copy">Loading your plan…</p>}

      {status && (
        <div className="table-panel billing-current-grid">
          {currentCard('player', playerSub, 'Player Free')}
          {currentCard('organiser', orgSub, 'Organiser Free')}
        </div>
      )}

      <div className="table-panel">
        <div className="table-heading">
          <div><span className="eyebrow">PLAYER MEMBERSHIPS</span><h3>For the players</h3></div>
          <div className="segmented" role="group" aria-label="Billing interval">
            <button className={playerInterval === 'monthly' ? 'active' : ''} onClick={() => setPlayerInterval('monthly')}>Monthly</button>
            <button className={playerInterval === 'annual' ? 'active' : ''} onClick={() => setPlayerInterval('annual')}>Annual</button>
          </div>
        </div>
        <div className="membership-grid">
          <PlanCard copy={PLAN_COPY.player_free} price="R0" per="forever" />
          <PlanCard copy={PLAN_COPY.player_pro} featured
            price={playerRow ? formatRand(playerRow.amount_cents) : '…'} per={playerInterval === 'annual' ? 'year' : 'month'}
            note={playerInterval === 'annual' && playerRow && priceOf(catalog, 'player_pro', 'monthly')
              ? `Save ${formatRand(priceOf(catalog, 'player_pro', 'monthly').amount_cents * 12 - playerRow.amount_cents)} a year` : null}
            action={playerRow && button('player', 'player_pro', playerInterval, 0, playerRow.amount_cents)} />
        </div>
      </div>

      <div className="table-panel">
        <div className="table-heading"><div><span className="eyebrow">ORGANISER MEMBERSHIPS</span><h3>For league organisers</h3></div></div>
        <div className="membership-grid">
          <PlanCard copy={PLAN_COPY.organiser_free} price="R0" per="forever" />
          <PlanCard copy={PLAN_COPY.organiser_pro} featured
            price={orgAmount != null ? formatRand(orgAmount) : '…'} per="month"
            note={orgRow ? `${orgRow.included_leagues} leagues included${extra ? ` + ${extra} extra` : ''}` : null}
            extra={orgRow && (
              <label className="billing-extra">
                Extra leagues ({formatRand(orgRow.additional_league_cents)}/month each)
                <span>
                  <button type="button" className="secondary-btn" aria-label="Fewer extra leagues" disabled={extra <= 0} onClick={() => setExtra(e => Math.max(0, e - 1))}>−</button>
                  <strong aria-live="polite">{extra}</strong>
                  <button type="button" className="secondary-btn" aria-label="More extra leagues" disabled={extra >= orgRow.max_additional_leagues} onClick={() => setExtra(e => Math.min(orgRow.max_additional_leagues, e + 1))}>+</button>
                </span>
              </label>
            )}
            action={orgRow && button('organiser', 'organiser_pro', 'monthly', extra, orgAmount)} />
          <PlanCard copy={PLAN_COPY.club}
            price={clubRow ? formatRand(clubRow.amount_cents) : '…'} per="month"
            action={clubRow && button('organiser', 'club', 'monthly', 0, clubRow.amount_cents)} />
        </div>
      </div>

      {history.length > 0 && (
        <div className="table-panel">
          <div className="table-heading"><div><span className="eyebrow">BILLING HISTORY</span><h3>Payments and changes</h3></div></div>
          <div className="billing-history">
            {history.map((h, i) => (
              <div className="billing-history-row" key={i}>
                <span>{formatDate(h.created_at)}</span>
                <span>{HISTORY_TEXT[h.outcome] ?? h.outcome}{h.subscription_type ? ` · ${h.subscription_type}` : ''}</span>
                <strong>{h.amount_cents ? formatRand(h.amount_cents) : ''}</strong>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="muted-copy billing-footnote">
        Payments are processed securely by PayFast in South African rand. Subscriptions renew automatically until you cancel.
        Cancelling stops future payments; you keep your plan until the end of the period you paid for.
      </p>
    </div>
  );
}

function PlanCard({ copy, price, per, featured, note, extra, action }) {
  return (
    <div className={featured ? 'membership-card featured' : 'membership-card'}>
      <h3>{copy.label}</h3>
      <div className="membership-price">{price} <small>/ {per}</small></div>
      {note && <span className="pill">{note}</span>}
      <p>{copy.blurb}</p>
      <ul>{copy.features.map(f => <li key={f}>{f}</li>)}</ul>
      {extra}
      {action}
    </div>
  );
}
