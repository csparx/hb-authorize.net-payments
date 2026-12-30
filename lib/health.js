// Health checks for the payment system and every Hatton-Brown WordPress site.
// Each check returns { id, group, name, status: 'ok' | 'warn' | 'fail', detail, ms }.
//   fail = something is broken now (people can't pay, a site is down)
//   warn = needs a look today (someone hit a problem, a cert expires soon, ...)
// Checks never throw; a check that can't run reports itself as failed.

import tls from 'node:tls';
import { ACCOUNTS, getAccount } from './accounts.js';
import { ENDPOINTS } from './authnet.js';
import { emailConfig } from './email.js';
import { selectRows } from './supabase.js';
import { verifyTurnstile } from './turnstile.js';

export const PAY_PAGES = { hb: 'payhb', pw: 'paypw', expo: 'payexpo', pwshow: 'paypwshow' };
export const PAY_HOST = 'https://www.hattonbrown.net';
export const DEFAULT_SITES = [
  'www.hattonbrown.net',
  'www.timberprocessing.com',
  'timberharvesting.com',
  'www.southernloggintimesmagazine.com',
  'www.panelworldmag.com',
  'www.powerequipmenttrade.com',
  'woodbioenergymagazine.com',
  'timberprocessingandenergyexpo.com',
  'pelice-expo.com',
  'www.pelice-expo.com',
  'bioenergyshow.com',
  'www.bioenergyshow.com',
];
// The form code a page must contain, so the page and the server agree.
export const FORM_MARKERS = {
  fee: 'Math.floor((c * 3) / 100)',
  reporting: '/api/report',
  visits: '/api/visit',
};
const UA = 'Mozilla/5.0 (compatible; HB-Status-Check/1.0; +https://hb-authorizenet-payments.vercel.app/status)';
const SLOW_MS = 10000; // homepage HTML slower than this is badly degraded, not just a slow host
const CERT_WARN_DAYS = 14;

export function sites(env = process.env) {
  const list = String(env.HEALTH_SITES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_SITES;
}

const ok = (detail) => ({ status: 'ok', detail });
const warn = (detail) => ({ status: 'warn', detail });
const fail = (detail) => ({ status: 'fail', detail });

async function timed(id, group, name, fn) {
  const t0 = Date.now();
  let r;
  try {
    r = await fn();
  } catch (err) {
    r = fail(`Check could not run: ${err?.message || err}`);
  }
  return { id, group, name, ...r, ms: Date.now() - t0 };
}

async function get(url, fetchImpl, { timeout = 12000, redirect = 'manual', headers = {} } = {}) {
  return fetchImpl(url, { redirect, headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
}

/* ---------------- payment pages on hattonbrown.net ---------------- */

/** Follows redirects only while they stay on the same host; reports where it ends up. */
async function fetchPage(url, fetchImpl) {
  let current = url;
  const host = new URL(url).host;
  for (let hop = 0; hop < 4; hop++) {
    const resp = await get(current, fetchImpl, { headers: { 'Cache-Control': 'no-cache' } });
    if (resp.status >= 300 && resp.status < 400) {
      const next = new URL(resp.headers.get('location') || '', current).toString();
      if (new URL(next).host !== host) return { redirectedAway: next, status: resp.status };
      current = next;
      continue;
    }
    return { status: resp.status, url: current, html: await resp.text() };
  }
  return { status: 0, error: 'too many redirects' };
}

export function payPageCheck(code, fetchImpl, env) {
  const slug = PAY_PAGES[code];
  return timed(`page_${code}`, 'Payment pages', `hattonbrown.net/${slug}`, async () => {
    const p = await fetchPage(`${PAY_HOST}/${slug}/`, fetchImpl);
    if (p.redirectedAway) return fail(`Link sends people to ${p.redirectedAway} instead of the payment form.`);
    if (p.error) return fail(p.error);
    if (p.status !== 200) return fail(`Page returned HTTP ${p.status}.`);
    const html = p.html;
    if (!html.includes('id="hb-pay"')) return fail('Page loads, but the payment form is missing from it.');
    const apiBase = env.HEALTH_API_BASE || 'https://hb-authorizenet-payments.vercel.app';
    if (!html.includes(apiBase)) return fail(`Form points at a different payment server (expected ${apiBase}).`);
    if (html.includes('data-account=') && !html.includes(`data-account="${code}"`)) {
      return fail(`Form on this page is set up for a different account than ${code}.`);
    }
    if (!html.includes(FORM_MARKERS.fee)) return fail('Form calculates the fee differently from the server; payments may be rejected.');
    if (!html.includes(FORM_MARKERS.reporting)) return warn('Form is an older copy without problem reporting.');
    if (!html.includes(FORM_MARKERS.visits)) return warn('Form is an older copy without visit tracking.');
    return ok('Loads the current payment form.');
  });
}

/* ---------------- payment app ---------------- */

export function accountCheck(code, fetchImpl, env) {
  return timed(`authnet_${code}`, 'Payment processing', `Authorize.net: ${code.toUpperCase()}`, async () => {
    const account = getAccount(code, env);
    if (!account) return fail('Account credentials are missing from the payment app; the form shows "unavailable".');
    const resp = await fetchImpl(ENDPOINTS[account.environment], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authenticateTestRequest: { merchantAuthentication: { name: account.loginId, transactionKey: account.transactionKey } },
      }),
      signal: AbortSignal.timeout(12000),
    });
    const json = JSON.parse((await resp.text()).replace(/^\uFEFF/, ''));
    if (json?.messages?.resultCode !== 'Ok') {
      const m = json?.messages?.message?.[0];
      return fail(`Authorize.net rejected the credentials (${m?.code || resp.status}: ${m?.text || 'no message'}).`);
    }
    if (account.environment === 'sandbox') return warn('Credentials work, but this account is in TEST mode: no real charges.');
    return ok('Live credentials accepted.');
  });
}

