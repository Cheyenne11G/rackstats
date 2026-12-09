// PayFast protocol helpers (server only). Mirrors PayFast's official PHP SDK
// (github.com/PayFast/payfast-php-sdk: Auth.php, CustomIntegration.php,
// Notification.php, PayFastApi.php). No secrets are logged or returned.
import { createHash } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';

export const PAYFAST_HOSTS = {
  live: 'https://www.payfast.co.za',
  sandbox: 'https://sandbox.payfast.co.za'
};
export const PAYFAST_API_BASE = 'https://api.payfast.co.za';
// Hosts PayFast sends notifications from (SDK Notification::pfValidIP).
export const PAYFAST_NOTIFY_HOSTS = ['www.payfast.co.za', 'sandbox.payfast.co.za', 'w1w.payfast.co.za', 'w2w.payfast.co.za'];
// Billing frequency codes: 3 = monthly, 6 = annual.
export const FREQUENCY = { monthly: '3', annual: '6' };

const md5 = s => createHash('md5').update(s, 'utf8').digest('hex');

// PHP urlencode(): RFC 1738 style, spaces as '+', uppercase hex, and
// !'()*~ encoded too (encodeURIComponent leaves those alone).
export function phpUrlencode(value) {
  return encodeURIComponent(String(value))
    .replace(/%20/g, '+')
    .replace(/[!'()*~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

// Checkout signature (Auth::generateSignature): fields in the order they are
// posted, empty values skipped, values trimmed, passphrase last, MD5.
export function checkoutSignature(fields, passphrase) {
  const parts = [];
  for (const [k, v] of fields) {
    if (k === 'signature') continue;
    const t = v === undefined || v === null ? '' : String(v).trim();
    if (t === '') continue;
    parts.push(`${k}=${phpUrlencode(t)}`);
  }
  if (passphrase) parts.push(`passphrase=${phpUrlencode(String(passphrase).trim())}`);
  return md5(parts.join('&'));
}

// The exact parameter string of a notification: every posted field in posted
// order up to (not including) "signature", values urlencoded, not trimmed.
export function notificationParamString(pairs) {
  const parts = [];
  for (const [k, v] of pairs) {
    if (k === 'signature') break;
    parts.push(`${k}=${phpUrlencode(v)}`);
  }
  return parts.join('&');
}

export function notificationSignature(pairs, passphrase) {
  let s = notificationParamString(pairs);
  if (passphrase) s += `&passphrase=${phpUrlencode(passphrase)}`;
  return md5(s);
}

// Constant-time comparison of two hex digests.
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// "149.00" -> 14900. Strict: no floats, no signs, at most 2 decimals.
export function randToCents(value) {
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0'));
}

export const centsToRand = cents => {
  if (!Number.isInteger(cents) || cents < 0) throw new Error('invalid amount');
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
};

// The notification URL. On a protected Vercel Preview (sandbox only, enforced
// in config.js) it carries a dedicated protection-bypass secret, because
// PayFast cannot send custom headers. Only the notification needs it: the
// buyer's browser returns to the Preview with its own Vercel login.
export function notifyUrl(baseUrl, bypass) {
  const url = `${baseUrl}/api/billing/notify`;
  return bypass ? `${url}?x-vercel-protection-bypass=${encodeURIComponent(bypass)}` : url;
}

// Builds the signed checkout form for a subscription. Field order follows
// PayFast's attribute order; the browser only posts it, it cannot change it
// without breaking the signature.
export function buildSubscriptionCheckout({ config, checkout, buyerEmail, baseUrl }) {
  const amount = centsToRand(checkout.amount_cents);
  const fields = [
    ['merchant_id', config.merchantId],
    ['merchant_key', config.merchantKey],
    ['return_url', `${baseUrl}/?billing=return`],
    ['cancel_url', `${baseUrl}/?billing=cancelled`],
    ['notify_url', notifyUrl(baseUrl, config.notifyBypass)],
    ['email_address', buyerEmail || ''],
    ['m_payment_id', checkout.checkout_id],
    ['amount', amount],
    ['item_name', String(checkout.item_name).slice(0, 100)],
    ['custom_str1', checkout.subscription_type],
    ['subscription_type', '1'],
    ['recurring_amount', amount],
    ['frequency', FREQUENCY[checkout.billing_interval]],
    ['cycles', '0']
  ].filter(([, v]) => v !== '' && v !== undefined && v !== null);
  if (!FREQUENCY[checkout.billing_interval]) throw new Error('unsupported billing interval');
  const signature = checkoutSignature(fields, config.passphrase);
  return {
    action: `${PAYFAST_HOSTS[config.mode]}/eng/process`,
    fields: [...fields, ['signature', signature]]
  };
}

// Resolves the IPs of PayFast's notification hosts (cached briefly).
let ipCache = { at: 0, ips: null };
export async function payfastIps({ lookup = dnsPromises.lookup, now = Date.now } = {}) {
  if (ipCache.ips && now() - ipCache.at < 10 * 60 * 1000) return ipCache.ips;
  const ips = new Set();
  for (const host of PAYFAST_NOTIFY_HOSTS) {
    try {
      for (const r of await lookup(host, { all: true })) ips.add(r.address);
    } catch { /* a host that does not resolve simply adds nothing */ }
  }
  ipCache = { at: now(), ips };
  return ips;
}
export const _resetIpCache = () => { ipCache = { at: 0, ips: null }; };

// Server confirmation (Notification::pfValidServerConfirmation): POST the
// parameter string back; PayFast answers exactly "VALID".
export async function confirmWithPayfast({ mode, paramString, fetchImpl = fetch }) {
  const res = await fetchImpl(`${PAYFAST_HOSTS[mode]}/eng/query/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: paramString
  });
  const text = (await res.text()).trim();
  return res.ok && text === 'VALID';
}

// API signature (Auth::generateApiSignature): headers + body + passphrase,
// sorted by key, urlencoded, MD5.
export function apiSignature(values, passphrase) {
  const all = { ...values };
  if (passphrase) all.passphrase = passphrase;
  return md5(Object.keys(all).filter(k => k !== 'signature').sort()
    .map(k => `${k}=${phpUrlencode(all[k])}`).join('&'));
}

const isoTimestamp = (d = new Date()) => {
  // date("Y-m-d\TH:i:sO") in UTC, e.g. 2026-12-09T10:00:00+0000
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+0000`;
};

// Subscriptions API: cancel and update (amount in cents). Throws on failure.
export async function payfastSubscriptionCall({ config, token, action, body, fetchImpl = fetch, now = () => new Date() }) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(token || ''))) throw new Error('invalid subscription token');
  const method = action === 'update' ? 'PATCH' : 'PUT';
  if (!['cancel', 'update'].includes(action)) throw new Error('unsupported action');
  const headers = { 'merchant-id': config.merchantId, version: 'v1', timestamp: isoTimestamp(now()) };
  const payload = body || {};
  headers.signature = apiSignature({ ...headers, ...payload }, config.passphrase);
  const url = `${PAYFAST_API_BASE}/subscriptions/${encodeURIComponent(token)}/${action}${config.mode === 'sandbox' ? '?testing=true' : ''}`;
  const res = await fetchImpl(url, {
    method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: action === 'update' ? JSON.stringify(payload) : undefined
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok || (json && json.status && String(json.status).toLowerCase() !== 'success')) {
    const err = new Error(`PayFast ${action} failed (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return json;
}
