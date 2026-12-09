// Adapts the billing handlers to Vercel's Node (req, res).
//
// Vercel's Node helpers (on by default) read the whole request body BEFORE the
// handler runs and expose it as a lazily parsed `req.body`:
//   application/json                   -> object (throws on invalid JSON)
//   application/x-www-form-urlencoded  -> object from querystring.parse
//   text/plain                         -> string
// The request stream itself has already been consumed, so the body must be
// taken from `req.body` when it exists. Only when the helpers are switched off
// (NODEJS_HELPERS=0, or plain Node in tests) is the stream read directly.
const MAX_BODY = 20000;
const INVALID = Symbol('invalid body');

// The body Vercel's helpers already parsed, `undefined` when there are no
// helpers, or INVALID when the helpers could not parse it.
function helperBody(req) {
  const desc = Object.getOwnPropertyDescriptor(req, 'body');
  if (!desc) return undefined;
  try {
    return req.body;
  } catch {
    return INVALID;
  }
}

async function readStream(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy?.();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const contentType = req => String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();

// The PayFast notification as the raw form string, in the order PayFast
// posted the fields (the signature covers that order). Returns null when the
// body is not a form or a field was posted twice.
export async function readFormBody(req) {
  if (contentType(req) !== 'application/x-www-form-urlencoded') return null;
  const parsed = helperBody(req);
  if (parsed === INVALID) return null;
  if (typeof parsed === 'string') return parsed;
  if (Buffer.isBuffer(parsed)) return parsed.toString('utf8');
  if (parsed && typeof parsed === 'object') {
    // querystring.parse keeps the posted order (PayFast's field names are not
    // numeric) and decodes exactly like URLSearchParams. A repeated field
    // becomes an array: refuse it rather than guess which one was signed.
    const entries = Object.entries(parsed);
    if (entries.some(([, v]) => typeof v !== 'string')) return null;
    const raw = new URLSearchParams(entries).toString();
    return raw.length > MAX_BODY ? null : raw;
  }
  return readStream(req);
}

// A JSON request body as an object, or null when it is not valid JSON.
export async function readJson(req) {
  const parsed = helperBody(req);
  if (parsed === INVALID) return null;
  if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed)) {
    return Array.isArray(parsed) ? null : parsed;
  }
  let raw;
  if (typeof parsed === 'string') raw = parsed;
  else if (Buffer.isBuffer(parsed)) raw = parsed.toString('utf8');
  else if (parsed === undefined) raw = await readStream(req);
  else raw = '';
  if (raw.length > MAX_BODY) return null;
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
