// GET /status?key=...  -> the Hatton-Brown systems status page (rewritten from /status in vercel.json).
// Server-rendered from the latest stored health run; no data is fetched by the browser except "Run checks now".

import { hasStatusKey } from '../lib/auth.js';
import { isNoise } from '../lib/health.js';
import { latestRuns } from '../lib/monitor.js';
import { selectRows } from '../lib/supabase.js';

export const STALE_MINUTES = 40; // checks run every 15; two missed runs means the schedule is broken
const TZ = 'America/Chicago';

const STAGE_LABELS = {
  validation: 'Form had errors',
  security_check: 'Failed the security check',
  rate_limited: 'Too many tries',
  total_changed: 'Total changed before paying',
  service_unavailable: 'Payment system unavailable',
  account_unavailable: 'Account not set up',
  form_config: 'Form could not get its settings',
  bad_request: 'Garbled request',
  form_load: 'Form did not load',
  card_read: 'Card could not be read',
  connection_lost: 'Connection lost while paying',
  page_setup: 'Page set up wrong',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (iso) => new Date(iso).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const dateTime = (iso) =>
  new Date(iso).toLocaleString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function ago(iso, now) {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} hr ${m % 60} min ago` : `${Math.floor(h / 24)} day${h >= 48 ? 's' : ''} ago`;
}

const HEADLINE = {
  ok: ['All systems go', 'Every check passed.'],
  warn: ['Working, with something to look at', 'Nothing is down, but at least one item needs attention today.'],
  fail: ["Something's broken", 'At least one part of the system is not working right now.'],
  stale: ['Checks have stopped running', 'The results below may be out of date. The schedule needs attention.'],
  none: ['No checks yet', 'Run the first check with the button below.'],
};

export function renderStatus({ runs, attempts, now = Date.now(), key = '' }) {
  const latest = runs[0];
  const stale = latest && now - Date.parse(latest.created_at) > STALE_MINUTES * 60000;
  const state = !latest ? 'none' : stale ? 'stale' : latest.overall;
  const [title, sub] = HEADLINE[state];
  const checks = latest?.results?.checks || [];
  const groups = [];
  for (const c of checks) {
    let g = groups.find((x) => x.name === c.group);
    if (!g) groups.push((g = { name: c.group, items: [] }));
    g.items.push(c);
  }
  const counts = { ok: 0, warn: 0, fail: 0 };
  checks.forEach((c) => counts[c.status]++);
  const nextRun = latest ? new Date(Math.ceil((now + 1000) / 900000) * 900000).toISOString() : null;

  const timeline = runs
    .slice(0, 96)
    .reverse()
    .map((r) => `<span class="tick ${esc(r.overall)}" title="${esc(dateTime(r.created_at))}: ${esc(r.overall === 'ok' ? 'all good' : r.overall === 'warn' ? 'needs a look' : 'broken')}"></span>`)
    .join('');

  const groupHtml = groups
    .map((g) => {
      const worst = g.items.some((i) => i.status === 'fail') ? 'fail' : g.items.some((i) => i.status === 'warn') ? 'warn' : 'ok';
      const passed = g.items.filter((i) => i.status === 'ok').length;
      const rows = g.items
        .sort((a, b) => ({ fail: 0, warn: 1, ok: 2 })[a.status] - ({ fail: 0, warn: 1, ok: 2 })[b.status])
        .map(
          (i) => `<li class="row ${esc(i.status)}"><span class="dot" aria-hidden="true"></span><span class="label">${esc(i.name)}</span><span class="detail">${esc(i.detail)}</span><span class="sr">${esc(i.status === 'ok' ? 'OK' : i.status === 'warn' ? 'Needs a look' : 'Broken')}</span></li>`,
        )
        .join('');
      return `<section class="group ${worst}"><h2><span class="dot" aria-hidden="true"></span>${esc(g.name)}<span class="count">${passed} of ${g.items.length} OK</span></h2><ul>${rows}</ul></section>`;
    })
    .join('');

  const real = attempts.filter((a) => !isNoise(a));
  const attemptsHtml = real.length
    ? `<table><thead><tr><th>When</th><th>Form</th><th>What happened</th><th>Name</th><th>Company</th><th>Email</th><th>Phone</th><th>Amount</th></tr></thead><tbody>${real
        .map(
          (a) =>
            `<tr><td>${esc(dateTime(a.created_at))}</td><td>${esc((a.account || '').toUpperCase())}</td><td>${esc(STAGE_LABELS[a.stage] || a.stage)}${a.reason ? `<div class="muted">${esc(a.reason)}</div>` : ''}</td><td>${esc([a.first_name, a.last_name].filter(Boolean).join(' '))}</td><td>${esc(a.company)}</td><td>${a.email ? `<a href="mailto:${esc(a.email)}">${esc(a.email)}</a>` : ''}</td><td>${esc(a.phone)}</td><td>${a.invoice_amount ? '$' + esc(a.invoice_amount) : ''}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="empty">Nobody was turned away in the last 7 days.</p>';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta http-equiv="refresh" content="120">
<title>${state === 'ok' ? '✓' : state === 'warn' ? '!' : '✕'} HB Systems Status</title>
<style>
:root{--ok:#1f7a3d;--ok-bg:#e9f6ee;--warn:#9a6200;--warn-bg:#fff5df;--fail:#b3261e;--fail-bg:#fdecea;--ink:#1d1d1f;--muted:#5f6368;--line:#e3e3e6;--bg:#f6f6f4}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:1060px;margin:0 auto;padding:28px 20px 60px}
.brand{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:0 0 10px}
.hero{border-radius:14px;padding:24px 26px;display:flex;gap:20px;align-items:center;flex-wrap:wrap;border:1px solid var(--line);background:#fff}
.hero.ok{background:var(--ok-bg);border-color:#bfe3cc}.hero.warn{background:var(--warn-bg);border-color:#f0d9a2}.hero.fail,.hero.stale{background:var(--fail-bg);border-color:#f3c2bd}
.big{width:52px;height:52px;border-radius:50%;display:grid;place-items:center;color:#fff;font-size:26px;font-weight:700;flex:none}
.ok .big{background:var(--ok)}.warn .big{background:var(--warn)}.fail .big,.stale .big{background:var(--fail)}.none .big{background:var(--muted)}
.hero h1{margin:0;font-size:26px;line-height:1.15}.hero p{margin:4px 0 0;color:var(--muted)}
.meta{margin-left:auto;text-align:right;font-size:14px}.meta b{font-size:16px}
button{font:inherit;font-weight:600;padding:9px 16px;border-radius:8px;border:1px solid #c9c9ce;background:#fff;cursor:pointer;margin-top:8px}button:disabled{opacity:.6;cursor:wait}
.summary{display:flex;gap:18px;margin:16px 2px 6px;color:var(--muted);font-size:14px;flex-wrap:wrap}.summary b{color:var(--ink)}
.timeline{display:flex;justify-content:flex-end;gap:2px;margin:10px 0 4px;height:26px;align-items:stretch}.tick{flex:1;min-width:3px;max-width:14px;border-radius:2px;background:var(--ok)}.tick.warn{background:#e0a422}.tick.fail{background:var(--fail)}
.tl-legend{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:22px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(480px,1fr));gap:16px}
@media(max-width:560px){.grid{grid-template-columns:1fr}.meta{margin-left:0;text-align:left}}
.group{background:#fff;border:1px solid var(--line);border-radius:12px;padding:6px 0 4px}
.group h2{font-size:15px;margin:0;padding:12px 16px 10px;display:flex;align-items:center;gap:9px;border-bottom:1px solid var(--line)}
.count{margin-left:auto;font-weight:400;color:var(--muted);font-size:13px}
ul{list-style:none;margin:0;padding:0}.row{display:grid;grid-template-columns:14px 1fr;column-gap:10px;row-gap:1px;padding:9px 16px;border-bottom:1px solid #f0f0f2;align-items:baseline}.row .detail{grid-column:2;font-size:14px}.label{overflow-wrap:anywhere}.row:last-child{border-bottom:0}
.row.warn{background:#fffaf0}.row.fail{background:#fff6f5}
.dot{width:10px;height:10px;border-radius:50%;display:inline-block;background:var(--ok);flex:none;transform:translateY(1px)}
.warn>.dot,.row.warn .dot,.group.warn h2 .dot{background:#e0a422}.fail>.dot,.row.fail .dot,.group.fail h2 .dot{background:var(--fail)}
.label{font-weight:600}.detail{color:var(--muted)}.row.fail .detail{color:var(--fail)}.row.warn .detail{color:#7a4e00}
.sr{position:absolute;left:-9999px}
h3{font-size:17px;margin:34px 0 10px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden;font-size:14px}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid #f0f0f2;vertical-align:top}th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);background:#fafafa}
.muted{color:var(--muted);font-size:12px}.empty{background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px;color:var(--muted);margin:0}
.foot{margin-top:28px;font-size:13px;color:var(--muted)}
</style></head><body><main>
<p class="brand">Hatton-Brown · Systems status</p>
<div class="hero ${state}">
  <div class="big" aria-hidden="true">${state === 'ok' ? '✓' : state === 'warn' ? '!' : state === 'none' ? '?' : '✕'}</div>
  <div><h1>${esc(title)}</h1><p>${esc(sub)}</p></div>
  <div class="meta">${
    latest
      ? `Last check <b>${esc(time(latest.created_at))}</b> (${esc(ago(latest.created_at, now))})<br>${esc(dateTime(latest.created_at))} Central · ${latest.trigger === 'manual' ? 'run by hand' : 'scheduled'}<br>${stale ? '<b style="color:var(--fail)">Expected every 15 minutes</b>' : `Next scheduled check about ${esc(time(nextRun))}`}`
      : 'Never run'
  }<br><button id="run" type="button">Run checks now</button></div>
</div>
${latest ? `<div class="summary"><span><b>${counts.ok}</b> OK</span><span><b>${counts.warn}</b> need a look</span><span><b>${counts.fail}</b> broken</span><span>Checked in ${((latest.duration_ms || 0) / 1000).toFixed(1)}s</span></div>` : ''}
${runs.length ? `<div class="timeline" aria-label="Last 24 hours of checks">${timeline}</div><div class="tl-legend"><span>${esc(dateTime(runs[Math.min(runs.length, 96) - 1].created_at))}</span><span>Last 24 hours, one bar per check</span><span>now</span></div>` : ''}
<div class="grid">${groupHtml}</div>
<h3>People who tried to pay and couldn't (last 7 days)</h3>
${attemptsHtml}
<p class="foot">Checks run every 15 minutes. An email goes out only when something new breaks or needs a look, or when something is resolved. A problem that's already been reported doesn't email again. This page refreshes itself every 2 minutes.</p>
</main>
<script>
document.getElementById('run').addEventListener('click', function () {
  var b = this; b.disabled = true; b.textContent = 'Running checks…';
  fetch('/api/health', { method: 'POST', headers: { 'X-Status-Key': ${JSON.stringify(key).replace(/</g, '\\u003c')} } })
    .then(function (r) { if (!r.ok) throw new Error(r.status); location.reload(); })
    .catch(function () { b.disabled = false; b.textContent = 'Could not run. Try again'; });
});
</script>
</body></html>`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!hasStatusKey(req)) {
    res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!DOCTYPE html><title>Status</title><p style="font-family:sans-serif;padding:40px">This status page needs its private link.</p>');
    return;
  }
  let runs = [];
  let attempts = [];
  let error = null;
  try {
    [runs, attempts] = await Promise.all([
      latestRuns(96),
      selectRows('payment_attempts', {
        select: 'created_at,source,stage,reason,account,first_name,last_name,company,email,phone,invoice_amount,user_agent',
        created_at: `gte.${new Date(Date.now() - 7 * 86400000).toISOString()}`,
        order: 'created_at.desc',
        limit: '200',
      }),
    ]);
  } catch (err) {
    error = err.message;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (error) {
    res.status(503).end(`<!DOCTYPE html><title>✕ HB Systems Status</title><body style="font-family:sans-serif;padding:40px;background:#fdecea"><h1>Status page can't read its database</h1><p>${esc(error)}</p><p>That usually means the payment log database (Supabase) is down, which also stops payments from being recorded.</p></body>`);
    return;
  }
  const key = Array.isArray(req.query?.key) ? req.query.key[0] : req.query?.key;
  res.status(200).end(renderStatus({ runs, attempts, key }));
}
