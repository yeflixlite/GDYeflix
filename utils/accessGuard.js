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
 *  Dominios permitidos por defecto: EMBED_ALLOWED_HOSTS (coma separada).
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

/** Lista de dominios permitidos (variable de entorno opcional). */
function allowedHosts() {
  const raw = process.env.EMBED_ALLOWED_HOSTS;
  if (!raw) return DEFAULT_ALLOWED_HOSTS;
  else {
    return raw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
  }
}

/** ¿El host está en la lista (incluyendo subdominios)? */
function hostAllowed(host, list) {
  if (!host) return false;
  return list.some((allowed) => host === allowed || host.endsWith('.' + allowed));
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
  // En local (npm start / nodemon) no se bloquea nada.
  if (process.env.NODE_ENV !== 'production') return next();

  const refererHost = hostFrom(req.get('referer'));
  const selfHost = String(req.get('host') || '').split(':')[0].toLowerCase();
  const allowed = allowedHosts();

  const fromSite = hostAllowed(refererHost, allowed);
  const fromSelf = !!selfHost && refererHost === selfHost;

  if (fromSite || fromSelf) {
    res.setHeader(
      'Content-Security-Policy',
      'frame-ancestors https://yeflix.bond https://www.yeflix.bond https://yeflix.lovestoblog.com'
    );
    res.setHeader('Vary', 'Referer');
    return next();
  }

  return forbiddenPage(res);
}

module.exports = { embedGuard, hostFrom, hostAllowed, allowedHosts, DEFAULT_ALLOWED_HOSTS };
