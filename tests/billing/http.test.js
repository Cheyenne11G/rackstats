// Request body reading for the Vercel functions (api/_lib/http.js), both with
// Vercel's Node helpers (default: body already read, req.body lazily parsed)
// and without them (plain stream).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, PassThrough } from 'node:stream';
import { parse as parseQS } from 'node:querystring';
import { readFormBody, readJson } from '../../api/_lib/http.js';
import { notificationParamString } from '../../api/_lib/payfast.js';

const FORM = 'application/x-www-form-urlencoded';
const ITN = 'm_payment_id=abc&pf_payment_id=123&payment_status=COMPLETE&item_name=RackStats+Player+Premium+%28monthly%29' +
  '&custom_str2=&amount_gross=49.00&email_address=a%2Bb%40x.example&signature=deadbeef';

// Plain Node request: an unread stream.
function streamReq(body, contentType) {
  const req = Readable.from([Buffer.from(body)]);
  req.headers = contentType ? { 'content-type': contentType } : {};
  return req;
}

// The way @vercel/node's helpers leave a request: the stream already consumed
// (re-served through a PassThrough for 'data'/'end' listeners) and req.body a
// lazy getter parsing by content type (application/json throws when invalid).
function vercelReq(body, contentType) {
  const req = new PassThrough();
  req.end();
  req.resume();  // consumed
  req.headers = contentType ? { 'content-type': contentType } : {};
  const buf = Buffer.from(body);
  Object.defineProperty(req, 'body', {
    configurable: true, enumerable: true,
    get() {
      const type = (contentType || 'text/plain').split(';')[0];
      if (type === 'application/json') {
        try { return buf.length ? JSON.parse(buf.toString()) : {}; } catch { throw new Error('Invalid JSON'); }
      }
      if (type === FORM) return parseQS(buf.toString());
      if (type === 'text/plain') return buf.toString();
      return undefined;
    }
  });
  return req;
}

const pairsOf = raw => notificationParamString([...new URLSearchParams(raw)]);

test('PayFast form body: identical parameter string with and without Vercel helpers', async () => {
  const plain = await readFormBody(streamReq(ITN, FORM));
  const helped = await readFormBody(vercelReq(ITN, `${FORM}; charset=UTF-8`));
  assert.equal(plain, ITN);
  assert.equal(pairsOf(helped), pairsOf(ITN), 'same fields, same order, same values (signature input unchanged)');
  assert.deepEqual([...new URLSearchParams(helped)].map(([k]) => k), [...new URLSearchParams(ITN)].map(([k]) => k));
});

test('PayFast form body: a repeated field, or a non-form body, is refused', async () => {
  assert.equal(await readFormBody(vercelReq('a=1&a=2&signature=x', FORM)), null);
  assert.equal(await readFormBody(vercelReq('{"a":1}', 'application/json')), null);
  assert.equal(await readFormBody(streamReq(ITN, 'text/plain')), null);
});

test('JSON body: parsed with and without helpers; invalid JSON is null', async () => {
  const body = JSON.stringify({ plan: 'player_pro', billingInterval: 'monthly' });
  assert.deepEqual(await readJson(streamReq(body, 'application/json')), { plan: 'player_pro', billingInterval: 'monthly' });
  assert.deepEqual(await readJson(vercelReq(body, 'application/json')), { plan: 'player_pro', billingInterval: 'monthly' });
  assert.equal(await readJson(vercelReq('{bad', 'application/json')), null);
  assert.equal(await readJson(streamReq('{bad', 'application/json')), null);
  assert.equal(await readJson(vercelReq('[1,2]', 'application/json')), null);
  assert.deepEqual(await readJson(vercelReq('', 'application/json')), {});
});

test('oversized bodies are refused', async () => {
  await assert.rejects(readJson(streamReq('x'.repeat(30000), 'application/json')), /too large/);
  assert.equal(await readFormBody(vercelReq(`a=${'x'.repeat(30000)}`, FORM)), null);
});
