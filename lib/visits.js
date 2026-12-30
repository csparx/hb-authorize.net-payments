// Anonymous payment-page visit log: one row per step a visitor reaches.
import { insertRow } from './supabase.js';

export const VISIT_STEPS = ['viewed', 'started', 'submitted', 'paid', 'declined', 'error'];
const BOT_UA = /bot|crawl|spider|slurp|curl|wget|python|headless|HB-Status-Check/i;

/** Returns the row to store, or null when the beacon should be ignored. */
export function visitRow(body, userAgent = '') {
  if (!body || typeof body !== 'object') return null;
  if (BOT_UA.test(String(userAgent))) return null;
  const visit = typeof body.visit === 'string' ? body.visit : '';
  if (!/^[a-z0-9]{8,40}$/.test(visit)) return null;
  if (!VISIT_STEPS.includes(body.step)) return null;
  let ref = typeof body.ref === 'string' ? body.ref.toLowerCase().trim() : '';
  if (!/^[a-z0-9.-]{1,100}$/.test(ref)) ref = null;
  return {
    visit_id: visit,
    step: body.step,
    account: typeof body.account === 'string' ? body.account : null,
    referrer_host: ref,
    device: body.mobile === true ? 'mobile' : 'desktop',
  };
}

export async function recordVisit(row, opts) {
  try {
    await insertRow('payment_visits?on_conflict=visit_id,step', row, { ...opts, prefer: 'resolution=ignore-duplicates,return=minimal' });
  } catch (e) {
    console.error('visit log failed:', e.message);
  }
}
