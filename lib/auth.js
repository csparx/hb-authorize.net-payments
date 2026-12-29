import { timingSafeEqual } from 'node:crypto';

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Status key from ?key=, or the X-Status-Key header. */
export function hasStatusKey(req, env = process.env) {
  const q = Array.isArray(req.query?.key) ? req.query.key[0] : req.query?.key;
  return safeEqual(q || req.headers['x-status-key'], env.STATUS_KEY);
}

/** Vercel Cron sends "Authorization: Bearer <CRON_SECRET>". */
export function isCron(req, env = process.env) {
  return safeEqual(req.headers.authorization, env.CRON_SECRET ? `Bearer ${env.CRON_SECRET}` : '');
}
