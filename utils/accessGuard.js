/**
 * ============================================================
 *  utils/accessGuard.js
 *  Protección de la página embed (/v).
 *
 *  Solo permite abrir el reproductor cuando la petición viene de una
 *  página de Yeflix (o del propio proxy). Un enlace copiado y pegado
 *  en otro sitio, en Discord, WhatsApp o en la barra del navegador
 *  no lleva Referer de Yeflix y recibe 403.
 *
 *  No toca /proxy, /play, /extract ni /fetch: los segmentos HLS y
 *  Chromecast siguen exactamente igual.
 *
 *  El bloqueo ya NO depende de NODE_ENV: se aplica en cualquier host
 *  público (Vercel y VPS por igual) y solo se salta en localhost o con
 *  EMBED_GUARD=off. Así la VPS, que arranca con `npm start` y sin esa
 *  variable, protege igual que Vercel.
 *
 *  Dominios permitidos: EMBED_ALLOWED_HOSTS + PROXY_ALLOWED_EMBED_HOSTS
 *  (ambas coma separadas).
 * ============================================================
 */

'use strict';

const DEFAULT_ALLOWED_HOSTS = [
  'yeflix.bond',
  'www.yeflix.bond',
  'yeflix.lovestoblog.com',
];

/** Devuelve el hostname en minúsculas de una URL, o '' si no es válida. */
function hostFrom(value) {
  if (!value) return '';
  try {
    return new URL(value).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

/** Host de la petición, sin puerto y con soporte de IPv6 entre corchetes. */
function requestHost(req) {
  const raw = String(req.get('host') || '').toLowerCase();
  const v6 = raw.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (v6) return v6[1];
  return raw.split(':')[0];
}

/** Hosts extra permitidos como origen del reproductor (coma separada). */
function extraEmbedHosts() {
  return String(process.env.PROXY_ALLOWED_EMBED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Lista de dominios permitidos (variables de entorno opcionales). */
function allowedHosts() {
  const raw = process.env.EMBED_ALLOWED_HOSTS;
  const base = raw
    ? raw
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean)
    : DEFAULT_ALLOWED_HOSTS;

  const extra = extraEmbedHosts().filter((h) => !base.includes(h));
  return base.concat(extra);
}

/** ¿El host está en la lista (incluyendo subdominios)? */
function hostAllowed(host, list) {
  if (!host) return false;
  return list.some((allowed) => host === allowed || host.endsWith('.' + allowed));
}

/** ¿Es una dirección local de desarrollo? (no se bloquea ahí) */
function isLoopbackHost(host) {
  if (!host) return false;
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  );
}

/** frame-ancestors a partir de los dominios permitidos (apex + subdominios). */
function frameAncestors(list) {
  const sources = ["'self'"];
  for (const host of list) {
    sources.push('https://' + host);
    if (!host.startsWith('www.')) sources.push('https://*.' + host);
  }
  return 'frame-ancestors ' + sources.join(' ');
}

function forbiddenPage(res) {
  res.status(403);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
      '<title>403 · Acceso restringido</title>' +
      '<style>body{margin:0;height:100vh;display:flex;align-items:center;' +
      'justify-content:center;background:#000;color:#fff;font-family:Roboto,system-ui,sans-serif;' +
      'text-align:center;padding:24px}strong{color:#ff0000;font-size:15px;letter-spacing:2px}' +
      'h1{font-size:22px;margin:12px 0 6px}p{color:rgba(255,255,255,.6);font-size:14px;margin:0}</style>' +
      '</head><body><div><strong>YEFLIX</strong><h1>Acceso restringido</h1>' +
      '<p>Este reproductor solo puede verse desde yeflix.bond.</p></div></body></html>'
  );
}

/**
 * Middleware para GET /v
 */
function embedGuard(req, res, next) {
  const selfHost = requestHost(req);

  // Escape hatch explícito y desarrollo local (localhost / 127.0.0.1 / ::1).
  if (process.env.EMBED_GUARD === 'off' || isLoopbackHost(selfHost)) return next();

  const refererHost = hostFrom(req.get('referer'));
  const allowed = allowedHosts();

  const fromSite = hostAllowed(refererHost, allowed);
  const fromSelf = !!selfHost && refererHost === selfHost;

  if (fromSite || fromSelf) {
    res.setHeader('Content-Security-Policy', frameAncestors(allowed));
    res.setHeader('Vary', 'Referer');
    return next();
  }

  return forbiddenPage(res);
}

module.exports = { embedGuard, hostFrom, hostAllowed, allowedHosts, DEFAULT_ALLOWED_HOSTS };
