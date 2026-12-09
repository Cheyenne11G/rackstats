// Adapts the billing handlers to Vercel's Node (req, res).
//
// Vercel's Node helpers (on by default) read the whole request body BEFORE the
// handler runs and expose it as a lazily parsed `req.body`:
//   application/json                   -> object (throws on invalid JSON)
//   application/x-www-form-urlencoded  -> object from querystring.parse
//   text/plain, or no content type     -> string
//   anything else                      -> undefined
// The stream itself has then already been consumed, so when the helpers are
// present the body is taken ONLY from `req.body`. The stream is read only
// when there are no helpers (NODEJS_HELPERS=0, or plain Node).
//
// Every function here resolves to null for a body it will not accept (wrong
// type, invalid, repeated form field, too large); it never throws for a bad
// body, so the endpoints answer 400 instead of 500 (PayFast retries a 500).
export const MAX_BODY = 20000;

const NO_HELPERS = Symbol('no helpers');
const INVALID = Symbol('invalid body');

// The helpers define `body` on the request itself (a lazy getter).
function helperBody(req) {
  if (!Object.getOwnPropertyDescriptor(req, 'body')) return NO_HELPERS;
  try {
    return req.body;
  } catch {
    return INVALID;  // e.g. invalid JSON
  }
}

// Reads an unread stream (no helpers). Resolves null when too large.
function readStream(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      resolve(value);
    };
    // Too large: keep draining (so a 400 can still be sent) but stop storing.
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => finish(size > MAX_BODY ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

const contentType = req => String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
const fits = s => (typeof s === 'string' && s.length <= MAX_BODY ? s : null);

// The PayFast notification as a raw form string, fields in the order PayFast
// posted them (the signature covers that order). Null for anything else.
export async function readFormBody(req) {
  if (contentType(req) !== 'application/x-www-form-urlencoded') return null;
  const parsed = helperBody(req);
  if (parsed === NO_HELPERS) return fits(await readStream(req));
  if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed)) {
    // querystring.parse keeps the posted order (PayFast's field names are not
    // numeric) and decodes exactly like URLSearchParams, so re-encoding gives
    // the same fields and values the signature was computed over. A repeated
    // field becomes an array: refuse it rather than guess which was signed.
    const entries = Object.entries(parsed);
    if (entries.some(([, v]) => typeof v !== 'string')) return null;
    return fits(new URLSearchParams(entries).toString());
  }
  return null;
}

// A JSON request body as a plain object ({} when empty), or null.
export async function readJson(req) {
  const parsed = helperBody(req);
  let raw;
  if (parsed === NO_HELPERS) {
    raw = await readStream(req);
  } else if (parsed === INVALID || parsed === undefined || Buffer.isBuffer(parsed)) {
    return null;  // invalid JSON, or a content type that is not JSON/text
  } else if (typeof parsed === 'string') {
    raw = parsed;  // text/plain or no content type
  } else {
    if (Array.isArray(parsed) || parsed === null) return null;  // parsed JSON
    return JSON.stringify(parsed).length > MAX_BODY ? null : parsed;
  }
  if (fits(raw) === null) return null;
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// Vercel sets x-real-ip / x-forwarded-for itself (client values are replaced).
export function clientIp(req) {
  const real = req.headers['x-real-ip'];
  if (real) return String(real).trim();
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || null;
}

export function send(res, { status, json }) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(json));
}
