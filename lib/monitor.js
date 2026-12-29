// Runs the health checks, stores the result, and emails an alert only when something changes:
// a new problem appears, or a problem gets resolved. An unchanged problem never repeats an email.

import { runChecks } from './health.js';
import { deleteRows, insertRow, selectRows } from './supabase.js';

const TABLE = 'health_runs';
export const KEEP_DAYS = 30;
const RESEND_URL = 'https://api.resend.com/emails';
const RANK = { ok: 0, warn: 1, fail: 2 };

// Activity checks describe a rolling 24-hour window, so their numbers rise and fall on their own.
const isActivity = (c) => c.group.startsWith('Customer activity') && c.id !== 'last_payment';
const firstNumber = (s) => Number((/\d+/.exec(String(s || '')) || [0])[0]);

/** New: wasn't a problem before, got worse (amber -> broken), or for activity checks, more people/problems than last run. */
function isNew(c, prev) {
  if (!prev || prev.status === 'ok') return true;
  if (RANK[c.status] > RANK[prev.status]) return true;
  return isActivity(c) && firstNumber(c.detail) > firstNumber(prev.detail);
}

// Checks marked quiet (e.g. a slow homepage) show on the dashboard but are treated as OK for email.
const forEmail = (c) => (c.quiet ? { ...c, status: 'ok' } : c);

export function decideAlert(current, previous) {
  const prevById = new Map((previous?.checks || []).map((c) => [c.id, forEmail(c)]));
  const open = current.checks.map(forEmail).filter((c) => c.status !== 'ok');
  const fresh = open.filter((c) => isNew(c, prevById.get(c.id)));
  // Resolved: was a problem last run, is fine now. Activity checks clearing just means the
  // 24-hour window moved on, not that anything was fixed, so they don't count.
  const resolved = current.checks.map(forEmail).filter((c) => {
    const p = prevById.get(c.id);
    return p && p.status !== 'ok' && c.status === 'ok' && !isActivity(c);
  });
  if (fresh.length) return { kind: 'new', fresh, resolved, open };
  if (resolved.length) return { kind: 'resolved', fresh: [], resolved, open };
  return null;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function statusUrl(env = process.env) {
  const base = env.HEALTH_API_BASE || 'https://hb-authorizenet-payments.vercel.app';
  return `${base}/status${env.STATUS_KEY ? `?key=${encodeURIComponent(env.STATUS_KEY)}` : ''}`;
}

const label = (c) => (c.status === 'fail' ? 'Broken' : c.status === 'warn' ? 'Check' : 'Fixed');
const color = (c) => (c.status === 'fail' ? '#b00020' : c.status === 'warn' ? '#8a5a00' : '#1f7a3d');

function section(title, items) {
  if (!items.length) return { text: '', html: '' };
  return {
    text: `${title}\n${items.map((c) => `  ${label(c).toUpperCase()}  ${c.name}: ${c.detail}`).join('\n')}\n\n`,
    html: `<h3 style="font-family:Arial,sans-serif;font-size:15px;margin:18px 0 6px">${esc(title)}</h3><table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">${items
      .map(
        (c) =>
          `<tr><td style="padding:5px 10px;font-weight:bold;color:${color(c)};vertical-align:top">${label(c)}</td><td style="padding:5px 10px">${esc(c.group)} &rsaquo; <b>${esc(c.name)}</b><br>${esc(c.detail)}</td></tr>`,
      )
      .join('')}</table>`,
  };
}

export function buildAlert(decision, env = process.env) {
  const link = statusUrl(env);
  const freshIds = new Set(decision.fresh.map((c) => c.id));
  const stillOpen = decision.open.filter((c) => !freshIds.has(c.id));
  let subject;
  if (decision.kind === 'new') {
    const lead = decision.fresh.find((c) => c.status === 'fail') || decision.fresh[0];
    const more = decision.fresh.length - 1;
    subject = `[HB status] ${lead.status === 'fail' ? 'Problem' : 'Needs a look'}: ${lead.name}${more > 0 ? ` (+${more} more)` : ''}`;
  } else if (!decision.open.length) {
    subject = '[HB status] Resolved: all systems go';
  } else {
    const lead = decision.resolved[0];
    const more = decision.resolved.length - 1;
    subject = `[HB status] Resolved: ${lead.name}${more > 0 ? ` (+${more} more)` : ''}`;
  }
  const parts = [
    section(decision.kind === 'new' ? 'New' : 'Resolved', decision.kind === 'new' ? decision.fresh : decision.resolved),
    decision.kind === 'new' ? section('Resolved', decision.resolved) : { text: '', html: '' },
    section('Still open (you were already told about these)', stillOpen),
  ];
  return {
    subject,
    text: `${parts.map((p) => p.text).join('')}Status page: ${link}`,
    html: `${parts.map((p) => p.html).join('')}<p style="font-family:Arial,sans-serif;margin-top:18px"><a href="${esc(link)}">Open the status page</a></p>`,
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
  try {
    const [prev] = await latestRuns(1, deps);
    previous = prev?.results || null;
  } catch (err) {
    console.error('monitor: could not read previous run:', err.message);
  }

  const decision = decideAlert(current, previous);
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
