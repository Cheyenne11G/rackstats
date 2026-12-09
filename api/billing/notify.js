import { handleNotify, productionDeps } from '../_lib/handlers.js';
import { readFormBody, clientIp, send } from '../_lib/http.js';

// PayFast ITN endpoint. Returns 200 only after the event was verified and
// recorded (or recognised as a duplicate); anything else makes PayFast retry.
export default async function handler(req, res) {
  try {
    const rawBody = req.method === 'POST' ? await readFormBody(req) : '';
    send(res, await handleNotify({ method: req.method, rawBody: rawBody ?? '', ip: clientIp(req) }, await productionDeps()));
  } catch {
    send(res, { status: 500, json: { error: 'not_processed' } });
  }
}
