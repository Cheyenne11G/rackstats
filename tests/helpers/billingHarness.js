// Wires the billing HTTP handlers (api/_lib/handlers.js) to a local PGlite
// database through a minimal supabase-js stand-in, so end-to-end flows
// (checkout → verified notification → entitlements) run with no network.
// JWTs are fake: testJwt(<test user>). PayFast is simulated.
import { createHash } from 'node:crypto';
import { email } from './db.js';
import { notificationSignature } from '../../api/_lib/payfast.js';

export const TEST_CONFIG = {
  mode: 'sandbox', merchantId: '10000100', merchantKey: '46f0cd694581a', passphrase: 'test passphrase',
  baseUrl: 'https://rackstats-preview.example', supabaseUrl: 'https://x.supabase.co'
};
export const PAYFAST_IP = '197.97.145.144';
export const testJwt = user => `tjwt.${Buffer.from(user).toString('base64url')}`;
const jwtUser = jwt => {
  const m = /^tjwt\.([A-Za-z0-9_-]+)$/.exec(jwt || '');
  return m ? Buffer.from(m[1], 'base64url').toString('utf8') : null;
};

async function callAs(db, role, claims, fn) {
  await db.exec('savepoint h');
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await db.exec(`set local role ${role}`);
    const out = await fn();
    await db.exec('reset role');
    await db.exec('release savepoint h');
    return out;
  } catch (err) {
    await db.exec('rollback to savepoint h');
    await db.exec('release savepoint h');
    throw err;
  }
}

function rpcClient(db, role, claims) {
  return {
    async rpc(name, args = {}) {
      if (!/^[a-z_]+$/.test(name)) throw new Error('bad rpc name');
      const keys = Object.keys(args);
      const sql = `select * from public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as t`;
      const params = keys.map(k => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
      try {
        const res = await callAs(db, role, claims, () => db.query(sql, params));
        const cols = res.fields.map(f => f.name);
        // A scalar function in FROM ... AS t yields one column named "t".
        if (cols.length === 1 && cols[0] === 't') return { data: res.rows[0]?.t ?? null, error: null };
        return { data: res.rows, error: null };
      } catch (err) {
        return { data: null, error: { message: err.message, hint: err.hint ?? null, code: err.code ?? null } };
      }
    }
  };
}

// deps for the handlers. Records PayFast API calls in `calls`.
export function harness(db, { config = TEST_CONFIG, confirm = () => true, payfastFails = false } = {}) {
  const calls = [];
  const deps = {
    calls,
    config: () => config,
    admin: () => ({
      ...rpcClient(db, 'service_role', { role: 'service_role' }),
      auth: {
        async getUser(jwt) {
          const name = jwtUser(jwt);
          if (!name) return { data: { user: null }, error: { message: 'invalid JWT' } };
          const r = await db.query('select id, email from auth.users where email = $1', [email(name)]);
          return r.rows[0] ? { data: { user: r.rows[0] }, error: null } : { data: { user: null }, error: { message: 'no user' } };
        }
      }
    }),
    asUser: jwt => {
      const name = jwtUser(jwt);
      return {
        async rpc(fn, args) {
          const id = (await db.query('select id from auth.users where email = $1', [email(name)])).rows[0].id;
          return rpcClient(db, 'authenticated', { sub: id, role: 'authenticated' }).rpc(fn, args);
        }
      };
    },
    payfastIps: async () => new Set([PAYFAST_IP]),
    confirm: async args => confirm(args),
    payfastCall: async args => {
      calls.push({ action: args.action, token: args.token, body: args.body ?? null });
      if (payfastFails) throw new Error('PayFast down');
      return { status: 'success' };
    },
    log: () => {}
  };
  return deps;
}

// A signed PayFast notification body, fields in PayFast's order.
export function itnBody(fields, passphrase = TEST_CONFIG.passphrase) {
  const pairs = Object.entries({ merchant_id: TEST_CONFIG.merchantId, ...fields });
  const signature = notificationSignature(pairs, passphrase);
  return new URLSearchParams([...pairs, ['signature', signature]]).toString();
}

let n = 0;
export const pfId = () => `${Date.now()}${++n}`;
export const sha = s => createHash('sha256').update(s).digest('hex');
