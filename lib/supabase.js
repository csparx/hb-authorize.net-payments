// Minimal Supabase PostgREST client (service role, server-side only). No SDK dependency.

const TABLE = 'payment_transactions';

function conf(env, table = TABLE) {
  const url = env.SUPABASE_URL?.replace(/\/+$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase is not configured');
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  // Optional Postgres schema (e.g. 'hb_payments' on the shared sparks-apps project).
  // PostgREST reads it from Accept-Profile (GET/HEAD) and Content-Profile (POST/PATCH).
  const schema = env.SUPABASE_SCHEMA?.trim();
  if (schema) {
    headers['Accept-Profile'] = schema;
    headers['Content-Profile'] = schema;
  }
  return { base: `${url}/rest/v1/${table}`, headers };
}

/** Inserts a row and returns its id (null if the response carried none). */
export async function insertTransaction(row, { env = process.env, fetchImpl = fetch } = {}) {
  const { base, headers } = conf(env);
  const resp = await fetchImpl(`${base}?select=id`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'return=representation' },
    body: JSON.stringify(row),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Supabase insert failed: HTTP ${resp.status}`);
  try {
    return (await resp.json())?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

export async function updateTransaction(id, patch, { env = process.env, fetchImpl = fetch } = {}) {
  const { base, headers } = conf(env);
  const resp = await fetchImpl(`${base}?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { ...headers, Prefer: 'return=minimal' },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Supabase update failed: HTTP ${resp.status}`);
}

/** Number of logged attempts from this IP since `sinceIso`. */
export async function countRecentByIp(ip, sinceIso, { env = process.env, fetchImpl = fetch } = {}) {
  const { base, headers } = conf(env);
  const qs = new URLSearchParams({ select: 'id', ip_address: `eq.${ip}`, created_at: `gte.${sinceIso}` });
  const resp = await fetchImpl(`${base}?${qs}`, {
    method: 'HEAD',
    headers: { ...headers, Prefer: 'count=exact', Range: '0-0' },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Supabase count failed: HTTP ${resp.status}`);
  const total = /\/(\d+)$/.exec(resp.headers.get('content-range') || '')?.[1];
  if (total == null) throw new Error('Supabase count missing content-range');
  return Number(total);
}

/** Inserts a row into payment_attempts (rejected or failed attempts that never reached Authorize.net). */
export async function insertAttempt(row, { env = process.env, fetchImpl = fetch } = {}) {
  const { base, headers } = conf(env, 'payment_attempts');
  const resp = await fetchImpl(base, {
    method: 'POST',
    headers: { ...headers, Prefer: 'return=minimal' },
    body: JSON.stringify(row),
    signal: AbortSignal.timeout(3000),
  });
  if (!resp.ok) throw new Error(`Supabase attempt insert failed: HTTP ${resp.status}`);
}

/** GET rows from any table in the configured schema. params are PostgREST query params. */
export async function selectRows(table, params = {}, { env = process.env, fetchImpl = fetch } = {}) {
  const { base, headers } = conf(env, table);
  const resp = await fetchImpl(`${base}?${new URLSearchParams(params)}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Supabase read of ${table} failed: HTTP ${resp.status}`);
  return resp.json();
}

export async function insertRow(table, row, { env = process.env, fetchImpl = fetch, prefer = 'return=minimal' } = {}) {
  const { base, headers } = conf(env, table);
  const resp = await fetchImpl(base, {
    method: 'POST',
    headers: { ...headers, Prefer: prefer },
    body: JSON.stringify(row),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Supabase insert into ${table} failed: HTTP ${resp.status}`);
}

export async function deleteRows(table, params, { env = process.env, fetchImpl = fetch } = {}) {
  const { base, headers } = conf(env, table);
  const resp = await fetchImpl(`${base}?${new URLSearchParams(params)}`, {
    method: 'DELETE',
    headers: { ...headers, Prefer: 'return=minimal' },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`Supabase delete from ${table} failed: HTTP ${resp.status}`);
}
