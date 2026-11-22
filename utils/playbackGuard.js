/**
 * ============================================================
 *  utils/playbackGuard.js
 *  Límite de peticiones por IP para /p/<token>.
 *
 *  HLS pide un segmento detrás de otro: el límite es holgado a propósito
 *  (50 req/s sostenidas, ráfaga de 150). Solo frena a quien intente bajar
 *  la película en 20 conexiones en paralelo o recorra tokens en bucle.
 *
 *  Es en memoria y best-effort: si el hosting es serverless, cada instancia
 *  cuenta lo suyo. No es un WAF, es un freno.
 * ============================================================
 */

'use strict';

const CAPACITY = Number(process.env.PROXY_RATE_BURST) > 0 ? Number(process.env.PROXY_RATE_BURST) : 150;
const REFILL_PER_SEC = Number(process.env.PROXY_RATE_PER_SEC) > 0 ? Number(process.env.PROXY_RATE_PER_SEC) : 50;
const MAX_IPS = 5000;

const buckets = new Map();

function now() {
  return Date.now();
}

function take(ip) {
  if (!ip) return true;

  const t = now();
  let bucket = buckets.get(ip);
  if (!bucket) {
    if (buckets.size >= MAX_IPS) {
      // Purga simple: el más antiguo por marca de tiempo.
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [key, value] of buckets) {
        if (value.ts < oldestTs) { oldestTs = value.ts; oldestKey = key; }
      }
      if (oldestKey) buckets.delete(oldestKey);
    }
    bucket = { tokens: CAPACITY, ts: t };
    buckets.set(ip, bucket);
  }

  const elapsed = Math.max(0, (t - bucket.ts) / 1000);
  bucket.tokens = Math.min(CAPACITY, bucket.tokens + elapsed * REFILL_PER_SEC);
  bucket.ts = t;

  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

/** Middleware para las rutas de reproducción. */
function playbackRateLimit(req, res, next) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.headers['x-real-ip']
    || req.ip
    || '';

  if (take(ip)) return next();

  res.status(429);
  res.setHeader('Retry-After', '5');
  res.setHeader('Cache-Control', 'no-store');
  return res.end();
}

module.exports = { playbackRateLimit, take };
