/**
 * ============================================================
 *  controllers/proxyController.js
 *  Sirve el contenido del video evitando CORS.
 *  Optimizado para Filemoon (Persistencia de tokens de sesión).
 * ============================================================
 */

'use strict';

const axios               = require('axios');
const http                = require('http');
const https               = require('https');
const zlib                = require('zlib');
const { getMediaHeaders, getBrowserHeaders } = require('../utils/browserHeaders');
const { playbackPath, verifyToken, tokenAllowedForRequest } = require('../utils/playbackToken');

// CONFIGURACIÓN DE AHORRO DE BANDA
// Si es 'false', los segmentos (.ts) se cargarán directo del CDN original.
// Esto ahorra el 95% del ancho de banda del servidor.
const PROXY_SEGMENTS = process.env.PROXY_SEGMENTS === 'true'; 
const IS_PROD = process.env.NODE_ENV === 'production';

// Lista de dominios que permiten carga directa (CORS abierto sin IP-binding)
// NOTA: Si un dominio bloquea por CORS en el navegador, NO debe estar aquí.
const DIRECT_DOMAINS = [
    // NOTA: VOE (*.cloudwindow-route.com) fue RETIRADO de esta lista (16/09/2026):
    // el CDN ya no envía Access-Control-Allow-Origin desde el navegador y los
    // tokens quedan ligados a la IP del servidor (403/CORS en directo). El
    // tráfico VOE DEBE pasar por el proxy (hot-swap incluido).
    // Filemoon/Byse CDN RETIRADOS (30/12/2026): r66nv9ed.com, owphbf24.com,
    // rrfzaqyu.com, w9tqjf3p.com, stonebridgecdn.com, edt3qntp.com y
    // edge.vjvfkrvw.com firman cada segmento con tokens que rotan por
    // extracción/POP; algunos nodos responden 404 sin ACAO y el HLS nativo de
    // móvil se cuelga. Deben pasar SIEMPRE por el proxy (con hot-swap).
    // VidHide MIRRORS: cuando el m3u8 usa /stream/ del mirror, los segmentos
    // los sirve el mismo mirror con CORS abierto (no el CDN acek/dramiyos)
    'morencius.com', 'minochinos.com', 'callistanise.com', 'vsharea.com', 'vidhidepro.com', 'vidhide.com',
    // StreamWish hls4 (/stream/) aloja los segmentos reales (.image) en tiktokcdn.com con ACAO: *
    'tiktokcdn.com',
    // Otros CDNs sin restricciones conocidas
    'doodstream.com', 'dood.re',
    'googleusercontent.com', 'cloudfront.net',
];

