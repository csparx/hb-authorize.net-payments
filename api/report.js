// POST /api/report  -> the payment form page tells us it hit a problem the server never saw
// (couldn't load, card couldn't be read, connection dropped mid-payment, ...).
// Sent with navigator.sendBeacon as text/plain, so there's no CORS preflight.
// Only accepted from the allowed hattonbrown.net origins. Never send card data here.

import { logAttempt } from '../lib/attempts.js';
import { isAllowedAccount } from '../lib/accounts.js';
import { applyCors, clientIp, parseBody } from '../lib/http.js';

export const BROWSER_STAGES = ['form_load', 'card_read', 'security_check', 'connection_lost', 'page_setup'];

export default async function handler(req, res) {
  const cors = applyCors(req, res, 'POST');
  if (req.method === 'OPTIONS') {
    res.status(cors.allowed ? 204 : 403).end();
    return;
  }
  if (req.method !== 'POST' || !cors.allowed) {
    res.status(req.method !== 'POST' ? 405 : 403).end();
    return;
  }
  const b = parseBody(req) || {};
  const stage = BROWSER_STAGES.includes(b.stage) ? b.stage : null;
  if (!stage) {
    res.status(400).end();
    return;
  }
  await logAttempt({
    source: 'browser',
    stage,
    reason: typeof b.reason === 'string' ? b.reason : null,
    message: typeof b.message === 'string' ? b.message : null,
    account: isAllowedAccount(b.account) ? b.account : null,
    environment: b.environment === 'sandbox' || b.environment === 'live' ? b.environment : null,
    ip: clientIp(req),
    userAgent: req.headers['user-agent'],
    pageUrl: typeof b.page === 'string' ? b.page : req.headers.referer,
  });
  res.status(204).end();
}