export function turnstileCheck(fetchImpl, env) {
  return timed('turnstile', 'Payment processing', 'Bot protection (Cloudflare Turnstile)', async () => {
    if (!env.TURNSTILE_SITE_KEY) return fail('Site key missing; the form cannot load.');
    // A made-up token must be rejected as an invalid *response*; any other answer means our secret is wrong.
    const r = await verifyTurnstile('hb-status-check', null, { env, fetchImpl });
    if (r.reason === 'invalid-input-response') return ok('Secret key accepted by Cloudflare.');
    if (r.reason === 'unreachable') return warn('Could not reach Cloudflare to verify.');
    if (r.reason === 'not_configured') return fail('Secret key missing; every payment is refused.');
    return fail(`Cloudflare answered "${r.reason}"; every payment would be refused.`);
  });
}

export function databaseCheck(fetchImpl, env) {
  return timed('database', 'Payment processing', 'Payment log database (Supabase)', async () => {
    await selectRows('payment_transactions', { select: 'id', limit: '1' }, { env, fetchImpl });
    await selectRows('payment_attempts', { select: 'id', limit: '1' }, { env, fetchImpl });
    return ok('Reachable.');
  });
}

export function emailConfigCheck(env) {
  return timed('email_config', 'Payment processing', 'Receipt + notification email setup', async () => {
    const cfg = emailConfig(env, 'live');
    if (!cfg) return fail('Resend key or sender missing; no receipts or notifications are sent.');
    if (!cfg.internalTo.length) return fail('No internal notification recipients set.');
    return ok(`Notifications go to ${cfg.internalTo.length} address${cfg.internalTo.length === 1 ? '' : 'es'}.`);
  });
}

