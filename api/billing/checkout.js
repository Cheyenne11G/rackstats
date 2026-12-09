import { handleCheckout, productionDeps } from '../_lib/handlers.js';
import { readJson, send } from '../_lib/http.js';

export default async function handler(req, res) {
  try {
    const body = req.method === 'POST' ? await readJson(req) : null;
    if (req.method === 'POST' && body === null) return send(res, { status: 400, json: { error: 'invalid_request' } });
    send(res, await handleCheckout({ method: req.method, headers: req.headers, body }, await productionDeps()));
  } catch {
    send(res, { status: 500, json: { error: 'failed', message: 'The checkout could not be started.' } });
  }
}
