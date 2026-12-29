import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import charge from '../api/charge.js';
import report from '../api/report.js';
import { MAX_LOGS_PER_IP } from '../lib/attempts.js';
import { installFetch, mockReq, mockRes, setEnv, validBody } from './helpers.js';

let net;
beforeEach(() => setEnv({ SUPABASE_SCHEMA: 'hb_payments' }));
afterEach(() => net?.restore());

const attemptRows = (calls) =>
  calls.filter((c) => c.url.includes('/rest/v1/payment_attempts')).map((c) => ({ headers: c.init.headers, row: JSON.parse(c.init.body) }));
const runCharge = async (body, reqOpts = {}) => {
  const res = mockRes();
  await charge(mockReq({ body, ...reqOpts }), res);
  return res;
};
const runReport = async (body, reqOpts = {}) => {
  const res = mockRes();
  await report(mockReq({ body, ...reqOpts }), res);
  return res;
};

test('failed security check is logged with who it was, never the token or card data', async () => {
  net = installFetch({ turnstile: () => new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] })) });
  const res = await runCharge(validBody());
  assert.equal(res.statusCode, 400);

  const rows = attemptRows(net.calls);
  assert.equal(rows.length, 1);
  const { row, headers } = rows[0];
  assert.equal(headers['Content-Profile'], 'hb_payments');
  assert.equal(row.source, 'server');
  assert.equal(row.stage, 'security_check');
  assert.equal(row.reason, 'invalid-input-response');
  assert.equal(row.http_status, 400);
  assert.equal(row.email, 'ada@example.com');
  assert.equal(row.company, 'Analytical Engines Inc');
  assert.equal(row.invoice_amount, '1000.00');
  assert.equal(row.account, 'pw');
  assert.equal(row.environment, 'sandbox');
  const text = JSON.stringify(row);
  for (const secret of ['ts-token', 'nonce-abc', 'COMMON.ACCEPT']) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.equal(find(net.calls, 'authorize.net'), undefined);
});

const find = (calls, s) => calls.find((c) => c.url.includes(s));

test('form errors are logged with the fields that failed', async () => {
  net = installFetch();
  const res = await runCharge(validBody({ email: 'not-an-email', company: '' }));
  assert.equal(res.statusCode, 400);
  const [{ row }] = attemptRows(net.calls);
  assert.equal(row.stage, 'validation');
  assert.match(row.reason, /email/);
  assert.match(row.reason, /company/);
  assert.equal(row.first_name, 'Ada');
});

test('rate limit, total changed and unavailable store are logged', async () => {
  net = installFetch({ count: () => new Response(null, { status: 200, headers: { 'content-range': '*/9' } }) });
  assert.equal((await runCharge(validBody())).statusCode, 429);
  assert.equal(attemptRows(net.calls)[0].row.stage, 'rate_limited');
  net.restore();

  net = installFetch();
  assert.equal((await runCharge(validBody({ expectedTotal: '5.00' }))).statusCode, 409);
  assert.equal(attemptRows(net.calls)[0].row.stage, 'total_changed');
  net.restore();

  net = installFetch({ count: () => new Response(null, { status: 500 }) });
  assert.equal((await runCharge(validBody())).statusCode, 503);
  assert.equal(attemptRows(net.calls)[0].row.stage, 'service_unavailable');
});

test('a successful payment does not write an attempt row', async () => {
  net = installFetch();
  assert.equal((await runCharge(validBody())).statusCode, 200);
  assert.equal(attemptRows(net.calls).length, 0);
});

test('if the attempt log is down, the person still gets the normal answer', async () => {
  net = installFetch({
    turnstile: () => new Response(JSON.stringify({ success: false })),
    insert: (init) => new Response('{}', { status: 500 }),
  });
  const res = await runCharge(validBody());
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Security check failed/);
});

test('one IP cannot flood the attempt log', async () => {
  net = installFetch();
  for (let i = 0; i < MAX_LOGS_PER_IP + 5; i++) await runCharge(validBody({ email: 'bad' }));
  assert.equal(attemptRows(net.calls).length, MAX_LOGS_PER_IP);
});

test('report: the form page can log a browser-side problem', async () => {
  net = installFetch();
  const body = JSON.stringify({ account: 'hb', environment: 'live', stage: 'form_load', reason: 'config', message: 'could not load', page: '/payhb/' });
  const res = await runReport(body);
  assert.equal(res.statusCode, 204);
  const [{ row }] = attemptRows(net.calls);
  assert.deepEqual(
    [row.source, row.stage, row.account, row.environment, row.reason, row.page_url],
    ['browser', 'form_load', 'hb', 'live', 'config', '/payhb/'],
  );
});

test('report: other sites, unknown stages and bad accounts are refused or dropped', async () => {
  net = installFetch();
  assert.equal((await runReport(JSON.stringify({ stage: 'form_load' }), { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await runReport(JSON.stringify({ stage: 'anything' }))).statusCode, 400);
  assert.equal((await runReport(JSON.stringify({ stage: 'card_read', account: 'evil' }))).statusCode, 204);
  assert.equal(attemptRows(net.calls).length, 1);
  assert.equal(attemptRows(net.calls)[0].row.account, null);
});

test('a card number typed into a text box is never stored in payment_attempts', async () => {
  net = installFetch();
  const res = await runCharge(validBody({ company: 'Acme 4111 1111 1111 1111', phone: '4111-1111-1111-1111' }));
  assert.equal(res.statusCode, 400); // rejected by validation because of the card number
  const [{ row }] = attemptRows(net.calls);
  assert.equal(row.stage, 'validation');
  assert.equal(row.company, '[removed: looked like a card number]');
  assert.equal(row.phone, '[removed: looked like a card number]');
  assert.equal(row.email, 'ada@example.com', 'other fields are kept');
  assert.equal(JSON.stringify(row).includes('4111'), false);
});

test('browser reports cannot store a card number either', async () => {
  net = installFetch();
  await runReport({ stage: 'card_read', reason: 'Accept.js', message: 'card 5424 0000 0000 0015 failed', account: 'pw' });
  const [{ row }] = attemptRows(net.calls);
  assert.equal(row.message, '[removed: looked like a card number]');
  assert.equal(row.reason, 'Accept.js');
});
