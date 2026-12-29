// Logs payment attempts that never reached Authorize.net (form rejected, security check
// failed, page couldn't load, ...) so staff can follow up with people who couldn't pay.
// Best effort: a logging failure never changes what the person sees.
// NEVER pass card data, the Accept.js nonce, or the Turnstile token in here.

import { insertAttempt } from './supabase.js';
import { looksLikeCardNumber } from './validate.js';

export const MAX_LOGS_PER_IP = 20; // per window, so a bot can't flood the table
const WINDOW_MS = 10 * 60 * 1000;
const seen = new Map(); // ip -> [timestamps]

export function resetAttemptLog() {
  seen.clear();
}

function allow(ip, now = Date.now()) {
  const list = (seen.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_LOGS_PER_IP) {
    seen.set(ip, list);
    return false;
  }
  list.push(now);
  seen.set(ip, list);
  return true;
}

export const REDACTED = '[removed: looked like a card number]';
const clip = (v, n = 300) => (v == null || v === '' ? null : String(v).slice(0, n));

/** Person-identifying fields from a (possibly invalid) request body, clipped. */
export function contactFields(body) {
  const b = body && typeof body === 'object' ? body : {};
  return {
    account: clip(b.account, 20),
    first_name: clip(b.firstName, 100),
    last_name: clip(b.lastName, 100),
    company: clip(b.company, 200),
    email: clip(b.email, 200),
    phone: clip(b.phone, 50),
    invoice_amount: clip(b.invoiceAmount, 30),
    card_type: clip(b.cardType, 40),
  };
}

export async function logAttempt(
  { source = 'server', stage, httpStatus = null, reason = null, message = null, ip = null, userAgent = null, pageUrl = null, environment = null, ...fields },
  deps = {},
) {
  if (!allow(ip || 'unknown')) return false;
  const row = {
    source,
    stage: clip(stage, 40) || 'unknown',
    http_status: httpStatus,
    reason: clip(reason, 300),
    message: clip(message, 500),
    environment: clip(environment, 20),
    ip_address: clip(ip, 64),
    user_agent: clip(userAgent, 300),
    page_url: clip(pageUrl, 300),
    account: null, first_name: null, last_name: null, company: null, email: null, phone: null, invoice_amount: null, card_type: null,
    ...fields,
  };
  // A rejected form can be rejected precisely because someone typed a card number into a
  // text box, and the browser can report any text: never let either reach the table.
  for (const k of Object.keys(row)) {
    if (k === 'ip_address' || k === 'user_agent') continue;
    if (typeof row[k] === 'string' && looksLikeCardNumber(row[k])) row[k] = REDACTED;
  }
  try {
    await insertAttempt(row, deps);
    return true;
  } catch (err) {
    console.error(`attempt log failed stage=${row.stage}: ${err.message}`);
    return false;
  }
}
