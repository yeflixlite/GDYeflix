/**
 * ============================================================
 *  utils/playbackToken.js
 *  Enlaces de reproducción opacos para /p/<token>
 *
 *  Antes el reproductor pedía:
 *    /proxy?url=https://cdn-real.com/hls/x.m3u8&referer=...&cookie=...
 *  → en devtools se veía la URL del CDN, el referer y la cookie, y
 *    cualquiera podía copiarla y usarla desde otro sitio.
 *
 *  Ahora pide:
 *    /p/v1.AbCdEf...   (sin información legible dentro)
 *
 *  El token es un blob AES-256-GCM (cifrado + autenticado) con la URL real,
 *  el referer, la cookie y una caducidad. Sin la clave del servidor no se
 *  puede leer ni modificar; y no existe un almacén de sesiones, así que
 *  funciona igual en un proceso único (Render/Railway/Docker) y en
 *  serverless (Vercel), donde cada petición puede caer en otra instancia.
 *
 *  Clave:
 *    PROXY_TOKEN_SECRET (recomendado, definirlo en el panel del hosting)
 *    → si no existe, se usa una clave estable por despliegue (Vercel) o una
 *      efímera por proceso, avisando por consola.
 * ============================================================
 */

'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { allowedHosts, hostFrom, hostAllowed } = require('./accessGuard');

// Cuánto vive un enlace. 4h cubre de sobra una película; los segmentos
// heredan la caducidad del manifest del que salieron.
const TTL_MINUTES = Number(process.env.PROXY_TOKEN_TTL_MINUTES) > 0
  ? Number(process.env.PROXY_TOKEN_TTL_MINUTES)
  : 240;
const DEFAULT_TTL_MS = TTL_MINUTES * 60 * 1000;

// Un token legítimo nunca llega a esto; evita procesar basura enorme.
const MAX_TOKEN_LENGTH = 12000;

const RESOLVED = (() => {
  const env = (process.env.PROXY_TOKEN_SECRET || process.env.TOKEN_SECRET || '').trim();
  if (env) return { secret: env, weak: false, source: 'PROXY_TOKEN_SECRET' };

  // Serverless: una clave derivada del commit es estable entre instancias del
  // mismo despliegue (evita que el vídeo se corte por caer en otra lambda).
  if (process.env.VERCEL_GIT_COMMIT_SHA) {
    return { secret: 'deploy:' + process.env.VERCEL_GIT_COMMIT_SHA, weak: true, source: 'commit del despliegue' };
  }

  return { secret: 'ephemeral:' + crypto.randomBytes(24).toString('hex'), weak: true, source: 'clave efímera por proceso' };
})();

const KEY = crypto.createHash('sha256').update('yeflix-playback-token-v1|' + RESOLVED.secret).digest();

if (RESOLVED.weak) {
  console.warn(
    `[PlaybackToken] ⚠️  Sin PROXY_TOKEN_SECRET (usando ${RESOLVED.source}).\n` +
    '                 Define PROXY_TOKEN_SECRET en las variables de entorno del hosting\n' +
    '                 para que los enlaces no se puedan descifrar ni falsificar.'
  );
}

/** Cifra un objeto JSON en un blob base64url (AES-256-GCM + gzip). */
function seal(payload) {
  const packed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([cipher.update(packed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1.' + Buffer.concat([iv, tag, body]).toString('base64url');
}

/** Descifra un blob creado por seal(). Devuelve null si es inválido/manipulado. */
function open(token) {
  if (!token || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;

  const raw = token.startsWith('v1.') ? token.slice(3) : token;
  try {
    const buf = Buffer.from(raw, 'base64url');
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const body = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(body), decipher.final()]);
    return JSON.parse(zlib.gunzipSync(out).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Crea un token de reproducción.
 * @param {object} fields  u=url, r=referer, c=cookie, p=provider, b=embed_url,
 *                         f=forceM3u8, w=wrapM3u8, d=directSegments, s=sid, ip
 * @param {object} [opts]  ttlMs: caducidad propia; exp: caducidad heredada
 */
function issueToken(fields, opts = {}) {
  const now = Date.now();
  const inherited = Number(opts.exp || fields.e || 0);
  const exp = inherited > now
    ? inherited                                   // hereda la caducidad del manifest
    : now + (Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_TTL_MS);

  const payload = { ...fields, e: exp };
  delete payload.exp;
  return seal(payload);
}

/** Devuelve los datos del token, o null si es inválido, fue manipulado o caducó. */
function verifyToken(token) {
  const payload = open(token);
  if (!payload || typeof payload !== 'object') return null;
  if (!payload.u) return null;
  if (!payload.e || payload.e < Date.now()) return null;
  return payload;
}

/** Ruta relativa del reproductor para un conjunto de campos. */
function playbackPath(fields, opts = {}) {
  return '/p/' + issueToken(fields, opts);
}

/** Identificador de sesión de reproducción (para métricas/limitadores). */
function newSessionId() {
  return crypto.randomBytes(9).toString('base64url');
}

/** IP del cliente según el proxy del hosting. */
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.headers['x-real-ip'] || req.ip || '';
}

/** Hosts extra permitidos como origen del reproductor (coma separada). */
function extraEmbedHosts() {
  return String(process.env.PROXY_ALLOWED_EMBED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * ¿La petición viene de un reproductor legítimo?
 * Se apoya en Referer y Sec-Fetch-Site: el navegador los pone él mismo, así
 * que un enlace copiado a otra web (o abierto en Discord/WhatsApp) no pasa.
 */
function requestOriginAllowed(req) {
  const refererHost = hostFrom(req.get('referer'));
  const selfHost = String(req.get('host') || '').split(':')[0].toLowerCase();
  const allowed = allowedHosts().concat(extraEmbedHosts());

  const fromSite = !!refererHost && (hostAllowed(refererHost, allowed) || refererHost === selfHost);
  const fetchSite = String(req.get('sec-fetch-site') || '').toLowerCase();

  // Un sitio de terceros incrustando el reproductor: bloqueado.
  if (fetchSite === 'cross-site' && !fromSite) return false;

  // Referer de un dominio ajeno: bloqueado.
  if (refererHost && !fromSite) return false;

  // Sin Referer (privacidad del navegador o petición del propio host): se deja
  // pasar, porque el token ya es opaco, caduca y va firmado.
  return true;
}

/** ¿El token puede usarse desde esta petición? */
function tokenAllowedForRequest(req, payload) {
  if (!requestOriginAllowed(req)) return false;

  // Binding opcional a IP (desactivado por defecto: las IPs móviles cambian
  // a mitad de película y romperían la reproducción).
  if (payload.ip && clientIp(req) && payload.ip !== clientIp(req)) return false;

  return true;
}

module.exports = {
  issueToken,
  verifyToken,
  playbackPath,
  newSessionId,
  clientIp,
  tokenAllowedForRequest,
  DEFAULT_TTL_MS,
};
