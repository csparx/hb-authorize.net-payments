// Runs the health checks, stores the result, and emails an alert when something new breaks,
// when a failure is still going (every few hours), and when everything recovers.

import { runChecks } from './health.js';
import { deleteRows, insertRow, selectRows } from './supabase.js';

const TABLE = 'health_runs';
export const REMINDER_HOURS = 6;
export const KEEP_DAYS = 30;
const RESEND_URL = 'https://api.resend.com/emails';

/** Activity checks change meaning when their numbers change (a new person got stuck); others only by status. */
const signature = (c) => (c.group.startsWith('Customer activity') && c.id !== 'last_payment' ? `${c.status}|${c.detail}` : c.status);

export function decideAlert(current, previous, lastAlertAt, now = Date.now()) {
  const prevById = new Map((previous?.checks || []).map((c) => [c.id, c]));
  const problems = current.checks.filter((c) => c.status !== 'ok');
  const fresh = problems.filter((c) => {
    const p = prevById.get(c.id);
    return !p || signature(p) !== signature(c);
  });
  // Recovered: everything is green again, or the last broken item cleared (amber items may remain).
  const recovered =
    previous && ((previous.overall !== 'ok' && current.overall === 'ok') || (previous.overall === 'fail' && current.overall !== 'fail'));
  const stillFailing =
    current.overall === 'fail' && (!lastAlertAt || now - Date.parse(lastAlertAt) >= REMINDER_HOURS * 3600 * 1000);
  if (fresh.length) return { kind: 'new', problems, fresh };
  if (recovered) return { kind: 'recovered', problems: [], fresh: [], remaining: problems };
  if (stillFailing) return { kind: 'reminder', problems, fresh: [] };
  return null;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function statusUrl(env = process.env) {
  const base = env.HEALTH_API_BASE || 'https://hb-authorizenet-payments.vercel.app';
  return `${base}/status${env.STATUS_KEY ? `?key=${encodeURIComponent(env.STATUS_KEY)}` : ''}`;
}

export function buildAlert(decision, env = process.env) {
  const link = statusUrl(env);
  if (decision.kind === 'recovered') {
    const left = decision.remaining || [];
    if (!left.length) {
      return {
        subject: '[HB status] All systems go again',
        text: `Every check is passing again.\n\nStatus page: ${link}`,
        html: `<p>Every check is passing again.</p><p><a href="${esc(link)}">Open the status page</a></p>`,
      };
    }
    const list = left.map((c) => `${c.name}: ${c.detail}`);
    return {
      subject: '[HB status] Fixed: nothing is broken now',
      text: `Nothing is broken now. Still worth a look:\n${list.join('\n')}\n\nStatus page: ${link}`,
      html: `<p>Nothing is broken now. Still worth a look:</p><ul>${list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul><p><a href="${esc(link)}">Open the status page</a></p>`,
    };
  }
  const fails = decision.problems.filter((c) => c.status === 'fail');
  const lead = decision.fresh[0] || fails[0] || decision.problems[0];
  const count = decision.problems.length;
  const prefix = decision.kind === 'reminder' ? 'Still broken: ' : fails.length ? 'Problem: ' : 'Needs a look: ';
  const subject = `[HB status] ${prefix}${lead.name}${count > 1 ? ` (+${count - 1} more)` : ''}`;
  const lines = decision.problems.map((c) => `${c.status === 'fail' ? 'BROKEN' : 'CHECK'}  ${c.group} > ${c.name}: ${c.detail}`);
  const rows = decision.problems
    .map(
      (c) =>
        `<tr><td style="padding:6px 10px;font-weight:bold;color:${c.status === 'fail' ? '#b00020' : '#8a5a00'}">${c.status === 'fail' ? 'Broken' : 'Check'}</td><td style="padding:6px 10px">${esc(c.group)} &rsaquo; <b>${esc(c.name)}</b><br>${esc(c.detail)}</td></tr>`,
    )
    .join('');
  return {
    subject,
    text: `${lines.join('\n')}\n\nStatus page: ${link}`,
    html: `<table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">${rows}</table><p style="font-family:Arial,sans-serif"><a href="${esc(link)}">Open the status page</a></p>`,
  };
}

async function sendAlert(msg, env, fetchImpl) {
  const to = String(env.HEALTH_ALERT_EMAIL || 'christy@hattonbrown.com').split(',').map((s) => s.trim()).filter(Boolean);
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !to.length) throw new Error('alert email not configured');
  const resp = await fetchImpl(RESEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to, subject: msg.subject, html: msg.html, text: msg.text }),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Resend HTTP ${resp.status}`);
}

export async function latestRuns(limit, deps) {
  return selectRows(TABLE, { select: 'created_at,trigger,overall,results,duration_ms,alerted', order: 'created_at.desc', limit: String(limit) }, deps);
}

export async function runAndRecord({ trigger = 'schedule', env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const deps = { env, fetchImpl };
  const t0 = Date.now();
  const current = await runChecks({ env, fetchImpl, now });
  const duration = Date.now() - t0;

  let previous = null;
  let lastAlertAt = null;
  try {
    const [prev] = await latestRuns(1, deps);
    previous = prev?.results || null;
    const [alerted] = await selectRows(TABLE, { select: 'created_at', alerted: 'eq.true', order: 'created_at.desc', limit: '1' }, deps);
    lastAlertAt = alerted?.created_at || null;
  } catch (err) {
    console.error('monitor: could not read previous run:', err.message);
  }

  const decision = decideAlert(current, previous, lastAlertAt, now);
  let alerted = false;
  let alertError = null;
  if (decision) {
    try {
      await sendAlert(buildAlert(decision, env), env, fetchImpl);
      alerted = true;
    } catch (err) {
      alertError = err.message;
      console.error('monitor: alert email failed:', err.message);
    }
  }

  let stored = true;
  try {
    await insertRow(TABLE, { trigger, overall: current.overall, results: current, duration_ms: duration, alerted }, deps);
    await deleteRows(TABLE, { created_at: `lt.${new Date(now - KEEP_DAYS * 86400000).toISOString()}` }, deps);
  } catch (err) {
    stored = false;
    console.error('monitor: could not store run:', err.message);
  }
  return { ...current, durationMs: duration, alerted, alertKind: decision?.kind || null, alertError, stored };
}
