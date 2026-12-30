import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import visit from '../api/visit.js';
import { visitRow } from '../lib/visits.js';
import { installFetch, mockReq, mockRes, setEnv } from './helpers.js';

let net;
beforeEach(() => setEnv({ SUPABASE_SCHEMA: 'hb_payments' }));
afterEach(() => net?.restore());

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130';
const req = (body, origin) => { const r = mockReq({ body, ...(origin ? { origin } : {}) }); r.headers['user-agent'] = BROWSER; return r; };
const rows = (calls) => calls.filter((c) => c.url.includes('/rest/v1/payment_visits')).map((c) => ({ url: c.url, headers: c.init.headers, row: JSON.parse(c.init.body) }));

test('a visit step is stored anonymously and duplicates are ignored', async () => {
  net = installFetch({});
  const res = mockRes();
  await visit(req(JSON.stringify({ visit: 'abc123def456', account: 'hb', step: 'viewed', ref: 'WWW.Google.com', mobile: true })), res);
  assert.equal(res.statusCode, 204);
  const r = rows(net.calls);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].row, { visit_id: 'abc123def456', step: 'viewed', account: 'hb', referrer_host: 'www.google.com', device: 'mobile' });
  assert.match(r[0].url, /on_conflict=visit_id,step/);
  assert.match(r[0].headers.Prefer, /ignore-duplicates/);
});

test('bad steps, bad ids, unknown accounts and bots are ignored', () => {
  assert.equal(visitRow({ visit: 'abc123def456', step: 'hacked', account: 'hb' }, BROWSER), null);
  assert.equal(visitRow({ visit: 'x', step: 'viewed', account: 'hb' }, BROWSER), null);
  assert.equal(visitRow({ visit: 'abc123def456', step: 'viewed', account: 'hb' }, 'Googlebot/2.1'), null);
  assert.equal(visitRow({ visit: 'abc123def456', step: 'viewed', account: 'hb', ref: '<script>' }, BROWSER).referrer_host, null);
});

test('unknown account is accepted silently but not stored', async () => {
  net = installFetch({});
  const res = mockRes();
  await visit(req(JSON.stringify({ visit: 'abc123def456', account: 'nope', step: 'viewed' })), res);
  assert.equal(res.statusCode, 204);
  assert.equal(rows(net.calls).length, 0);
});

test('requests from other sites are refused', async () => {
  net = installFetch({});
  const res = mockRes();
  await visit(req('{}', 'https://evil.example'), res);
  assert.equal(res.statusCode, 403);
});
