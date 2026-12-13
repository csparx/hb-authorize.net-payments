import test from 'node:test';
import assert from 'node:assert/strict';
import { insertTransaction, updateTransaction, countRecentByIp } from '../lib/supabase.js';

const baseEnv = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-role' };

function recorder() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-range': '0-0/3' } });
    if (init.method === 'PATCH') return new Response(null, { status: 204 });
    return new Response(JSON.stringify([{ id: 'row-1' }]), { status: 201 });
  };
  return { calls, fetchImpl };
}

test('no schema headers when SUPABASE_SCHEMA is unset', async () => {
  const { calls, fetchImpl } = recorder();
  await insertTransaction({ a: 1 }, { env: baseEnv, fetchImpl });
  assert.equal(calls[0].init.headers['Content-Profile'], undefined);
  assert.equal(calls[0].init.headers['Accept-Profile'], undefined);
});

test('SUPABASE_SCHEMA sets Accept-Profile and Content-Profile on every call', async () => {
  const env = { ...baseEnv, SUPABASE_SCHEMA: 'hb_payments' };
  const { calls, fetchImpl } = recorder();
  assert.equal(await insertTransaction({ a: 1 }, { env, fetchImpl }), 'row-1');
  await updateTransaction('row-1', { b: 2 }, { env, fetchImpl });
  assert.equal(await countRecentByIp('203.0.113.9', '2026-01-01T00:00:00Z', { env, fetchImpl }), 3);
  for (const { init } of calls) {
    assert.equal(init.headers['Content-Profile'], 'hb_payments');
    assert.equal(init.headers['Accept-Profile'], 'hb_payments');
  }
});
