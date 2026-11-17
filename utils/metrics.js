/**
 * ============================================================
 *  utils/metrics.js
 *  Instrumentación de solo-lectura para medir Data Transfer
 *  y TTFF sin alterar el comportamiento del proxy.
 *
 *  En Vercel cada invocación puede vivir en una instancia distinta,
 *  así que los contadores en memoria sirven para /metrics local y
 *  los `console.log('[meter] ...')` son la fuente real en producción
 *  (Runtime Logs).
 * ============================================================
 */

'use strict';

const MAX_HOSTS = 40;
const MAX_RECENT = 30;

const state = {
  since: Date.now(),
  proxy: {
    requests: 0,
    bytes: 0,
    errors: 0,          // respuestas >= 400
    totalMs: 0,
    byKind: {
      manifest: { requests: 0, bytes: 0 },
      segment:  { requests: 0, bytes: 0 },
      other:    { requests: 0, bytes: 0 },
    },
    byHost: {},
    recent: [],
  },
  ttff: {
    samples: 0,
    msSum: 0,
    bytesSum: 0,
    byMode: {},   // direct | proxy | unknown
    byProvider: {},
    recent: [],
  },
};

/** Clasifica una petición de /proxy según su URL de destino. */
function classifyKind(url, forceM3u8) {
  if (!url) return 'other';
  const u = String(url).toLowerCase();
  if (forceM3u8 === '1' || forceM3u8 === true) return 'manifest';
  if (/\.m3u8?(\?|$)/.test(u) || /\/(master|index|playlist)\.(m3u8|txt)/.test(u)) return 'manifest';
  if (/\.(ts|m4s|mp4)(\?|$)/.test(u) || /\/seg-/.test(u)) return 'segment';
  return 'other';
}

function hostOf(url) {
  try { return new URL(url).host || '?'; } catch { return '?'; }
}

function recordProxy(entry) {
  const { bytes = 0, kind = 'other', host = '?', status = 0, ms = 0 } = entry;
  const p = state.proxy;

  p.requests += 1;
  p.bytes += bytes;
  p.totalMs += ms;
  if (status >= 400) p.errors += 1;

  const bucket = p.byKind[kind] || p.byKind.other;
  bucket.requests += 1;
  bucket.bytes += bytes;

  if (!p.byHost[host]) {
    if (Object.keys(p.byHost).length >= MAX_HOSTS) {
      // Presupuesto acotado: descartamos el host con menos bytes.
      const victim = Object.keys(p.byHost)
        .sort((a, b) => p.byHost[a].bytes - p.byHost[b].bytes)[0];
      delete p.byHost[victim];
    }
    p.byHost[host] = { requests: 0, bytes: 0 };
  }
  p.byHost[host].requests += 1;
  p.byHost[host].bytes += bytes;

  p.recent.push({ kind, host, status, bytes, ms });
  if (p.recent.length > MAX_RECENT) p.recent.shift();

  // Una línea por petición: en Vercel esto es lo que permite sumar
  // el Data Transfer real desde Runtime Logs.
  console.log(
    `[meter] proxy kind=${kind} host=${host} status=${status} bytes=${bytes} ms=${ms}`
  );
}

function recordTtff(entry) {
  const { ms = 0, mode = 'unknown', provider = '?', bytes = 0, play = -1, manifest = -1 } = entry;
  const t = state.ttff;

  t.samples += 1;
  t.msSum += ms;
  t.bytesSum += bytes;

  if (!t.byMode[mode]) t.byMode[mode] = { samples: 0, msSum: 0, bytesSum: 0 };
  t.byMode[mode].samples += 1;
  t.byMode[mode].msSum += ms;
  t.byMode[mode].bytesSum += bytes;

  if (!t.byProvider[provider]) t.byProvider[provider] = { samples: 0, msSum: 0, bytesSum: 0 };
  t.byProvider[provider].samples += 1;
  t.byProvider[provider].msSum += ms;
  t.byProvider[provider].bytesSum += bytes;

  t.recent.push({ ms, mode, provider, bytes, play, manifest });
  if (t.recent.length > MAX_RECENT) t.recent.shift();

  console.log(
    `[meter] ttff mode=${mode} provider=${provider} ms=${ms} proxyBytes=${bytes} play=${play}ms manifest=${manifest}ms`
  );
}