export function scriptsCheck(fetchImpl) {
  return timed('scripts', 'Payment processing', 'Outside services the form loads', async () => {
    const targets = [
      ['Authorize.net Accept.js', 'https://js.authorize.net/v1/Accept.js', true],
      ['Cloudflare Turnstile', 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', true],
      ['Debit/credit card lookup', 'https://data.handyapi.com/bin/424242', false],
    ];
    const results = await Promise.all(
      targets.map(async ([label, url, critical]) => {
        try {
          const r = await get(url, fetchImpl, { redirect: 'follow', timeout: 8000 });
          return r.ok ? null : [label, critical, `HTTP ${r.status}`];
        } catch (e) {
          return [label, critical, e?.name === 'TimeoutError' ? 'timed out' : 'unreachable'];
        }
      }),
    );
    const bad = results.filter(Boolean);
    if (bad.some((b) => b[1])) return fail(bad.map((b) => `${b[0]}: ${b[2]}`).join('; ') + '. The form cannot work without it.');
    if (bad.length) return warn(`${bad.map((b) => `${b[0]}: ${b[2]}`).join('; ')}. Customers are asked to pick credit or debit instead.`);
    return ok('Accept.js, Turnstile and card lookup all respond.');
  });
}

/* ---------------- activity: what actually happened to real people ---------------- */

const DAY = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
// Attempts that aren't real customers: deploy pings, scripts, bots that filled the hidden field.
export const isNoise = (a) => a.stage === 'honeypot' || /^(curl|python|go-http|node-fetch|axios)/i.test(a.user_agent || '') || a.email === 'check@example.com';
const BROKEN_STAGES = new Set(['form_load', 'page_setup', 'connection_lost', 'account_unavailable', 'form_config', 'service_unavailable']);

export function attemptsCheck(fetchImpl, env, now) {
  return timed('attempts', 'Customer activity (last 24 hours)', 'People who tried to pay and couldn\'t', async () => {
    const rows = await selectRows(
      'payment_attempts',
      { select: 'created_at,source,stage,reason,account,first_name,last_name,company,email,user_agent', created_at: `gte.${iso(now - DAY)}`, order: 'created_at.desc', limit: '200' },
      { env, fetchImpl },
    );
    const real = rows.filter((a) => !isNoise(a));
    if (!real.length) return ok('Nobody was turned away.');
    const broken = real.filter((a) => BROKEN_STAGES.has(a.stage));
    const people = new Set(real.map((a) => (a.email || '').toLowerCase() || `${a.first_name} ${a.last_name}`.trim() || a.stage)).size;
    const stages = [...new Set(real.map((a) => a.stage))].join(', ');
    const msg = `${real.length} problem${real.length === 1 ? '' : 's'} from about ${people} ${people === 1 ? 'person' : 'people'} (${stages}). See the list below to follow up.`;
    return broken.length ? fail(msg) : warn(msg);
  });
}

export function transactionsCheck(fetchImpl, env, now) {
  return timed('transactions', 'Customer activity (last 24 hours)', 'Payments sent to Authorize.net', async () => {
    const rows = await selectRows(
      'payment_transactions',
      { select: 'created_at,status,environment,receipt_email_sent,internal_email_sent', environment: 'eq.live', created_at: `gte.${iso(now - DAY)}`, limit: '500' },
      { env, fetchImpl },
    );
    const approved = rows.filter((r) => r.status === 'approved');
    const errors = rows.filter((r) => r.status === 'error');
    const declined = rows.filter((r) => r.status === 'declined');
    const noEmail = approved.filter((r) => !r.receipt_email_sent || !r.internal_email_sent);
    const summary = `${approved.length} approved, ${declined.length} declined, ${errors.length} error${errors.length === 1 ? '' : 's'}.`;
    if (noEmail.length) return fail(`${summary} ${noEmail.length} approved payment${noEmail.length === 1 ? ' is' : 's are'} missing the receipt or staff email.`);
    if (errors.length) return fail(`${summary} Errors mean the outcome was unclear or the payment system refused it.`);
    if (declined.length) return warn(`${summary} Declines are the card issuer's decision, usually not a system problem.`);
    return ok(rows.length ? summary : 'No payments in the last 24 hours.');
  });
}

export function lastPaymentCheck(fetchImpl, env, now) {
  return timed('last_payment', 'Customer activity (last 24 hours)', 'Time since the last payment', async () => {
    const [row] = await selectRows(
      'payment_transactions',
      { select: 'created_at,account', status: 'eq.approved', environment: 'eq.live', order: 'created_at.desc', limit: '1' },
      { env, fetchImpl },
    );
    if (!row) return warn('No live payments recorded yet.');
    const days = Math.floor((now - Date.parse(row.created_at)) / DAY);
    const warnDays = Number(env.HEALTH_QUIET_DAYS || 7);
    const when = days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
    if (days >= warnDays) return warn(`Last payment was ${when}. That's unusually quiet; make sure people are reaching the form.`);
    return ok(`Last payment was ${when} (${row.account.toUpperCase()}).`);
  });
}

/* ---------------- WordPress sites ---------------- */

const WP_BROKEN = [
  [/Error establishing a database connection/i, 'database connection error'],
  [/There has been a critical error on this website/i, 'WordPress "critical error"'],
  [/Briefly unavailable for scheduled maintenance/i, 'stuck in maintenance mode'],
  [/<b>(Fatal error|Parse error)<\/b>/i, 'PHP fatal error on the page'],
];

export function certDaysLeft(host, { now = Date.now(), connect = tls.connect } = {}) {
  return new Promise((resolve, reject) => {
    const sock = connect({ host, port: 443, servername: host, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      if (!cert?.valid_to) return reject(new Error('no certificate'));
      resolve(Math.floor((Date.parse(cert.valid_to) - now) / DAY));
    });
    sock.on('timeout', () => { sock.destroy(); reject(new Error('TLS timed out')); });
    sock.on('error', reject);
  });
}

export function siteCheck(host, fetchImpl, now, deps = {}) {
  return timed(`site_${host}`, 'WordPress sites', host, async () => {
    const problems = [];
    const notes = [];
    const t0 = Date.now();
    let home;
    try {
      home = await get(`https://${host}/`, fetchImpl, { redirect: 'follow', timeout: 15000 });
    } catch (e) {
      if (e?.name === 'TimeoutError') return fail('Homepage did not answer within 15 seconds.');
      return fail(`${networkProblem(e?.cause?.code || e?.code, host)} (${e?.cause?.code || e?.message}).`);
    }
    const homeMs = Date.now() - t0;
    const html = await home.text();
    if (home.status >= 500) return fail(`Homepage returned HTTP ${home.status}.`);
    if (home.status >= 400) problems.push(['fail', `homepage returned HTTP ${home.status}`]);
    for (const [re, label] of WP_BROKEN) if (re.test(html)) problems.push(['fail', label]);
    if (homeMs > SLOW_MS) problems.push(['warn', `very slow homepage (${(homeMs / 1000).toFixed(1)}s)`]);
    else notes.push(`homepage ${(homeMs / 1000).toFixed(1)}s`);

    try {
      const api = await get(`https://${host}/wp-json/`, fetchImpl, { redirect: 'follow', timeout: 10000 });
      const body = await api.text();
      if (!api.ok || !body.trim().startsWith('{')) problems.push(['warn', `WordPress API not responding (HTTP ${api.status}); forms and plugins that rely on it may fail`]);
    } catch {
      problems.push(['warn', 'WordPress API did not answer']);
    }

    try {
      const days = await certDaysLeft(host, { now, ...deps });
      if (days < 0) problems.push(['fail', 'SSL certificate has EXPIRED; browsers block the site']);
      else if (days <= CERT_WARN_DAYS) problems.push(['warn', `SSL certificate expires in ${days} day${days === 1 ? '' : 's'}`]);
      else notes.push(`SSL ${days} days left`);
    } catch (e) {
      problems.push(['warn', `could not read SSL certificate (${e.message})`]);
    }

    if (problems.some((p) => p[0] === 'fail')) return fail(cap(problems.map((p) => p[1]).join('; ')) + '.');
    if (problems.length) {
      // Slowness alone shows on the dashboard but never emails: the shared server slows every site at once for a few minutes at a time.
      const onlySlow = problems.every((p) => p[1].startsWith('very slow homepage'));
      return { ...warn(cap(problems.map((p) => p[1]).join('; ')) + '.'), ...(onlySlow ? { quiet: true } : {}) };
    }
    return ok(`Up, ${notes.join(', ')}.`);
  });
}
const NETWORK_PROBLEMS = {
  ERR_TLS_CERT_ALTNAME_INVALID: (h) => `The SSL certificate doesn't cover ${h}, so browsers show a security warning and won't open it`,
  CERT_HAS_EXPIRED: () => 'The SSL certificate has expired, so browsers block the site',
  DEPTH_ZERO_SELF_SIGNED_CERT: () => 'The site has a self-signed SSL certificate, so browsers block it',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: () => 'The SSL certificate chain is incomplete; some browsers block the site',
  ENOTFOUND: (h) => `${h} doesn't resolve (DNS problem or the domain lapsed)`,
  ECONNREFUSED: () => 'The server refused the connection; the web server may be down',
  ECONNRESET: () => 'The server dropped the connection',
};
export function networkProblem(code, host) {
  const f = NETWORK_PROBLEMS[code];
  return f ? f(host) : 'Homepage unreachable';
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/* ---------------- digital issue requests ---------------- */

// Each magazine's /digital page is where old Issuu links send readers to ask for their issue link.
export const REQUEST_SITES = [
  'timberharvesting.com',
  'www.timberprocessing.com',
  'www.southernloggintimesmagazine.com',
  'www.panelworldmag.com',
  'www.powerequipmenttrade.com',
  'woodbioenergymagazine.com',
];
export const ISSUE_LINKS_URL = 'https://www.hattonbrown.net/issue-links';

export function requestSites(env = process.env) {
  const list = String(env.HEALTH_REQUEST_SITES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : REQUEST_SITES;
}

export function requestFormCheck(host, fetchImpl) {
  return timed(`request_${host}`, 'Digital issue requests', `${host.replace(/^www\./, '')}/digital`, async () => {
    const resp = await get(`https://${host}/digital/`, fetchImpl, { redirect: 'follow', timeout: 15000 });
    const html = await resp.text();
    if (resp.status === 404) return fail('Request page is missing (404). Old Issuu links send readers here, so they can\'t ask for their issue.');
    if (resp.status !== 200) return fail(`Request page returned HTTP ${resp.status}.`);
    for (const [re, label] of WP_BROKEN) if (re.test(html)) return fail(`Request page shows a ${label}.`);
    if (!html.includes('hbdi-rq-form') || !html.includes('name="hbdi_email"')) {
      return fail('Request page loads, but the request form is missing (form may have been turned off in the plugin settings).');
    }
    const picker = /<select[^>]*name="hbdi_issue"[^>]*>([\s\S]*?)<\/select>/.exec(html);
    const issues = picker ? (picker[1].match(/<option/g) || []).length - 1 : -1; // minus "The latest issue"
    if (picker && issues < 1) return warn('Request form works, but its issue list is empty; readers can only ask for "the latest issue".');
    return ok(picker ? `Form is up, ${issues} issue${issues === 1 ? '' : 's'} to choose from.` : 'Form is up.');
  });
}

export function issueLinksCheck(fetchImpl) {
  return timed('issue_links', 'Digital issue requests', 'Staff issue-links page (hattonbrown.net)', async () => {
    const resp = await get(ISSUE_LINKS_URL, fetchImpl, { redirect: 'follow', timeout: 15000 });
    const html = await resp.text();
    if (resp.status !== 200) return fail(`Page returned HTTP ${resp.status}; staff can't look up issue links.`);
    if (!html.includes('hbdi_links_email')) return fail('Page loads, but the staff sign-in box is missing.');
    return ok('Sign-in page is up.');
  });
}

/* ---------------- run everything ---------------- */

/** Re-runs a failed check once after a short pause, so a single slow or dropped request isn't reported as an outage. */
export async function confirmed(run, { pauseMs = 5000 } = {}) {
  const first = await run();
  if (first.status !== 'fail') return first;
  await new Promise((r) => setTimeout(r, pauseMs));
  const second = await run();
  return second.status === 'fail' ? second : { ...second, detail: `${second.detail} (one slow or failed attempt, fine on retry)` };
}

export async function runChecks({ env = process.env, fetchImpl = fetch, now = Date.now(), siteDeps, retryPauseMs = 5000 } = {}) {
  const retry = (fn) => confirmed(fn, { pauseMs: retryPauseMs });
  // Homepages first, on their own: the other checks hit uncached pages (payment
  // pages, /digital, the API) on the same sites, and run together they queue for
  // the site's few PHP workers and make a cached homepage look several seconds slow.
  const siteChecks = await Promise.all(sites(env).map((h) => retry(() => siteCheck(h, fetchImpl, now, siteDeps))));
  const before = await Promise.all([
    ...ACCOUNTS.map((c) => retry(() => payPageCheck(c, fetchImpl, env))),
    ...ACCOUNTS.map((c) => retry(() => accountCheck(c, fetchImpl, env))),
    turnstileCheck(fetchImpl, env),
    databaseCheck(fetchImpl, env),
    emailConfigCheck(env),
    scriptsCheck(fetchImpl),
    attemptsCheck(fetchImpl, env, now),
    transactionsCheck(fetchImpl, env, now),
    lastPaymentCheck(fetchImpl, env, now),
    ...requestSites(env).map((h) => retry(() => requestFormCheck(h, fetchImpl))),
    retry(() => issueLinksCheck(fetchImpl)),
  ]);
  const n = before.length - requestSites(env).length - 1;
  const checks = [...before.slice(0, n), ...siteChecks, ...before.slice(n)];
  const overall = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok';
  return { overall, checks, ranAt: new Date(now).toISOString() };
}