// Agentes con Keep-Alive para rendimiento
const httpAgent  = new http.Agent({ keepAlive: true, maxSockets: 50 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

const AD_BLOCKLIST = [
    'doubleclick.net', 'adnxs.com', 'advertising.com',
    'quantserve.com', 'scorecardresearch.com', 'clisky.xyz', 'trbt.it',
    'tiktokcdn.com/ad-site'
];

// ── MEJORA 2: Cache en memoria para M3U8 maestros ────────────
// TTL de 8 segundos: el suficiente para absorber picos de usuarios,
// sin servir listas tan viejas que tengan segmentos expirados.
const m3u8Cache = new Map();
const M3U8_CACHE_TTL = 8_000; // 8 segundos

function getCached(key) {
    const entry = m3u8Cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > M3U8_CACHE_TTL) {
        m3u8Cache.delete(key);
        return null;
    }
    return entry.body;
}

function setCache(key, body) {
    // Limitar el tamaño del caché para no agotar la RAM de Vercel
    if (m3u8Cache.size > 100) {
        const firstKey = m3u8Cache.keys().next().value;
        m3u8Cache.delete(firstKey);
    }
    m3u8Cache.set(key, { body, ts: Date.now() });
}

// Caché efímera para manifests master crudos ya descargados durante la extracción
// (ej. probe de StreamWish), evitando re-descargarlo ~900ms después al pedir el /p/.
const rawMasterCache = new Map();
const RAW_MASTER_TTL = 15_000;

function setRawMasterCache(url, body) {
    if (!url || !body || !body.includes('#EXTM3U')) return;
    if (rawMasterCache.size > 50) {
        rawMasterCache.delete(rawMasterCache.keys().next().value);
    }
    rawMasterCache.set(url, { body, ts: Date.now() });
}

function getRawMasterCache(url) {
    const entry = rawMasterCache.get(url);
    if (!entry) return null;
    if (Date.now() - entry.ts > RAW_MASTER_TTL) {
        rawMasterCache.delete(url);
        return null;
    }
    return entry.body;
}

/**
 * Resuelve URLs relativas conservando los Query Params de la base.
 * CRÍTICO para Filemoon y similares donde los segmentos dependen del token de la playlist.
 */
function resolveUrl(target, base) {
  if (target.startsWith('http')) return target;
  
  const baseUrl = new URL(base);
  let resolved;

  if (target.startsWith('//')) {
    resolved = new URL(`${baseUrl.protocol}${target}`);
  } else if (target.startsWith('/')) {
    resolved = new URL(`${baseUrl.origin}${target}`);
  } else {
    const dirPath = baseUrl.pathname.substring(0, baseUrl.pathname.lastIndexOf('/') + 1);
    resolved = new URL(`${baseUrl.origin}${dirPath}${target}`);
  }

  // SI LA BASE TIENE PARÁMETROS (?, t=, s=, e=) Y EL TARGET NO, SE LOS PASAMOS
  if (baseUrl.search) {
    const baseParams   = baseUrl.searchParams;
    const targetParams = resolved.searchParams;
    
    // Parámetros críticos de StreamWish/Filemoon
    ['t', 's', 'e', 'token'].forEach(p => {
      if (baseParams.has(p) && !targetParams.has(p)) {
        targetParams.set(p, baseParams.get(p));
      }
    });
  }

  return resolved.toString();
}

// Mapa de aliases de CDN de StreamWish:
// cloudatacdn.com es el mismo backend que cdn-centaurus.com pero bloquea
// IPs de servidor cuando se llama directamente. Se normaliza al alias que
// sí responde (cdn-centaurus.com), manteniendo el mismo subdominio/nodo.
function normalizeStreamwishCdn(url) {
  return url.replace(
    /^(https?:\/\/[a-z0-9]+)\.cloudatacdn\.com\b/i,
    '$1.cdn-centaurus.com'
  );
}

function rewriteM3u8(content, originalUrl, ctx) {
  const referer  = ctx.referer  || '';
  const cookie   = ctx.cookie   || '';
  const embedUrl = ctx.embedUrl || '';

  // Campos que viajan en cada token hijo. `e` hereda la caducidad del manifest,
  // así los segmentos mueren junto con el enlace del que salieron.
  const inherited = {
    r: referer,
    c: cookie,
    b: embedUrl,
    p: ctx.provider || '',
    s: ctx.sid || '',
    e: ctx.exp || 0,
    ...(ctx.xvsPlayback ? { x: ctx.xvsPlayback } : {}),
  };
  // Memo: una playlist repite la misma URL en varias líneas; se firma una vez.
  const memo = new Map();
  const linkTo = (abs, extra) => {
    const key = abs + (extra && extra.f ? '|f' : '');
    const hit = memo.get(key);
    if (hit) return hit;
    const path = playbackPath({ ...inherited, u: abs, ...(extra || {}) });
    memo.set(key, path);
    return path;
  };

  // 1. Líneas de segmentos
  let rewritten = content.replace(
    /^(?!#)(.+)$/gm,
    (line) => {
      line = line.trim();
      if (!line) return line;
      let abs = resolveUrl(line, originalUrl);
      // Normalizar cloudatacdn.com → cdn-centaurus.com (mismo nodo, alias que responde)
      abs = normalizeStreamwishCdn(abs);
      
      // Bloqueo de anuncios
      const isAd = AD_BLOCKLIST.some(domain => abs.includes(domain));
      if (isAd) return abs; 

      // LÓGICA DE AHORRO: ¿Debemos saltarnos el proxy para este segmento?
      const isSegment = abs.includes('.ts') || abs.includes('.m4s') || abs.includes('.mp4') || abs.includes('/seg-') || abs.includes('.woff2') || abs.includes('.image');
      const canBeDirect = DIRECT_DOMAINS.some(d => abs.includes(d));

      if (isSegment && !PROXY_SEGMENTS && canBeDirect) {
          // Devolvemos la URL directa. Ahorramos 100% de banda en este fragmento.
          return abs;
      }
      
      return linkTo(abs);
    }
  );

  // 2. Atributos URI (Audio, I-Frame, Map init fMP4, Key AES)
  // IMPORTANTE: #EXT-X-MAP (init.mp4) y #EXT-X-KEY son archivos BINARIOS,
  // nunca playlists; si se les pasa { f: 1 } (forceM3u8), el proxy los
  // rechaza por no contener #EXTM3U y devuelve 0 bytes.
  rewritten = rewritten.replace(
    /^(#[^\r\n]*?)URI=["']([^"']+)["']/gm,
    (match, prefix, captured) => {
      let abs = resolveUrl(captured, originalUrl);
      abs = normalizeStreamwishCdn(abs);
      const isBinaryUri = /^#EXT-X-(?:MAP|KEY)\b/i.test(prefix);
      const path = isBinaryUri ? linkTo(abs) : linkTo(abs, { f: 1 });
      return `${prefix}URI="${path}"`;
    }
  );

  // 3. Arreglo para "Nivel 0" (VOE / Filemoon)
  // Aseguramos que la línea tenga RESOLUTION y NAME válidos.
  // Algunos servidores envían RESOLUTION=0x0 que confunde al reproductor.
  rewritten = rewritten.replace(
    /#EXT-X-STREAM-INF:([^\r\n]+)/g,
    (match, attributes) => {
      let newAttributes = attributes;

      let res  = '1280x720';
      let name = '"720p"';
      const resMatch = attributes.match(/RESOLUTION=(\d+)x(\d+)/i);
      if (resMatch) {
        const height = parseInt(resMatch[2]);
        res = `${resMatch[1]}x${resMatch[2]}`;
        if      (height >= 2160) name = '"4K"';
        else if (height >= 1080) name = '"1080p"';
        else if (height >= 720)  name = '"720p"';
        else if (height >= 480)  name = '"480p"';
        else if (height >= 360)  name = '"360p"';
        else                     name = `"${height}p"`;
      } else {
        if      (attributes.includes('1080p') || attributes.includes('1920x1080')) { res = '1920x1080'; name = '"1080p"'; }
        else if (attributes.includes('480p')  || attributes.includes('854x480'))   { res = '854x480';   name = '"480p"'; }
        else if (attributes.includes('360p')  || attributes.includes('640x360'))   { res = '640x360';   name = '"360p"'; }
        else if (attributes.includes('4K')    || attributes.includes('2160p'))     { res = '3840x2160'; name = '"4K"'; }
      }

      newAttributes = newAttributes.replace(/,?RESOLUTION=[^\s,]+/gi, '');
      newAttributes = newAttributes.replace(/,?NAME=[^\s,]+/gi, '');
      newAttributes += `,RESOLUTION=${res},NAME=${name}`;

      return `#EXT-X-STREAM-INF:${newAttributes}`;
    }
  );

  return rewritten;
}

// ── MEJORA 5: Fetch con reintento ────────────────────────────
async function fetchUpstream(url, headers, timeout, req, retries = 1, retryDelayMs = 0) {
    const controller = new AbortController();

    if (req) {
        req.on('close', () => {
            controller.abort();
        });
    }

    const config = {
        headers,
        responseType: 'stream',
        httpAgent,
        httpsAgent,
        maxRedirects: 10,
        timeout,
        signal: controller.signal,
        validateStatus: (status) => status < 400 || status === 403,
    };

    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await axios.get(url, config);
        } catch (err) {
            if (axios.isCancel(err)) throw err;
            lastErr = err;
            if (attempt < retries) {
                if (!IS_PROD) console.log(`[Proxy] ⚠️ Reintentando (${attempt + 1}/${retries}): ${url.substring(0, 60)}...`);
                // Los espejos /stream/ de StreamWish caen respuestas en ráfagas:
                // un breve lapso entre reintentos ayuda a esquivar el throttling.
                if (retryDelayMs > 0) await new Promise(r => setTimeout(r, retryDelayMs));
            }
        }
    }
    throw lastErr;
}

// ── HOT-SWAP DE VIDHIDE (403 en acek-cdn.com) ───────────────
// acek-cdn.com liga sus tokens a la IP del servidor en la extracción.
// Cuando el token caduca o el nodo rota, da 403. Re-extraemos el embed
// original en fresco (forzando página fresca para evitar caché) y trasplantamos
// los nuevos tokens al segmento/manifest.
async function vidhideHotSwap(vhEmbedUrl, curUrl, curReferer, req, timeout) {
  const vhService = require('../services/vidhide');
  // Forzar extracción fresca para saltarse la caché que contiene la URL/token que falló
  const vhResult = await vhService.extract(vhEmbedUrl, true);
  if (!vhResult || !vhResult.videoUrl) throw new Error('VidHide re-extracción sin videoUrl');

  console.log(`[Proxy] ✅ VidHide hot-swap exitoso. Nueva URL CDN obtenida.`);

  const newMaster = new URL(vhResult.videoUrl);
  // Para segmentos: trasplantar host+tokens nuevos al segmento viejo (mismo path)
  // Para manifests: usar la nueva URL completa del master
  let newUrl = vhResult.videoUrl;
  try {
    if (!curUrl.includes('.m3u8')) {
      const oldSeg = new URL(curUrl);
      oldSeg.host   = newMaster.host;
      oldSeg.search = newMaster.search;
      newUrl = oldSeg.toString();
    }
  } catch {}

  const newReferer = vhResult.referer || curReferer;
  let newOrigin = '';
  try { newOrigin = new URL(newUrl).origin; } catch {}
  const newHeaders = getMediaHeaders(newReferer, newOrigin);

  const upstream = await fetchUpstream(newUrl, newHeaders, timeout, req, 2, 1000);
  return { upstream, decodedUrl: newUrl, decodedReferer: newReferer };
}

// ── HOT-SWAP DE VIDARA (token ligado a IP en el CDN) ───────────────
// El master de Vidara incluye la IP del servidor que llamó a /api/stream.
// Si el proxy (Vercel) rota de IP o el token caduca, el CDN responde 403.
// Re-extraemos y buscamos el mismo segmento en la lista fresca.
async function fetchPlaylistText(url, referer, timeout) {
  const res = await axios.get(url, {
    headers: getMediaHeaders(referer, ''),
    timeout,
    validateStatus: () => true,
    maxRedirects: 5,
    responseType: 'text',
    httpsAgent,
    httpAgent,
  });
  return { status: res.status, body: typeof res.data === 'string' ? res.data : String(res.data || '') };
}

async function findFreshVidaraSegment(masterUrl, oldSegUrl, referer, timeout) {
  let oldBase = '';
  try { oldBase = new URL(oldSegUrl).pathname.split('/').pop(); } catch {}
  if (!oldBase) return '';
  const first = await fetchPlaylistText(masterUrl, referer, timeout);
  if (!first.body.includes('#EXTM3U')) return '';
  let playlistUrl = masterUrl;
  let body = first.body;
  if (body.includes('#EXT-X-STREAM-INF')) {
    const lines = body.split(/\r?\n/);
    const idx = lines.findIndex((l) => l.trim().startsWith('#EXT-X-STREAM-INF'));
    if (idx < 0) return '';
    const variant = lines.slice(idx + 1).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (!variant) return '';
    playlistUrl = resolveUrl(variant, masterUrl);
    const second = await fetchPlaylistText(playlistUrl, referer, timeout);
    if (!second.body.includes('#EXTM3U')) return '';
    body = second.body;
  }
  for (const line of body.split(/\r?\n/).map((l) => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    try {
      const abs = resolveUrl(line, playlistUrl);
      if (new URL(abs).pathname.split('/').pop() === oldBase) return abs;
    } catch {}
  }
  return '';
}

// ── HOT-SWAP DE FILEMOON / BYSE (403/404 en edge.*) ────────────
// Cada extracción firma master/variante/segmentos con tokens nuevos que
// rotan por extracción y por POP. Si un nodo responde 404/403 (sin ACAO),
// re-extraemos el embed y buscamos el MISMO archivo (seg-N-v1-a1.ts,
// index-v1-a1.m3u8...) en la playlist fresca.
function listVariantUrls(body, baseUrl) {
  const lines = String(body || '').split(/\r?\n/).map(l => l.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const next = lines.slice(i + 1).find(l => l && !l.startsWith('#'));
    if (!next) continue;
    try {
      const abs = resolveUrl(next, baseUrl);
      if (!out.includes(abs)) out.push(abs);
    } catch {}
  }
  return out;
}

function firstVariantUrl(body, baseUrl) {
  return listVariantUrls(body, baseUrl)[0] || '';
}

function findPlaylistLineByBasename(body, baseUrl, basename) {
  if (!basename) return '';
  for (const line of String(body || '').split(/\r?\n/).map(l => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    try {
      const abs = resolveUrl(line, baseUrl);
      if (new URL(abs).pathname.split('/').pop() === basename) return abs;
    } catch {}
  }
  return '';
}

async function readFreshPlaylist(url, referer, timeout) {
  try {
    const r = await fetchPlaylistText(url, referer, timeout);
    return (r.status >= 200 && r.status < 300 && r.body.includes('#EXTM3U')) ? r.body : '';
  } catch {
    return '';
  }
}

async function resolveFreshFilemoonUrl(freshMasterUrl, oldUrl, referer, timeout) {
  const old = new URL(oldUrl);
  const oldBase = old.pathname.split('/').pop() || '';
  // Master pedido: usamos la URL fresca tal cual.
  if (/^master\.m3u8$/i.test(oldBase)) return freshMasterUrl;

  const masterBody = await readFreshPlaylist(freshMasterUrl, referer, timeout);
  if (!masterBody) throw new Error('Filemoon master fresco ilegible');

  // Playlist de variante (index-v1-a1.m3u8 / iframes-v1-a1.m3u8)
  if (/\.m3u8$/i.test(old.pathname)) {
    return findPlaylistLineByBasename(masterBody, freshMasterUrl, oldBase)
        || firstVariantUrl(masterBody, freshMasterUrl)
        || freshMasterUrl;
  }

  // Segmento: master -> variantes -> segmento con el mismo nombre.
  // Algunos videos tienen varias calidades (index-v1-a1, index-v2-a1...); no
  // sabemos de cuál salió el segmento, así que probamos todas las variantes.
  const variants = listVariantUrls(masterBody, freshMasterUrl);
  for (const variantUrl of variants.slice(0, 8)) {
    const variantBody = await readFreshPlaylist(variantUrl, referer, timeout);
    if (!variantBody) continue;
    const found = findPlaylistLineByBasename(variantBody, variantUrl, oldBase);
    if (found) return found;
  }
  if (!variants.length) throw new Error('Filemoon sin variante en master fresco');

  // Fallback: mismo path que el segmento viejo, con host y tokens frescos.
  try {
    const nm = new URL(freshMasterUrl);
    const transplanted = new URL(oldUrl);
    transplanted.protocol = nm.protocol;
    transplanted.host = nm.host;
    transplanted.search = nm.search;
    return transplanted.toString();
  } catch {
    return '';
  }
}

async function filemoonHotSwap(fmEmbedUrl, curUrl, curReferer, req, timeout) {
  const fmService = require('../services/filemoon');
  const fmResult = await fmService.extract(fmEmbedUrl);
  if (!fmResult || !fmResult.videoUrl) throw new Error('Filemoon re-extracción sin videoUrl');

  const freshReferer = fmResult.referer || curReferer || '';
  const newUrl = await resolveFreshFilemoonUrl(fmResult.videoUrl, curUrl, freshReferer, timeout);
  if (!newUrl) throw new Error('No se pudo mapear la URL fresca de Filemoon');

  let newOrigin = '';
  try { newOrigin = new URL(newUrl).origin; } catch {}
  const newHeaders = getMediaHeaders(freshReferer, newOrigin);
  if (req.headers.range) newHeaders['Range'] = req.headers.range;

  console.log(`[Proxy] 🔄 Filemoon hot-swap (${/\.m3u8(\?|$)/i.test(newUrl) ? 'manifest' : 'segmento'}).`);
  const upstream = await fetchUpstream(newUrl, newHeaders, timeout, req, 2, 500);
  return { upstream, decodedUrl: newUrl, decodedReferer: freshReferer };
}

async function vidaraHotSwap(vEmbedUrl, curUrl, curReferer, req, timeout) {
  const vdService = require('../services/vidara');
  const result = await vdService.extract(vEmbedUrl, true);
  if (!result || !result.videoUrl) throw new Error('Vidara re-extracción sin videoUrl');

  const freshReferer = result.referer || curReferer || 'https://vidara.to/';
  const isManifest = /\.m3u8(\?|$)/i.test(curUrl);
  let newUrl = result.videoUrl;
  if (!isManifest) {
    const found = await findFreshVidaraSegment(result.videoUrl, curUrl, freshReferer, timeout).catch(() => '');
    if (found) {
      newUrl = found;
    } else {
      try {
        const oldSeg = new URL(curUrl);
        const newMaster = new URL(result.videoUrl);
        oldSeg.host = newMaster.host;
        oldSeg.search = newMaster.search;
        newUrl = oldSeg.toString();
      } catch {}
    }
  }

  let newOrigin = '';
  try { newOrigin = new URL(newUrl).origin; } catch {}
  const newHeaders = getMediaHeaders(freshReferer, newOrigin);
  const upstream = await fetchUpstream(newUrl, newHeaders, timeout, req, 1, 400);
  console.log(`[Proxy] ✅ Vidara hot-swap exitoso (${isManifest ? 'manifest' : 'segmento'}).`);
  return { upstream, decodedUrl: newUrl, decodedReferer: freshReferer };
}

// Hot-Swap de StreamWish: re-extrae el embed (FORZANDO página fresca para
// saltarse la caché) y devuelve un fetch nuevo con la URL/cookie/referer nuevos.
// Se usa cuando un manifest cae (ECONNABORTED/404) o cuando llega un playlist
// "solo-anuncios" (castigo anti-bot del espejo /stream/).
async function streamwishHotSwap(swEmbedUrl, curUrl, curCookie, curReferer, effReferer, req, timeout) {
  const swService = require('../services/streamwish');
  const swResult = await swService.extract(swEmbedUrl, true);
  if (!swResult || !swResult.videoUrl) throw new Error('re-extracción sin videoUrl');

  const wasSame = swResult.videoUrl === curUrl;
  console.log(`[Proxy] ✅ ${wasSame ? 'Re-extracción dio la misma URL' : 'Re-extracción fresca obtenida'}. Reintentando manifest...`);

  curUrl = swResult.videoUrl;
  if (swResult.cookie)   curCookie = swResult.cookie;
  if (swResult.referer)  { curReferer = swResult.referer; effReferer = swResult.referer; }

  let newOrigin = '';
  try { newOrigin = new URL(curUrl).origin; } catch {}
  if (/premilkyway/i.test(curUrl)) newOrigin = '';
  const newHeaders = getMediaHeaders(effReferer, newOrigin);
  if (curCookie) newHeaders['Cookie'] = curCookie;
  if (req.headers['x-forwarded-for']) newHeaders['X-Forwarded-For'] = req.headers['x-forwarded-for'];
  if (req.headers['x-real-ip'])       newHeaders['X-Real-IP']       = req.headers['x-real-ip'];

  // Si el espejo es el mismo y sigue throttled, dar 2.5s de respiro
  if (wasSame) await new Promise(r => setTimeout(r, 2500));

  const upstream = await fetchUpstream(curUrl, newHeaders, timeout, req, 2, 1200);
  // Último intento: si premilkyway aún responde 403/error, repetir con headers
  // de navegador en modo documento (sin Origin), como el probe base.
  // Nota: upstream.data es un stream, así que solo inspeccionamos upstream.status.
  if (upstream.status === 403 || upstream.status >= 400) {
    console.log(`[Proxy] 🔁 Hot-Swap: reintento con headers de navegador (documento) tras ${upstream.status}`);
    const docHeaders = getBrowserHeaders(effReferer, '');
    if (curCookie) docHeaders['Cookie'] = curCookie;
    const u2 = await fetchUpstream(curUrl, docHeaders, timeout, req, 1, 0)
      .catch(err => ({ status: 0, data: null, statusText: err.message }));
    if (u2.status >= 200 && u2.status < 300 && u2.data) {
      if (upstream.data && typeof upstream.data.destroy === 'function') upstream.data.destroy();
      return { upstream: u2, decodedUrl: curUrl, decodedCookie: curCookie, decodedReferer: curReferer, effectiveReferer: effReferer };
    }
    if (u2.data && typeof u2.data.destroy === 'function') u2.data.destroy();
    return { upstream, decodedUrl: curUrl, decodedCookie: curCookie, decodedReferer: curReferer, effectiveReferer: effReferer };
  }
  return { upstream, decodedUrl: curUrl, decodedCookie: curCookie, decodedReferer: curReferer, effectiveReferer: effReferer };
}

// ── HOT-SWAP DE SEGMENTOS (TS) PARA STREAMWISH ──
// premilkyway estrangula la IP del servidor progresivamente: los primeros
// segmentos pasan y luego empiezan los 403/timeouts (~2 min de video).
// Re-extraemos el embed en fresco y trasplantamos host+tokens nuevos al
// segmento viejo (el nombre de archivo seg-N es estable entre tokens),
// igual que el hot-swap de TS de VOE. Así el reproductor se recupera solo.
async function streamwishSegmentSwap(swEmbedUrl, curSegUrl, curCookie, effReferer, req, timeout) {
  const swService = require('../services/streamwish');
  const swResult = await swService.extract(swEmbedUrl, true);
  if (!swResult || !swResult.videoUrl) throw new Error('re-extracción sin videoUrl');

  const oldSeg = new URL(normalizeStreamwishCdn(curSegUrl));
  const newMaster = new URL(swResult.videoUrl);
  // El host y los tokens rotan por extracción: trasplantar ambos al segmento
  oldSeg.host = newMaster.host;
  oldSeg.search = newMaster.search;
  const newSegUrl = oldSeg.toString();

  console.log(`[Proxy] ✅ Hot-Swap TS StreamWish. Reintentando fragmento con token/nodo frescos...`);
  let newOrigin = '';
  if (!/premilkyway/i.test(newSegUrl)) { try { newOrigin = new URL(newSegUrl).origin; } catch {} }
  const newHeaders = getMediaHeaders(swResult.referer || effReferer, newOrigin);
  if (swResult.cookie) newHeaders['Cookie'] = swResult.cookie;
  else if (curCookie)  newHeaders['Cookie'] = curCookie;
  if (req.headers['x-forwarded-for']) newHeaders['X-Forwarded-For'] = req.headers['x-forwarded-for'];
  if (req.headers['x-real-ip'])       newHeaders['X-Real-IP']       = req.headers['x-real-ip'];

  const upstream = await fetchUpstream(newSegUrl, newHeaders, timeout, req, 2, 1200);
  return { upstream, decodedUrl: newSegUrl };
}

// ── HOT-SWAP DE VIMEUS (403 en s*.vimeos.net) ────────────────
// XVSPlaybackGuard firma tokens con credential X-XVS-Playback y scope ps.
// Si caduca o da 403, re-extraemos el embed en fresco y trasplantamos query + host + credential.
async function vimeusHotSwap(vmEmbedUrl, curUrl, curReferer, req, timeout) {
  const vmService = require('../services/vimeus');
  const vmResult = await vmService.extract(vmEmbedUrl, true);
  if (!vmResult || !vmResult.videoUrl) throw new Error('Vimeus re-extracción sin videoUrl');

  const newMaster = new URL(vmResult.videoUrl);
  let newUrl = vmResult.videoUrl;
  try {
    if (!curUrl.includes('master.m3u8')) {
      const oldTarget = new URL(curUrl);
      oldTarget.host   = newMaster.host;
      oldTarget.search = newMaster.search;
      newUrl = oldTarget.toString();
    }
  } catch {}

  const newReferer = vmResult.referer || curReferer || 'https://vimeos.net/';
  let newOrigin = '';
  try { newOrigin = new URL(newReferer).origin; } catch {}
  const newHeaders = getMediaHeaders(newReferer, newOrigin);
  if (vmResult.xvsPlayback) newHeaders['X-XVS-Playback'] = vmResult.xvsPlayback;

  const upstream = await fetchUpstream(newUrl, newHeaders, timeout, req, 1, 500);
  return {
    upstream,
    decodedUrl: newUrl,
    decodedReferer: newReferer,
    xvsPlayback: vmResult.xvsPlayback || '',
  };
}

async function handleProxy(req, res, params) {
  try {
    const { url, referer = '', cookie = '', forceM3u8 = '0', wrapM3u8 = '', provider = '', embed_url = '', sid = '', exp = 0, xvsPlayback = '' } = params;

    if (!url) return res.status(400).end();

    let decodedUrl       = decodeURIComponent(url);
    let decodedReferer   = referer ? decodeURIComponent(referer) : '';
    let decodedCookie    = cookie ? decodeURIComponent(cookie) : '';
    let activeXvs        = xvsPlayback || '';
    
    // Normalizar alias de CDN de StreamWish que bloquean IPs de servidor
    decodedUrl = normalizeStreamwishCdn(decodedUrl);
    
    let origin = '';
    try { origin = new URL(decodedUrl).origin; } catch {}

    const isAd = AD_BLOCKLIST.some(domain => decodedUrl.includes(domain));
    if (isAd) return res.status(404).end();

    const isM3u8Request = decodedUrl.includes('.m3u') ||
                          forceM3u8 === '1';

    // ── MEJORA 4: Log solo en desarrollo ─────────────────────
    if (!IS_PROD && isM3u8Request) {
       console.log(`[Proxy] 📄 Manifest: ${decodedUrl.substring(0, 70)}...`);
    }

    // ── MEJORA 2: Servir desde caché si existe ────────────────
    if (isM3u8Request) {
        const cached = getCached(decodedUrl + '|' + sid);
        if (cached) {
            res.status(200);
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('X-Cache', 'HIT');
            return sendCompressed(req, res, cached);
        }

        // Si el extractor acaba de validar el master (ej. StreamWish probe), lo
        // reutilizamos directo sin repetir el round-trip HTTPS (~900ms ahorrados).
        const rawMaster = !wrapM3u8 ? getRawMasterCache(decodedUrl) : null;
        if (rawMaster) {
            const isSw = provider === 'streamwish' || /streamwish|hgcloud|premilkyway|cdn-centaurus|cloudatacdn|\.cyou\/hls/.test(decodedUrl);
            const processedRaw = rewriteM3u8(rawMaster, decodedUrl, {
              referer: decodedReferer,
              cookie: decodedCookie,
              embedUrl: embed_url ? decodeURIComponent(embed_url) : '',
              provider: provider || (isSw ? 'streamwish' : ''),
              sid,
              exp: Number(exp) || 0,
              xvsPlayback: activeXvs,
            });
            if (processedRaw.includes('#EXT-X-STREAM-INF') || processedRaw.includes('#EXT-X-MEDIA')) {
              setCache(decodedUrl + '|' + sid, processedRaw);
            }
            res.status(200);
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('X-Cache', 'PREFETCH');
            return sendCompressed(req, res, processedRaw);
        }
    }

    // LOGICA DE REFERER
let targetOrigin = '';
    try { targetOrigin = new URL(decodedUrl).origin; } catch {}
    let effectiveReferer = decodedReferer || targetOrigin;
    // premilkyway (CDN hls2/hls3): un navegador jamás enviaría Origin con su
    // propio dominio; IP de datacenter + Origin artificial dispara su WAF (403).
    // Solo el Referer https://streamwish.to es necesario.
    if (/premilkyway/i.test(decodedUrl)) targetOrigin = '';
    // Vimeus / Vimeos: XVSPlaybackGuard exige Origin = https://vimeos.net (el del embed)
    // además de la cabecera X-XVS-Playback.
    const isVimeus = provider === 'vimeus' || !!activeXvs || /vimeos\.net/i.test(decodedUrl);
    if (isVimeus && decodedReferer) {
      try { targetOrigin = new URL(decodedReferer).origin; } catch {}
    }
    const headers = getMediaHeaders(effectiveReferer, targetOrigin);
    if (activeXvs) {
      headers['X-XVS-Playback'] = activeXvs;
    }
    if (decodedCookie) {
      headers['Cookie'] = decodedCookie;
    }
    if (req.headers.range) {
      headers['Range'] = req.headers.range;
    }

    // StreamWish: los espejos /stream/ y los CDNs son sensibles a la IP real
    // del cliente (rate-limit de "IP dual"): reenviamos la IP desde Vercel.
    // En VOE estropea la comprobación de IP y causa 403, por eso solo aquí.
    // Incluye los dominios *.cyou (hls3 de StreamWish) además de premilkyway (hls2).
    const isStreamwish =
      provider === 'streamwish' ||
      /streamwish|hgcloud|premilkyway|auronamedicalgroup|digitalstorehouse|goldenfieldcreativeworks|cdn-centaurus|cloudatacdn|individualbranding\.cyou|\.cyou\/hls/.test(decodedUrl) ||
      /streamwish|hgcloud/.test(decodedReferer);
    if (isStreamwish) {
      if (req.headers['x-forwarded-for']) headers['X-Forwarded-For'] = req.headers['x-forwarded-for'];
      if (req.headers['x-real-ip'])       headers['X-Real-IP']       = req.headers['x-real-ip'];
    }

    // Filemoon/Byse: CDN edge.* (vjvfkrvw, w9tqjf3p, rrfzaqyu...) con tokens
    // rotatorios por POP. Si responde 403/404 o HTML de error, hot-swap.
    const isFilemoon =
      provider === 'filemoon' ||
      /filemoon|byse|r66nv9ed|owphbf24|rrfzaqyu|w9tqjf3p|vjvfkrvw|stonebridgecdn|edt3qntp/i.test(
        decodedUrl + '|' + decodedReferer + '|' + (embed_url || '')
      );

    // VidHide CDN: acek-cdn.com es el CDN real de VidHide/morencius/minochinos.
    // Los tokens de acek-cdn.com se generan con la IP del servidor de extracción.
    // Si la IP del proxy (Vercel) rota entre extracción y reproducción, el CDN
    // responde 403. El hot-swap re-extrae y trasplanta tokens frescos.
    const isVidhide =
      provider === 'vidhide' ||
      /acek-cdn\.com|dramiyos-cdn\.com|morencius\.com\/stream|minochinos\.com\/stream|callistanise\.com\/stream/.test(decodedUrl);

    // Vidara: el token HLS incluye la IP del servidor de extracción.
    const isVidara =
      provider === 'vidara' ||
      /vidara\.(to|cc)|vidaraa\./i.test(decodedReferer);

    // ── MEJORA 3: Timeout diferenciado ───────────────────────
    // M3U8/playlists son archivos pequeños → fallar rápido
    // Segmentos de video pueden ser pesados → más tiempo para conexiones lentas
    const isSegment = decodedUrl.includes('.ts') || 
                      decodedUrl.includes('.m4s') ||
                      decodedUrl.includes('.mp4');
    // StreamWish/VidHide/Filemoon: manifest 20s/12s, segmentos 30s (conexiones lentas y CDNs con throttling necesitan margen)
    const timeout = isM3u8Request ? ((isStreamwish || isFilemoon) ? 20_000 : 12_000) : ((isStreamwish || isVidhide || isFilemoon) ? 30_000 : 20_000);

    let upstream;
    try {
      // StreamWish: más reintentos y lapso para throttling. VidHide: 2 intentos con 400ms.
      const vhRetries = isVidhide ? 2 : 1;
      const swRetries = isStreamwish ? (isSegment ? 2 : 3) : vhRetries;
      upstream = await fetchUpstream(decodedUrl, headers, timeout, req, swRetries, isStreamwish ? 1200 : (isVidhide ? 400 : 0));
    } catch (upstreamErr) {
      // Si la conexión fue cancelada o el cliente ya se desconectó, no hacer hot-swap innecesario
      if (req.destroyed || req.closed || axios.isCancel(upstreamErr) || upstreamErr.code === 'ERR_CANCELED') {
        return;
      }
      // StreamWish: los espejos /stream/ (playnixes/hglamioz/medixiru) responden en
      // ráfagas agresivas (ECONNABORTED/404 ~50%). Si un manifest cae, re-extraemos
      // el embed original (FORZANDO página fresca para saltarnos la caché) y
      // reintentamos con una URL de stream nueva (Hot-Swap), igual que con VOE.
      const swEmbedUrl = embed_url ? decodeURIComponent(embed_url) : '';
      if (isStreamwish && isM3u8Request && swEmbedUrl) {
        console.log(`[Proxy] ⚠️ Fallo de StreamWish en manifest (${upstreamErr.code || upstreamErr.message}). Hot-Swap...`);
        try {
          const hs = await streamwishHotSwap(swEmbedUrl, decodedUrl, decodedCookie, decodedReferer, effectiveReferer, req, timeout);
          decodedUrl = hs.decodedUrl; decodedCookie = hs.decodedCookie;
          decodedReferer = hs.decodedReferer; effectiveReferer = hs.effectiveReferer;
          upstream = hs.upstream;
        } catch (retryErr) {
          console.error(`[Proxy] ❌ Falló el Hot-Swap de StreamWish:`, retryErr.message);
          throw retryErr;
        }
      } else if (isStreamwish && isSegment && swEmbedUrl) {
        // El CDN estrangula la IP a mitad del video (timeouts en TS): trasplantar
        // host+tokens frescos al segmento y reintentar.
        console.log(`[Proxy] ⚠️ Fallo de StreamWish en segmento (${upstreamErr.code || upstreamErr.message}). Hot-Swap TS...`);
        try {
          const ss = await streamwishSegmentSwap(swEmbedUrl, decodedUrl, decodedCookie, effectiveReferer, req, timeout);
          decodedUrl = ss.decodedUrl;
          upstream = ss.upstream;
        } catch (retryErr) {
          console.error(`[Proxy] ❌ Falló el Hot-Swap TS de StreamWish:`, retryErr.message);
          throw retryErr;
        }
      } else if (isVidhide && embed_url) {
        // VidHide: timeout/ECONNRESET en acek-cdn → re-extrae y trasplanta tokens
        const vhErr = upstreamErr.code || upstreamErr.message;
        const vhAction = isM3u8Request ? 'manifest' : 'segmento';
        console.log(`[Proxy] ⚠️ Fallo de VidHide en ${vhAction} (${vhErr}). Hot-Swap...`);
        try {
          const vhEmbedUrl = decodeURIComponent(embed_url);
          const hs = await vidhideHotSwap(vhEmbedUrl, decodedUrl, decodedReferer, req, timeout);
          decodedUrl      = hs.decodedUrl;
          decodedReferer  = hs.decodedReferer;
          effectiveReferer = hs.decodedReferer;
          upstream        = hs.upstream;
        } catch (retryErr) {
          console.error(`[Proxy] ❌ Falló el Hot-Swap de VidHide:`, retryErr.message);
          throw retryErr;
        }
      } else if (isVidara && embed_url) {
        const vdErr = upstreamErr.code || upstreamErr.message;
        console.log(`[Proxy] ⚠️ Fallo de Vidara (${vdErr}). Hot-Swap...`);
        try {
          const vdEmbedUrl = decodeURIComponent(embed_url);
          const hs = await vidaraHotSwap(vdEmbedUrl, decodedUrl, decodedReferer, req, timeout);
          decodedUrl       = hs.decodedUrl;
          decodedReferer   = hs.decodedReferer;
          effectiveReferer = hs.decodedReferer;
          upstream         = hs.upstream;
        } catch (retryErr) {
          console.error(`[Proxy] ❌ Falló el Hot-Swap de Vidara:`, retryErr.message);
          throw retryErr;
        }
      } else if (isFilemoon && embed_url) {
        const fmErr = (upstreamErr.response && upstreamErr.response.status) || upstreamErr.code || upstreamErr.message;
        console.log(`[Proxy] ⚠️ Fallo de Filemoon (${fmErr}). Hot-Swap...`);
        try {
          const fmEmbedUrl = decodeURIComponent(embed_url);
          const hs = await filemoonHotSwap(fmEmbedUrl, decodedUrl, decodedReferer, req, timeout);
          decodedUrl       = hs.decodedUrl;
          decodedReferer   = hs.decodedReferer;
          effectiveReferer = hs.decodedReferer;
          upstream         = hs.upstream;
        } catch (retryErr) {
          console.error(`[Proxy] ❌ Falló el Hot-Swap de Filemoon:`, retryErr.message);
          throw retryErr;
        }
      } else {
        throw upstreamErr;
      }
    }

    // ── RE-EXTRACCIÓN PARA VOE (ERROR 403 IP-BINDING M3U8 y TS) ──
    if (upstream.status === 403) {
        const { detectProvider } = require('../utils/urlDetector');
        // StreamWish/HGCloud: premilkyway *.hls2 responde 403 a veces (nodos que
        // rotan y rechazan IPs de datacenter). Hot-swap: força re-extracción
        // fresca (token/nodo nuevos) y reintenta el manifest antes de rendirse.
        if (isStreamwish && isM3u8Request && embed_url) {
            console.log(`[Proxy] ⚠️ Error 403 en manifest StreamWish. Hot-Swap...`);
            try {
                const hs = await streamwishHotSwap(decodeURIComponent(embed_url), decodedUrl, decodedCookie, decodedReferer, effectiveReferer, req, timeout);
                decodedUrl = hs.decodedUrl; decodedCookie = hs.decodedCookie;
                decodedReferer = hs.decodedReferer; effectiveReferer = hs.effectiveReferer;
                upstream = hs.upstream;
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap de StreamWish por 403:`, retryErr.message);
                throw retryErr;
            }
        } else if (isStreamwish && isSegment && embed_url) {
            // 403 en segmento a mitad del video (throttle del CDN): trasplantar
            // host+tokens frescos al segmento y reintentar.
            console.log(`[Proxy] ⚠️ Error 403 en segmento StreamWish. Hot-Swap TS...`);
            try {
                const ss = await streamwishSegmentSwap(decodeURIComponent(embed_url), decodedUrl, decodedCookie, effectiveReferer, req, timeout);
                decodedUrl = ss.decodedUrl;
                upstream = ss.upstream;
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap TS de StreamWish por 403:`, retryErr.message);
                throw retryErr;
            }
        } else if (isVidhide && embed_url) {
            // VidHide: acek-cdn.com responde 403 cuando el token caduca o la IP del
            // servidor rota. Re-extraemos el embed y trasplantamos los tokens nuevos.
            const vhAction = isM3u8Request ? 'manifest' : 'segmento';
            console.log(`[Proxy] ⚠️ Error 403 en ${vhAction} VidHide (acek-cdn). Hot-Swap...`);
            try {
                const vhEmbedUrl = decodeURIComponent(embed_url);
                const hs = await vidhideHotSwap(vhEmbedUrl, decodedUrl, decodedReferer, req, timeout);
                decodedUrl      = hs.decodedUrl;
                decodedReferer  = hs.decodedReferer;
                effectiveReferer = hs.decodedReferer;
                upstream        = hs.upstream;
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap de VidHide por 403:`, retryErr.message);
            }
        } else if (isVidara && embed_url) {
            console.log(`[Proxy] ⚠️ Error 403 en Vidara. Hot-Swap...`);
            try {
                const vdEmbedUrl = decodeURIComponent(embed_url);
                const hs = await vidaraHotSwap(vdEmbedUrl, decodedUrl, decodedReferer, req, timeout);
                decodedUrl       = hs.decodedUrl;
                decodedReferer   = hs.decodedReferer;
                effectiveReferer = hs.decodedReferer;
                upstream         = hs.upstream;
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap de Vidara por 403:`, retryErr.message);
            }
        } else if (isFilemoon && embed_url) {
            const fmAction = isM3u8Request ? 'manifest' : 'segmento';
            console.log(`[Proxy] ⚠️ Error 403 en ${fmAction} Filemoon. Hot-Swap...`);
            try {
                const hs = await filemoonHotSwap(decodeURIComponent(embed_url), decodedUrl, decodedReferer, req, timeout);
                decodedUrl       = hs.decodedUrl;
                decodedReferer   = hs.decodedReferer;
                effectiveReferer = hs.decodedReferer;
                upstream         = hs.upstream;
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap de Filemoon por 403:`, retryErr.message);
            }
        } else if (isVimeus && embed_url) {
            console.log(`[Proxy] ⚠️ Error 403 en Vimeus. Hot-Swap...`);
            try {
                const hs = await vimeusHotSwap(decodeURIComponent(embed_url), decodedUrl, decodedReferer, req, timeout);
                decodedUrl       = hs.decodedUrl;
                decodedReferer   = hs.decodedReferer;
                effectiveReferer = hs.decodedReferer;
                activeXvs        = hs.xvsPlayback || activeXvs;
                upstream         = hs.upstream;
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap de Vimeus por 403:`, retryErr.message);
            }
        } else if (detectProvider(effectiveReferer) === 'voe' || detectProvider(decodedUrl) === 'voe') {
            console.log(`[Proxy] ⚠️ Error 403 en VOE para ${isM3u8Request ? 'M3U8' : 'Fragmento TS'}. Iniciando re-extracción en caliente (Hot-Swap)...`);
            try {
                const voeService = require('../services/voe');
                
                // Extraer el ID real del video de la URL del CDN si es posible
                let extractTarget = effectiveReferer;
                const videoIdMatch = decodedUrl.match(/\/([a-zA-Z0-9]+)_[a-zA-Z0-9,]*\.urlset\//);
                if (videoIdMatch && videoIdMatch[1]) {
                    extractTarget = 'https://voe.sx/e/' + videoIdMatch[1];
                    console.log(`[Proxy] 🔍 ID de VOE detectado en la URL: ${videoIdMatch[1]}`);
                }

                const result = await voeService.extract(extractTarget);
                
                if (result && result.videoUrl) {
                    if (isM3u8Request) {
                        // Es un M3U8 maestro, usamos la nueva URL entera
                        if (result.videoUrl !== decodedUrl) {
                            console.log(`[Proxy] ✅ Re-extracción M3U8 exitosa. Reintentando...`);
                            decodedUrl = result.videoUrl;
                            let newOrigin = '';
                            try { newOrigin = new URL(decodedUrl).origin; } catch {}
                            const newHeaders = getMediaHeaders(effectiveReferer, newOrigin);
                            upstream = await fetchUpstream(decodedUrl, newHeaders, timeout, req);
                        }
                    } else if (isSegment) {
                        // Es un fragmento TS. Hacemos HOT-SWAPPING de los tokens del query string
                        const newMasterUrl = new URL(result.videoUrl);
                        const oldSegmentUrl = new URL(decodedUrl);
                        
                        // Mantenemos la ruta del segmento viejo pero le inyectamos los tokens criptográficos nuevos
                        oldSegmentUrl.search = newMasterUrl.search;
                        decodedUrl = oldSegmentUrl.toString();
                        
                        console.log(`[Proxy] ✅ Hot-Swap de TS exitoso. Reintentando fragmento con nueva IP local...`);
                        let newOrigin = '';
                        try { newOrigin = new URL(decodedUrl).origin; } catch {}
                        const newHeaders = getMediaHeaders(effectiveReferer, newOrigin);
                        upstream = await fetchUpstream(decodedUrl, newHeaders, timeout, req);
                    }
                }
            } catch (retryErr) {
                console.error(`[Proxy] ❌ Falló el Hot-Swap de VOE:`, retryErr.message);
            }
        }
    }

    const isM3u8 = isM3u8Request || 
                   (upstream.headers['content-type'] || '').includes('mpegurl') ||
                   forceM3u8 === '1';

    // Para VOE, si después del reintento sigue siendo 403 y enviando HTML, cortamos aquí
    if (upstream.status === 403 && isM3u8) {
        return res.status(403).end();
    }

    res.status(upstream.status);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range');

    if (!isM3u8) {
      const contentType = upstream.headers['content-type'] || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      const forwardHeaders = ['content-length','content-range','accept-ranges','last-modified','etag'];
      forwardHeaders.forEach(h => { if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]); });

      // Liberar el stream de axios si el cliente cierra la conexión antes de terminar
      req.on('close', () => {
        if (upstream.data && !upstream.data.destroyed) {
          upstream.data.destroy();
        }
      });
      upstream.data.on('error', () => {
        if (!res.headersSent) res.status(502).end();
      });

      upstream.data.pipe(res);
      return;
    }

    // Recopilar el cuerpo M3U8 y procesarlo (con lazo anti-anuncios de StreamWish)
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('X-Cache', 'MISS');
    const swEmbedUrl = embed_url ? decodeURIComponent(embed_url) : '';

    let processed = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = await readBody(upstream.data);

      // ── VALIDACIÓN ESTRICTA M3U8 (Evitar parsear HTML de error) ──
      if (!body.includes('#EXTM3U')) {
        console.error(`[Proxy] ❌ Contenido M3U8 Inválido (Posible 403 HTML oculto).`);
        if (isStreamwish && swEmbedUrl && attempt === 0) {
          console.log(`[Proxy] ⚠️ Manifest StreamWish inválido. Hot-Swap...`);
          try {
            const hs = await streamwishHotSwap(swEmbedUrl, decodedUrl, decodedCookie, decodedReferer, effectiveReferer, req, timeout);
            decodedUrl = hs.decodedUrl; decodedCookie = hs.decodedCookie;
            decodedReferer = hs.decodedReferer; effectiveReferer = hs.effectiveReferer;
            upstream = hs.upstream;
            continue;
          } catch (retryErr) {
            console.error(`[Proxy] ❌ Falló Hot-Swap por manifest inválido:`, retryErr.message);
          }
        } else if (isFilemoon && swEmbedUrl && attempt === 0) {
          console.log(`[Proxy] ⚠️ Manifest Filemoon inválido. Hot-Swap...`);
          try {
            const hs = await filemoonHotSwap(swEmbedUrl, decodedUrl, decodedReferer, req, timeout);
            decodedUrl = hs.decodedUrl; decodedReferer = hs.decodedReferer;
            effectiveReferer = hs.decodedReferer; upstream = hs.upstream;
            continue;
          } catch (retryErr) {
            console.error(`[Proxy] ❌ Falló Hot-Swap de Filemoon por manifest inválido:`, retryErr.message);
          }
        }
        return res.end(); // Retorna vacío en lugar de enviar basura
      }

      // StreamWish anti-bot: puede responder un playlist válido pero de SOLO
      // anuncios (tiktokcdn) cuando castiga la IP. Lo detectamos y hot-swaperamos.
      if (body.includes('#EXTINF') && isStreamwish && swEmbedUrl && attempt === 0) {
        const mediaLines = body.split('\n').filter(l => l && !l.startsWith('#'));
        const realLines  = mediaLines.filter(l => !AD_BLOCKLIST.some(d => l.includes(d)));
        if (mediaLines.length > 0 && realLines.length === 0) {
          console.log(`[Proxy] ⚠️ Manifest StreamWish solo-anuncios (${mediaLines.length} líneas). Hot-Swap...`);
          try {
            const hs = await streamwishHotSwap(swEmbedUrl, decodedUrl, decodedCookie, decodedReferer, effectiveReferer, req, timeout);
            decodedUrl = hs.decodedUrl; decodedCookie = hs.decodedCookie;
            decodedReferer = hs.decodedReferer; effectiveReferer = hs.effectiveReferer;
            upstream = hs.upstream;
            continue;
          } catch (retryErr) {
            console.error(`[Proxy] ❌ Falló Hot-Swap por playlist de anuncios:`, retryErr.message);
          }
        }
      }

      processed = rewriteM3u8(body, decodedUrl, {
        referer: decodedReferer,
        cookie: decodedCookie,
        embedUrl: swEmbedUrl,
        provider: provider || (isStreamwish ? 'streamwish' : ''),
        sid,
        exp: Number(exp) || 0,
        xvsPlayback: activeXvs,
      });
      break;
    }

    if (processed === null) return res.end();
    // wrapM3u8: Si el m3u8 es una playlist de un solo nivel (sin #EXT-X-STREAM-INF),
    // lo envolvemos en un master sintético para que el reproductor muestre la calidad correcta.
    {
      if (wrapM3u8 && processed.includes('#EXTINF') && !processed.includes('#EXT-X-STREAM-INF')) {
        const levelName = decodeURIComponent(wrapM3u8);  // ej. "720p"
        const resMap    = { '1080p': '1920x1080', '720p': '1280x720', '480p': '854x480', '360p': '640x360' };
        const res2      = resMap[levelName] || '1280x720';
        const bwMap     = { '1080p': '4000000', '720p': '2000000', '480p': '1000000', '360p': '500000' };
        const bw        = bwMap[levelName] || '2000000';
        // La playlist real ya está reescrita con rutas de proxy; la apuntamos directamente
        const innerUrl  = playbackPath({
          u: decodedUrl, r: decodedReferer, c: decodedCookie, b: swEmbedUrl,
          p: provider || (isStreamwish ? 'streamwish' : ''), s: sid, f: 1, e: Number(exp) || 0,
        });
        processed = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          `#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${res2},NAME="${levelName}"`,
          innerUrl,
        ].join('\n');
        setCache(decodedUrl + '?wrap=' + levelName + '|' + sid, processed);
      } else if (processed.includes('#EXT-X-STREAM-INF') || processed.includes('#EXT-X-MEDIA')) {
        setCache(decodedUrl + '|' + sid, processed);
      }
    }

    sendCompressed(req, res, processed);

  } catch (err) {
    if (!res.headersSent) res.status(404).end();
  }
}

