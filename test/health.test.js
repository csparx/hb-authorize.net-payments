import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  confirmed, FORM_MARKERS, issueLinksCheck, requestFormCheck, accountCheck, attemptsCheck, payPageCheck, runChecks, siteCheck, transactionsCheck, turnstileCheck,
} from '../lib/health.js';
import { buildAlert, decideAlert } from '../lib/monitor.js';
import { renderStatus } from '../api/status.js';
import healthHandler from '../api/health.js';
import statusHandler from '../api/status.js';
import { mockReq, mockRes, setEnv } from './helpers.js';

beforeEach(() => setEnv({ SUPABASE_SCHEMA: 'hb_payments', AUTHNET_SANDBOX_MODE: 'false', ...liveCreds(), STATUS_KEY: 'status-key', CRON_SECRET: 'cron-secret' }));

function liveCreds() {
  const o = {};
  for (const c of ['HB', 'PW', 'EXPO', 'PWSHOW']) Object.assign(o, { [`AUTHNET_${c}_LOGIN_ID`]: `${c}l`, [`AUTHNET_${c}_TXN_KEY`]: `${c}t`, [`AUTHNET_${c}_CLIENT_KEY`]: `${c}c` });
  return o;
}
const env = () => process.env;
const res = (body, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const goodForm = (code) => `<div id="hb-pay" data-account="${code}"><script>var API_BASE='https://hb-authorizenet-payments.vercel.app';function feeOf(c){return ${FORM_MARKERS.fee};} sendBeacon(API_BASE+'${FORM_MARKERS.reporting}');sendBeacon(API_BASE+'${FORM_MARKERS.visits}')</script></div>`;

/* ---- payment pages ---- */
test('payment link redirecting to Wufoo is broken', async () => {
  const f = async () => res('', 301, { location: 'https://hattonbrown.wufoo.com/forms/abc/' });
  const r = await payPageCheck('hb', f, env());
  assert.equal(r.status, 'fail');
  assert.match(r.detail, /wufoo/);
});
test('payment link: same-site redirect is followed; current form is OK', async () => {
  let n = 0;
  const f = async (url) => (n++ === 0 ? res('', 301, { location: '/payhb/' }) : res(goodForm('hb')));
  assert.equal((await payPageCheck('hb', f, env())).status, 'ok');
});
test('payment page with the old fee math or wrong account is broken', async () => {
  assert.equal((await payPageCheck('hb', async () => res(goodForm('hb').replace(FORM_MARKERS.fee, 'Math.floor((c * 3 + 50) / 100)')), env())).status, 'fail');
  assert.equal((await payPageCheck('hb', async () => res(goodForm('pw')), env())).status, 'fail');
  assert.equal((await payPageCheck('hb', async () => res('<p>hello</p>'), env())).status, 'fail');
  assert.equal((await payPageCheck('hb', async () => res('', 500), env())).status, 'fail');
});

/* ---- Authorize.net ---- */
test('Authorize.net credentials: accepted, rejected, missing, sandbox', async () => {
  assert.equal((await accountCheck('pw', async () => res({ messages: { resultCode: 'Ok' } }), env())).status, 'ok');
  const bad = await accountCheck('pw', async () => res('\uFEFF' + JSON.stringify({ messages: { resultCode: 'Error', message: [{ code: 'E00007', text: 'User authentication failed' }] } })), env());
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /E00007/);
  delete process.env.AUTHNET_HB_TXN_KEY;
  assert.equal((await accountCheck('hb', async () => res({}), env())).status, 'fail');
  process.env.AUTHNET_SANDBOX_MODE = 'true';
  assert.equal((await accountCheck('pw', async () => res({ messages: { resultCode: 'Ok' } }), env())).status, 'warn');
});
test('a check that throws reports itself as failed instead of crashing the run', async () => {
  const r = await accountCheck('pw', async () => { throw new Error('ECONNRESET'); }, env());
  assert.equal(r.status, 'fail');
  assert.match(r.detail, /ECONNRESET/);
});

/* ---- Turnstile ---- */
test('Turnstile: a made-up token rejected as invalid-input-response means our secret works', async () => {
  const ts = (codes) => async () => res({ success: false, 'error-codes': codes });
  assert.equal((await turnstileCheck(ts(['invalid-input-response']), env())).status, 'ok');
  assert.equal((await turnstileCheck(ts(['invalid-input-secret']), env())).status, 'fail');
  assert.equal((await turnstileCheck(async () => { throw new Error('x'); }, env())).status, 'warn');
});