function snapshot() {
  const avg = (sum, n) => (n ? Math.round(sum / n) : 0);
  // MB con 2 decimales para leerlo rápido en local.
  const mb = v => Math.round((v / (1024 * 1024)) * 100) / 100;

  return {
    since: new Date(state.since).toISOString(),
    uptimeSec: Math.round((Date.now() - state.since) / 1000),
    proxy: {
      requests: state.proxy.requests,
      bytes: state.proxy.bytes,
      megabytes: mb(state.proxy.bytes),
      errors: state.proxy.errors,
      avgMs: avg(state.proxy.totalMs, state.proxy.requests),
      byKind: Object.fromEntries(
        Object.entries(state.proxy.byKind).map(([k, v]) => [
          k,
          { requests: v.requests, bytes: v.bytes, megabytes: mb(v.bytes) },
        ])
      ),
      byHost: Object.fromEntries(
        Object.entries(state.proxy.byHost)
          .sort((a, b) => b[1].bytes - a[1].bytes)
          .map(([h, v]) => [h, { requests: v.requests, bytes: v.bytes, megabytes: mb(v.bytes) }])
      ),
      recent: state.proxy.recent.slice(-10),
    },
    ttff: {
      samples: state.ttff.samples,
      avgMs: avg(state.ttff.msSum, state.ttff.samples),
      avgProxyBytes: avg(state.ttff.bytesSum, state.ttff.samples),
      byMode: Object.fromEntries(
        Object.entries(state.ttff.byMode).map(([m, v]) => [
          m,
          { samples: v.samples, avgMs: avg(v.msSum, v.samples), avgProxyBytes: avg(v.bytesSum, v.samples) },
        ])
      ),
      byProvider: Object.fromEntries(
        Object.entries(state.ttff.byProvider).map(([p, v]) => [
          p,
          { samples: v.samples, avgMs: avg(v.msSum, v.samples) },
        ])
      ),
      recent: state.ttff.recent.slice(-10),
    },
  };
}

/**
 * Middleware: mide bytes realmente escritos al cliente en /proxy.
 * No toca el cuerpo ni las cabeceras; solo envuelve write/end.
 */
function proxyMetricsMiddleware(req, res, next) {
  if (!req.path || !req.path.startsWith('/proxy')) return next();

  const t0 = process.hrtime.bigint();
  const target = typeof req.query.url === 'string' ? decodeURIComponent(req.query.url) : '';
  const kind = classifyKind(target, req.query.forceM3u8);
  const host = hostOf(target);
  let bytes = 0;

  const origWrite = res.write;
  const origEnd = res.end;

  res.write = function (chunk, encoding, callback) {
    if (chunk) {
      bytes += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    }
    return origWrite.call(this, chunk, encoding, callback);
  };

  res.end = function (chunk, encoding, callback) {
    if (chunk && typeof chunk !== 'function') {
      bytes += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    }
    return origEnd.call(this, chunk, encoding, callback);
  };

  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    recordProxy({ bytes, kind, host, status: res.statusCode, ms: Math.round(ms) });
  });

  next();
}

/** Router de /metrics: snapshot JSON + alta de muestras TTFF del reproductor. */
function metricsRouter() {
  const express = require('express');
  const router = express.Router();

  router.get('/', (_req, res) => res.json(snapshot()));

  router.get('/ttff', (req, res) => {
    const ms = Number(req.query.ms);
    const toMs = v => (v === undefined || v === '' || Number.isNaN(Number(v)) ? -1 : Math.round(Number(v)));
    recordTtff({
      ms: Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0,
      mode: String(req.query.mode || 'unknown').slice(0, 16),
      provider: String(req.query.provider || '?').slice(0, 32),
      bytes: Number(req.query.bytes) || 0,
      play: toMs(req.query.play),
      manifest: toMs(req.query.manifest),
    });
    res.status(204).end();
  });

  return router;
}

module.exports = { proxyMetricsMiddleware, metricsRouter, recordProxy, recordTtff, snapshot };
