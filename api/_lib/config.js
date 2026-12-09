// Server-side billing configuration (Vercel functions only — never bundled
// into the browser app). Fails closed: if anything is missing or unsafe,
// billing is reported as unavailable and no payment can start.
//
// Required server environment variables (no VITE_ prefix, never in the browser):
//   SUPABASE_URL                 https://<project-ref>.supabase.co
//   SUPABASE_PUBLISHABLE_KEY     sb_publishable_… (to act as the signed-in user)
//   SUPABASE_SECRET_KEY          sb_secret_… (server-only privileged calls)
//   PAYFAST_MODE                 sandbox | live
//   PAYFAST_MERCHANT_ID, PAYFAST_MERCHANT_KEY, PAYFAST_PASSPHRASE
//   APP_BASE_URL                 https://… (optional; defaults to https://$VERCEL_URL)
//   PAYFAST_LIVE_PAYMENTS        must be exactly "enabled" for PAYFAST_MODE=live
//   PAYFAST_NOTIFY_PROTECTION_BYPASS  optional, sandbox on Preview only: a
//                                dedicated Vercel "Protection Bypass for
//                                Automation" secret, added to notify_url so
//                                PayFast's notification can pass Vercel
//                                Authentication. Refused in live mode and on
//                                Production. Revoke it after sandbox testing.
import { LIVE_PROJECT_REF, projectRefFromUrl } from '../../src/env.js';

export class BillingConfigError extends Error {}

export function loadBillingConfig(env = process.env) {
  const problems = [];
  const need = name => {
    const v = env[name];
    if (!v || !String(v).trim()) problems.push(`${name} is not set`);
    return v ? String(v).trim() : '';
  };
  const supabaseUrl = need('SUPABASE_URL');
  const publishableKey = need('SUPABASE_PUBLISHABLE_KEY');
  const secretKey = need('SUPABASE_SECRET_KEY');
  const mode = need('PAYFAST_MODE');
  const merchantId = need('PAYFAST_MERCHANT_ID');
  const merchantKey = need('PAYFAST_MERCHANT_KEY');
  const passphrase = need('PAYFAST_PASSPHRASE');

  let projectRef = null;
  if (supabaseUrl) {
    try { projectRef = projectRefFromUrl(supabaseUrl); } catch { problems.push('SUPABASE_URL is not https://<ref>.supabase.co'); }
  }
  if (publishableKey && !publishableKey.startsWith('sb_publishable_')) problems.push('SUPABASE_PUBLISHABLE_KEY must be a publishable key');
  if (secretKey && !secretKey.startsWith('sb_secret_')) problems.push('SUPABASE_SECRET_KEY must be a secret key');
  if (mode && !['sandbox', 'live'].includes(mode)) problems.push('PAYFAST_MODE must be sandbox or live');
  if (merchantId && !/^\d{5,12}$/.test(merchantId)) problems.push('PAYFAST_MERCHANT_ID must be numeric');

  // Real money only with an explicit switch, and only against the Live database.
  // Sandbox payments never touch the Live database.
  if (mode === 'live') {
    if (env.PAYFAST_LIVE_PAYMENTS !== 'enabled') problems.push('PAYFAST_MODE=live requires PAYFAST_LIVE_PAYMENTS=enabled');
    if (projectRef && projectRef !== LIVE_PROJECT_REF) problems.push('PAYFAST_MODE=live may only be used with the Live project');
  }
  if (mode === 'sandbox' && projectRef === LIVE_PROJECT_REF) problems.push('sandbox payments may not use the Live project');
  // On Vercel, real payments only on a Production deployment.
  const vercelEnv = env.VERCEL_ENV ? String(env.VERCEL_ENV).trim() : '';
  if (mode === 'live' && vercelEnv && vercelEnv !== 'production') problems.push('PAYFAST_MODE=live is only allowed on a Production deployment');

  const notifyBypass = env.PAYFAST_NOTIFY_PROTECTION_BYPASS ? String(env.PAYFAST_NOTIFY_PROTECTION_BYPASS).trim() : '';
  if (notifyBypass) {
    if (mode !== 'sandbox') problems.push('PAYFAST_NOTIFY_PROTECTION_BYPASS is only allowed with PAYFAST_MODE=sandbox');
    if (vercelEnv === 'production') problems.push('PAYFAST_NOTIFY_PROTECTION_BYPASS is not allowed on Production');
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(notifyBypass)) problems.push('PAYFAST_NOTIFY_PROTECTION_BYPASS has an unexpected format');
  }

  let baseUrl = (env.APP_BASE_URL || (env.VERCEL_URL ? `https://${env.VERCEL_URL}` : '')).trim().replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(baseUrl)) problems.push('APP_BASE_URL (or VERCEL_URL) must be an https origin');

  if (problems.length) {
    const err = new BillingConfigError('Billing is not configured');
    err.problems = problems;  // names only, never values
    throw err;
  }
  return { supabaseUrl, publishableKey, secretKey, mode, merchantId, merchantKey, passphrase, baseUrl, projectRef, notifyBypass: notifyBypass || null };
}
