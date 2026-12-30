// POST /api/visit  -> the payment page reports how far an anonymous visitor got
// (viewed, started, submitted, paid, declined, error). Sent with sendBeacon as
// text/plain. Only accepted from the allowed hattonbrown.net origins. No personal data.
import { isAllowedAccount } from '../lib/accounts.js';
import { applyCors, parseBody } from '../lib/http.js';
import { recordVisit, visitRow } from '../lib/visits.js';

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
  const row = visitRow(parseBody(req), req.headers['user-agent']);
  if (!row || !isAllowedAccount(row.account)) {
    res.status(204).end();
    return;
  }
  await recordVisit(row);
  res.status(204).end();
}