/* ---- activity ---- */
test('attempts: deploy pings and bots are ignored; real people warn; a broken form fails', async () => {
  const now = Date.now();
  const rows = (list) => async () => res(list);
  const noise = [{ stage: 'security_check', user_agent: 'curl/8.5.0' }, { stage: 'honeypot' }, { stage: 'validation', email: 'check@example.com' }];
  assert.equal((await attemptsCheck(rows(noise), env(), now)).status, 'ok');
  const person = { stage: 'validation', email: 'a@b.com', user_agent: 'Mozilla/5.0' };
  const w = await attemptsCheck(rows([...noise, person, { ...person }]), env(), now);
  assert.equal(w.status, 'warn');
  assert.match(w.detail, /2 problems from about 1 person/);
  assert.equal((await attemptsCheck(rows([{ stage: 'form_load', user_agent: 'Mozilla/5.0' }]), env(), now)).status, 'fail');
});
test('transactions: approved without emails or with errors fails; declines only warn', async () => {
  const now = Date.now();
  const t = (list) => async () => res(list);
  const good = { status: 'approved', receipt_email_sent: true, internal_email_sent: true };
  assert.equal((await transactionsCheck(t([good]), env(), now)).status, 'ok');
  assert.equal((await transactionsCheck(t([{ ...good, internal_email_sent: false }]), env(), now)).status, 'fail');
  assert.equal((await transactionsCheck(t([{ status: 'error' }]), env(), now)).status, 'fail');
  assert.equal((await transactionsCheck(t([{ status: 'declined' }]), env(), now)).status, 'warn');
});

/* ---- WordPress sites ---- */
const tlsWith = (daysLeft) => ({
  connect: (opts, cb) => {
    const s = new EventEmitter();
    s.getPeerCertificate = () => ({ valid_to: new Date(Date.now() + daysLeft * 86400000 + 3600000).toUTCString() });
    s.end = () => {};
    s.destroy = () => {};
    setImmediate(cb);
    return s;
  },
});
const wp = (homeHtml, homeStatus = 200, apiOk = true) => async (url) =>
  url.includes('/wp-json/') ? res(apiOk ? '{"name":"Site"}' : '<html>', apiOk ? 200 : 404) : res(homeHtml, homeStatus);

test('WordPress site: healthy, critical error, database error, down, cert expiring', async () => {
  const now = Date.now();
  assert.equal((await siteCheck('www.example.com', wp('<html>ok</html>'), now, tlsWith(60))).status, 'ok');
  const crit = await siteCheck('www.example.com', wp('<p>There has been a critical error on this website.</p>'), now, tlsWith(60));
  assert.equal(crit.status, 'fail');
  assert.match(crit.detail, /critical error/);
  assert.equal((await siteCheck('x.com', wp('<h1>Error establishing a database connection</h1>', 500), now, tlsWith(60))).status, 'fail');
  assert.equal((await siteCheck('x.com', async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }, now, tlsWith(60))).status, 'fail');
  const cert = await siteCheck('x.com', wp('<html>ok</html>'), now, tlsWith(5));
  assert.equal(cert.status, 'warn');
  assert.match(cert.detail, /expires in 5 days/);
  assert.equal((await siteCheck('x.com', wp('<html>ok</html>'), now, tlsWith(-1))).status, 'fail');
  assert.equal((await siteCheck('x.com', wp('<html>ok</html>', 200, false), now, tlsWith(60))).status, 'warn');
});

