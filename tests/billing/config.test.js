// Billing server configuration fails closed (api/_lib/config.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadBillingConfig, BillingConfigError } from '../../api/_lib/config.js';
import { LIVE_PROJECT_REF, STAGING_PROJECT_REF } from '../../src/env.js';

const base = {
  SUPABASE_URL: `https://${STAGING_PROJECT_REF}.supabase.co`,
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SUPABASE_SECRET_KEY: 'sb_secret_test',
  PAYFAST_MODE: 'sandbox',
  PAYFAST_MERCHANT_ID: '10000100',
  PAYFAST_MERCHANT_KEY: 'key',
  PAYFAST_PASSPHRASE: 'pass',
  VERCEL_URL: 'rackstats-git-branch.vercel.app'
};
const problems = env => {
  try { loadBillingConfig(env); return []; } catch (e) { assert.ok(e instanceof BillingConfigError); return e.problems; }
};

test('sandbox on Staging is accepted; base URL from VERCEL_URL or APP_BASE_URL', () => {
  const c = loadBillingConfig(base);
  assert.equal(c.mode, 'sandbox');
  assert.equal(c.baseUrl, 'https://rackstats-git-branch.vercel.app');
  assert.equal(loadBillingConfig({ ...base, APP_BASE_URL: 'https://rackstats.example/' }).baseUrl, 'https://rackstats.example');
});

test('missing settings disable billing and name only the variables', () => {
  const p = problems({});
  assert.ok(p.includes('PAYFAST_PASSPHRASE is not set'));
  assert.ok(p.includes('SUPABASE_SECRET_KEY is not set'));
  assert.ok(p.every(x => !x.includes('sb_')));
});

test('keys must be of the right kind', () => {
  assert.ok(problems({ ...base, SUPABASE_SECRET_KEY: 'sb_publishable_x' }).some(x => /secret key/.test(x)));
  assert.ok(problems({ ...base, SUPABASE_PUBLISHABLE_KEY: 'sb_secret_x' }).some(x => /publishable/.test(x)));
});

test('real payments need PAYFAST_LIVE_PAYMENTS=enabled AND the Live project', () => {
  const live = { ...base, PAYFAST_MODE: 'live', SUPABASE_URL: `https://${LIVE_PROJECT_REF}.supabase.co` };
  assert.ok(problems(live).some(x => /PAYFAST_LIVE_PAYMENTS/.test(x)));
  assert.deepEqual(problems({ ...live, PAYFAST_LIVE_PAYMENTS: 'enabled' }), []);
  assert.ok(problems({ ...base, PAYFAST_MODE: 'live', PAYFAST_LIVE_PAYMENTS: 'enabled' }).some(x => /only be used with the Live project/.test(x)));
});

test('sandbox payments may never touch the Live database', () => {
  assert.ok(problems({ ...base, SUPABASE_URL: `https://${LIVE_PROJECT_REF}.supabase.co` }).some(x => /sandbox payments may not use the Live project/.test(x)));
});

test('base URL must be https', () => {
  assert.ok(problems({ ...base, VERCEL_URL: '', APP_BASE_URL: 'http://evil.example' }).some(x => /APP_BASE_URL/.test(x)));
});

test('on Vercel, live payments only on a Production deployment', () => {
  const live = { ...base, PAYFAST_MODE: 'live', PAYFAST_LIVE_PAYMENTS: 'enabled', SUPABASE_URL: `https://${LIVE_PROJECT_REF}.supabase.co` };
  assert.ok(problems({ ...live, VERCEL_ENV: 'preview' }).some(x => /only allowed on a Production deployment/.test(x)));
  assert.deepEqual(problems({ ...live, VERCEL_ENV: 'production' }), []);
});

test('the notify protection bypass is sandbox-only, never on Production, and never echoed', () => {
  const secret = 'abcdefghijklmnopqrstuvwxyz012345';
  assert.equal(loadBillingConfig({ ...base, VERCEL_ENV: 'preview', PAYFAST_NOTIFY_PROTECTION_BYPASS: secret }).notifyBypass, secret);
  assert.equal(loadBillingConfig(base).notifyBypass, null);
  const live = { ...base, PAYFAST_MODE: 'live', PAYFAST_LIVE_PAYMENTS: 'enabled', SUPABASE_URL: `https://${LIVE_PROJECT_REF}.supabase.co` };
  const p1 = problems({ ...live, PAYFAST_NOTIFY_PROTECTION_BYPASS: secret });
  assert.ok(p1.some(x => /only allowed with PAYFAST_MODE=sandbox/.test(x)));
  assert.ok(problems({ ...base, VERCEL_ENV: 'production', PAYFAST_NOTIFY_PROTECTION_BYPASS: secret }).some(x => /not allowed on Production/.test(x)));
  const p2 = problems({ ...base, PAYFAST_NOTIFY_PROTECTION_BYPASS: 'short!' });
  assert.ok(p2.some(x => /unexpected format/.test(x)));
  assert.ok([...p1, ...p2].every(x => !x.includes(secret) && !x.includes('short!')));
});
