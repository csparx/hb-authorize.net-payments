import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/config.js';
import { mockReq, mockRes, setEnv } from './helpers.js';

beforeEach(() => setEnv());

test('returns public keys only for an allowed, configured account', async () => {
  const res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'pw' } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { apiLoginId: 'pwLogin', clientKey: 'pwClientKey', environment: 'sandbox', turnstileSiteKey: 'ts-site' });
  assert.equal(JSON.stringify(res.body).includes('pwSecretTxnKey'), false);
  assert.equal(res.headers['access-control-allow-origin'], 'https://hattonbrown.net');
});

test('rejects unknown accounts', async () => {
  const res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'evil' } }), res);
  assert.equal(res.statusCode, 400);
});

test('sandbox: accounts without their own sandbox credentials share Panel World\'s', async () => {
  for (const account of ['hb', 'expo', 'pwshow']) {
    const res = mockRes();
    await handler(mockReq({ method: 'GET', query: { account } }), res);
    assert.equal(res.statusCode, 200, account);
    assert.deepEqual([res.body.apiLoginId, res.body.clientKey, res.body.environment], ['pwLogin', 'pwClientKey', 'sandbox']);
  }
});

test('sandbox: an account\'s own sandbox credentials win over the shared ones', async () => {
  setEnv({ AUTHNET_SANDBOX_HB_LOGIN_ID: 'hbL', AUTHNET_SANDBOX_HB_TXN_KEY: 'hbT', AUTHNET_SANDBOX_HB_CLIENT_KEY: 'hbC' });
  const res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'hb' } }), res);
  assert.equal(res.body.apiLoginId, 'hbL');
});

test('sandbox: with no Panel World sandbox credentials either, nothing is available', async () => {
  setEnv();
  for (const k of Object.keys(process.env)) if (k.startsWith('AUTHNET_SANDBOX_PW_')) delete process.env[k];
  const res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'hb' } }), res);
  assert.equal(res.statusCode, 500);
});

test('live mode never falls back: an account without live credentials is unavailable', async () => {
  setEnv({ AUTHNET_SANDBOX_MODE: 'false', AUTHNET_PW_LOGIN_ID: 'liveL', AUTHNET_PW_TXN_KEY: 'liveT', AUTHNET_PW_CLIENT_KEY: 'liveC' });
  let res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'pw' } }), res);
  assert.equal(res.statusCode, 200);
  for (const account of ['hb', 'expo', 'pwshow']) {
    res = mockRes();
    await handler(mockReq({ method: 'GET', query: { account } }), res);
    assert.equal(res.statusCode, 500, account);
    assert.equal(JSON.stringify(res.body).includes('liveL'), false, account);
  }
});

test('uses live credentials when sandbox mode is off', async () => {
  setEnv({ AUTHNET_SANDBOX_MODE: 'false', AUTHNET_PW_LOGIN_ID: 'liveL', AUTHNET_PW_TXN_KEY: 'liveT', AUTHNET_PW_CLIENT_KEY: 'liveC' });
  const res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'pw' } }), res);
  assert.equal(res.body.apiLoginId, 'liveL');
  assert.equal(res.body.environment, 'live');
});

test('CORS: disallowed origin blocked, preflight answered, localhost only outside production', async () => {
  let res = mockRes();
  await handler(mockReq({ method: 'GET', origin: 'https://evil.example', query: { account: 'pw' } }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.headers['access-control-allow-origin'], undefined);

  res = mockRes();
  await handler(mockReq({ method: 'OPTIONS', origin: 'https://www.hattonbrown.net' }), res);
  assert.equal(res.statusCode, 204);

  res = mockRes();
  await handler(mockReq({ method: 'GET', origin: 'http://localhost:8080', query: { account: 'pw' } }), res);
  assert.equal(res.statusCode, 200);

  setEnv({ VERCEL_ENV: 'production' });
  res = mockRes();
  await handler(mockReq({ method: 'GET', origin: 'http://localhost:8080', query: { account: 'pw' } }), res);
  assert.equal(res.statusCode, 403);
});

test('AUTHNET_LIVE_ACCOUNTS: the named account reports live with its own keys, the others stay sandbox', async () => {
  setEnv({ AUTHNET_LIVE_ACCOUNTS: ' PW , ', AUTHNET_PW_LOGIN_ID: 'liveL', AUTHNET_PW_TXN_KEY: 'liveT', AUTHNET_PW_CLIENT_KEY: 'liveC' });
  let res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'pw' } }), res);
  assert.deepEqual([res.body.apiLoginId, res.body.environment], ['liveL', 'live']);
  assert.equal(JSON.stringify(res.body).includes('liveT'), false);
  res = mockRes();
  await handler(mockReq({ method: 'GET', query: { account: 'hb' } }), res);
  assert.deepEqual([res.body.apiLoginId, res.body.environment], ['pwLogin', 'sandbox']);
});

test('AUTHNET_LIVE_ACCOUNTS unset or empty changes nothing', async () => {
  for (const v of [undefined, '', '  ']) {
    setEnv(v === undefined ? {} : { AUTHNET_LIVE_ACCOUNTS: v });
    const res = mockRes();
    await handler(mockReq({ method: 'GET', query: { account: 'pw' } }), res);
    assert.equal(res.body.environment, 'sandbox');
  }
});