/* ---- whole run ---- */
test('runChecks: everything healthy reports all systems go', async () => {
  const f = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('hattonbrown.net/pay')) {
      const code = { payhb: 'hb', paypw: 'pw', payexpo: 'expo', paypwshow: 'pwshow' }[/\/(pay[a-z]+)\//.exec(u)[1]];
      return res(goodForm(code));
    }
    if (u.includes('authorize.net/xml')) return res({ messages: { resultCode: 'Ok' } });
    if (u.includes('siteverify')) return res({ success: false, 'error-codes': ['invalid-input-response'] });
    if (u.includes('payment_transactions') && u.includes('status=eq.approved')) return res([{ created_at: new Date().toISOString(), account: 'hb' }]);
    if (u.includes('supabase.co')) return res([]);
    if (u.includes('/wp-json/')) return res('{"name":"x"}');
    if (u.includes('/digital/')) return res(goodRequestPage(3));
    if (u.includes('/issue-links')) return res('<form><input type="email" name="hbdi_links_email"></form>');
    return res('<html>fine</html>');
  };
  const run = await runChecks({ env: env(), fetchImpl: f, siteDeps: tlsWith(60), retryPauseMs: 0 });
  const bad = run.checks.filter((c) => c.status !== 'ok');
  assert.deepEqual(bad, []);
  assert.equal(run.overall, 'ok');
  assert.ok(run.checks.length >= 20);
});

/* ---- alerts ---- */
const run = (checks) => ({ overall: checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok', checks });
const c = (id, status, detail = '', group = 'WordPress sites') => ({ id, name: id, group, status, detail });

test('alerts: a new problem emails once and never repeats while unchanged', () => {
  const healthy = run([c('site_a', 'ok'), c('site_b', 'ok')]);
  const broken = run([c('site_a', 'fail', 'down'), c('site_b', 'ok')]);
  assert.equal(decideAlert(broken, healthy).kind, 'new');
  assert.equal(decideAlert(broken, broken), null);
  assert.equal(decideAlert(broken, broken), null, 'still no email hours later');
  assert.equal(decideAlert(healthy, healthy), null);
});
test('alerts: amber getting worse to broken is new; broken easing to amber is not', () => {
  const amber = run([c('site_a', 'warn', 'cert expires in 10 days')]);
  const red = run([c('site_a', 'fail', 'cert expired')]);
  assert.equal(decideAlert(red, amber).kind, 'new');
  assert.equal(decideAlert(amber, red), null);
});
test('alerts: each fix sends a resolved email, even while other problems stay open', () => {
  const both = run([c('site_a', 'fail', 'down'), c('site_b', 'fail', 'down'), c('quiet', 'warn', '19 days', 'Customer activity (last 24 hours)')]);
  const oneFixed = run([c('site_a', 'ok', 'Up'), c('site_b', 'fail', 'down'), c('quiet', 'warn', '19 days', 'Customer activity (last 24 hours)')]);
  const d = decideAlert(oneFixed, both);
  assert.equal(d.kind, 'resolved');
  const m = buildAlert(d, {});
  assert.match(m.subject, /Resolved: site_a/);
  assert.match(m.text, /Still open/);
  assert.match(m.text, /site_b/);
  const allGood = run([c('site_a', 'ok'), c('site_b', 'ok')]);
  assert.match(buildAlert(decideAlert(allGood, oneFixed), {}).subject, /Resolved: all systems go/);
});
test('alerts: another person getting stuck is new; the 24-hour window moving on is silent', () => {
  const g = 'Customer activity (last 24 hours)';
  const one = run([c('attempts', 'warn', '1 problem from about 1 person', g)]);
  const two = run([c('attempts', 'warn', '2 problems from about 2 people', g)]);
  assert.equal(decideAlert(one, one), null);
  assert.equal(decideAlert(two, one).kind, 'new');
  assert.equal(decideAlert(one, two), null, 'fewer, because one aged out');
  assert.equal(decideAlert(run([c('attempts', 'ok', 'Nobody', g)]), one), null, 'aging out is not a fix');
});
test('alert email for a new problem lists it first and links to the status page', () => {
  const prev = run([c('page_hb', 'ok'), c('site_b', 'fail', 'down')]);
  const cur = run([c('page_hb', 'fail', 'Link sends people to Wufoo', 'Payment pages'), c('site_b', 'fail', 'down')]);
  const m = buildAlert(decideAlert(cur, prev), { STATUS_KEY: 'k' });
  assert.match(m.subject, /Problem: page_hb$/);
  assert.ok(m.text.indexOf('Wufoo') < m.text.indexOf('Still open'));
  assert.match(m.text, /\/status\?key=k/);
});

/* ---- endpoints / page ---- */
test('health and status endpoints need the cron secret or status key', async () => {
  let r = mockRes();
  await healthHandler(mockReq({ method: 'GET' }), r);
  assert.equal(r.statusCode, 401);
  r = mockRes();
  r.end = function (b) { this.body = b; this.ended = true; return this; };
  await statusHandler(mockReq({ method: 'GET', query: { key: 'wrong' } }), r);
  assert.equal(r.statusCode, 401);
});
test('status page: all good, stale schedule, and escapes customer-entered text', () => {
  const now = Date.now();
  const ok = { created_at: new Date(now - 5 * 60000).toISOString(), trigger: 'schedule', overall: 'ok', duration_ms: 3000, results: run([c('site_a', 'ok', 'Up')]) };
  assert.match(renderStatus({ runs: [ok], attempts: [], now }), /All systems go/);
  const old = { ...ok, created_at: new Date(now - 90 * 60000).toISOString() };
  assert.match(renderStatus({ runs: [old], attempts: [], now }), /Checks have stopped running/);
  const html = renderStatus({ runs: [ok], attempts: [{ created_at: ok.created_at, stage: 'validation', first_name: '<script>x</script>', user_agent: 'Mozilla' }], now });
  assert.ok(!html.includes('<script>x</script>'));
  assert.match(html, /Form had errors/);
});

test('a certificate that does not cover the address is explained plainly', async () => {
  const f = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }); };
  const r = await siteCheck('www.pelice-expo.com', f, Date.now(), tlsWith(60));
  assert.equal(r.status, 'fail');
  assert.match(r.detail, /doesn't cover www\.pelice-expo\.com/);
});