/** Lee un stream de axios completo y devuelve su contenido como string. */
function readBody(stream) {
  return new Promise((resolve, reject) => {
    let data = '';
    stream.on('data', chunk => { data += chunk; });
    stream.on('end', () => resolve(data));
    stream.on('error', reject);
  });
}

// ── MEJORA 1: Envío con compresión gzip si el cliente la soporta ──
function sendCompressed(req, res, text) {
    const acceptEncoding = req.headers['accept-encoding'] || '';
    if (acceptEncoding.includes('gzip')) {
        zlib.gzip(Buffer.from(text, 'utf8'), (err, compressed) => {
            if (err) {
                res.end(text);
                return;
            }
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Length', compressed.length);
            res.end(compressed);
        });
    } else {
        res.end(text);
    }
}

/**
 * GET /proxy?url=...  (compatibilidad)
 * Desactivado por defecto: exponía la URL real del CDN, el referer y la
 * cookie en devtools. Se puede reactivar temporalmente con
 * PROXY_ALLOW_LEGACY=true si algo antiguo dependiera de esta forma.
 */
async function proxyHandler(req, res) {
  if (process.env.PROXY_ALLOW_LEGACY !== 'true') {
    res.status(403);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify({ ok: false, error: 'Enlace antiguo deshabilitado. Usa el reproductor.' }));
  }
  return handleProxy(req, res, req.query);
}

/**
 * GET /p/<token>  –  enlaces opacos, caducados y atados al reproductor.
 * El token va cifrado (AES-256-GCM): no se puede leer la URL del CDN ni
 * modificarla, y caduca junto con la reproducción.
 */
async function proxyTokenHandler(req, res) {
  const payload = verifyToken(req.params.token);
  if (!payload) {
    res.status(403);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify({ ok: false, error: 'Enlace de reproducción inválido o caducado.' }));
  }

  if (!tokenAllowedForRequest(req, payload)) {
    res.status(403);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify({ ok: false, error: 'Este enlace solo funciona dentro de Yeflix.' }));
  }

  return handleProxy(req, res, {
    url: encodeURIComponent(payload.u),
    referer: encodeURIComponent(payload.r || ''),
    cookie: encodeURIComponent(payload.c || ''),
    embed_url: encodeURIComponent(payload.b || ''),
    provider: payload.p || '',
    forceM3u8: payload.f ? '1' : '0',
    wrapM3u8: payload.w || '',
    sid: payload.s || '',
    exp: String(payload.e || 0),
    xvsPlayback: payload.x || '',
  });
}

module.exports = { proxyHandler, proxyTokenHandler, rewriteM3u8, setRawMasterCache };
