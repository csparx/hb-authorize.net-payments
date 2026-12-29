// GET  /api/health  (Vercel Cron, every 15 minutes)  -> runs every check, stores it, alerts if needed
// POST /api/health  (status page "Run checks now", needs the status key)
// Returns the run as JSON.

import { hasStatusKey, isCron } from '../lib/auth.js';
import { sendJson } from '../lib/http.js';
import { latestRuns, runAndRecord } from '../lib/monitor.js';

const MANUAL_MIN_GAP_MS = 30 * 1000;

export default async function handler(req, res) {
  const cron = isCron(req);
  if (!cron && !hasStatusKey(req)) return sendJson(res, 401, { error: 'Not authorized.' });
  if (!['GET', 'POST'].includes(req.method)) return sendJson(res, 405, { error: 'Method not allowed.' });

  if (!cron) {
    try {
      const [last] = await latestRuns(1);
      if (last && Date.now() - Date.parse(last.created_at) < MANUAL_MIN_GAP_MS) {
        return sendJson(res, 200, { ...last.results, reused: true });
      }
    } catch {
      /* run anyway */
    }
  }
  const run = await runAndRecord({ trigger: cron ? 'schedule' : 'manual' });
  return sendJson(res, 200, run);
}