test('a single failed attempt that works on retry is not reported as broken', async () => {
  let n = 0;
  const flaky = async () => (n++ === 0 ? { status: 'fail', detail: 'Homepage did not answer within 15 seconds.' } : { status: 'ok', detail: 'Up.' });
  const r = await confirmed(flaky, { pauseMs: 0 });
  assert.equal(r.status, 'ok');
  assert.match(r.detail, /fine on retry/);
  let m = 0;
  const down = async () => { m++; return { status: 'fail', detail: 'down' }; };
  assert.equal((await confirmed(down, { pauseMs: 0 })).status, 'fail');
  assert.equal(m, 2);
});

const goodRequestPage = (n) =>
  `<form class="hbdi-rq-form" method="post"><select name="hbdi_issue"><option value="0">The latest issue</option>${'<option value="1">Issue</option>'.repeat(n)}</select><input type="email" name="hbdi_email"></form>`;

test('issue request form: up, missing, empty issue list, page gone', async () => {
  const r = await requestFormCheck('timberharvesting.com', async () => res(goodRequestPage(80)));
  assert.equal(r.status, 'ok');
  assert.match(r.detail, /80 issues/);
  assert.equal((await requestFormCheck('x.com', async () => res('<p>Welcome</p>'))).status, 'fail');
  assert.equal((await requestFormCheck('x.com', async () => res(goodRequestPage(0)))).status, 'warn');
  assert.equal((await requestFormCheck('x.com', async () => res('Not found', 404))).status, 'fail');
  assert.equal((await requestFormCheck('x.com', async () => res('<p>There has been a critical error on this website.</p>'))).status, 'fail');
});

test('staff issue-links page: up or broken', async () => {
  assert.equal((await issueLinksCheck(async () => res('<input type="email" name="hbdi_links_email">'))).status, 'ok');
  assert.equal((await issueLinksCheck(async () => res('<p>hi</p>'))).status, 'fail');
  assert.equal((await issueLinksCheck(async () => res('', 500))).status, 'fail');
});

test('alerts: a slow homepage shows on the dashboard but never emails, coming or going', async () => {
  const slow = await siteCheck('x.com', async (url) => {
    if (!url.includes('/wp-json/')) await new Promise((r) => setTimeout(r, 0));
    return url.includes('/wp-json/') ? res('{"a":1}') : res('<html>ok</html>');
  }, Date.now(), tlsWith(60));
  assert.equal(slow.status, 'ok');
  const quietWarn = { ...c('site_x', 'warn', 'Very slow homepage (12.0s).'), quiet: true };
  assert.equal(decideAlert(run([quietWarn]), run([c('site_x', 'ok')])), null);
  assert.equal(decideAlert(run([c('site_x', 'ok')]), run([quietWarn])), null);
  assert.equal(decideAlert(run([c('site_x', 'fail', 'down')]), run([quietWarn])).kind, 'new');
});
