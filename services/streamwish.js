/**
 * ============================================================
 *  services/streamwish.js
 *  Extrae el enlace HLS (m3u8 / .txt) de todos los dominios
 *  de la familia StreamWish:
 *    streamwish.com · embedwish.com · flaswish.com
 *    hgcloud.to (SF-Astwish / HGCloud) · wishfast.top · y más
 * ============================================================
 *
 *  StreamWish puede ocultar el enlace m3u8 como archivo .txt
 *  (el contenido sigue siendo una playlist HLS válida).
 *
 *  Estrategias en orden de prioridad:
 *   0. links.hls2 / links.hls3 → CDN real (premilkyway.com / *.cyou) que sirve
 *      el contenido auténtico. Verificado: responde a nuestro servidor solo con
 *      Referer: https://streamwish.to/ (sin cookies). Se valida que el master
 *      devuelva #EXTM3U antes de aceptarlo (los nodos caídos hacen fallback).
 *   1. Patrón jwplayer  → jwplayer().setup({sources:[{file:"..."}]})
 *   2. Patrón file:     → file:"https://...m3u8" / file:"...master.txt"
 *   3. Función eval()   → código JS ofuscado con atob/eval
 *   4. Patrón sources[] → sources:[{file:"..."}]
 *   5. Any https .txt   → URL que contenga /hls/ o master
 *   6. links.hls4       → fallback: /stream/ del propio espejo (puede entregar
 *      variantes SOLO-ANUNCIOS; se usa solo si el CDN real no responde)
 */

'use strict';

const cheerio            = require('cheerio');
const { fetchWithRetry } = require('../utils/axiosClient');
const https = require('https');
const http = require('http');

// Keep-alive agents para conexiones más rápidas a espejos
const httpsAgent = new https.Agent({ keepAlive: true });
const httpAgent = new http.Agent({ keepAlive: true });

// Caché en memoria para evitar volver a extraer (exclusivo para URLs resueltas válidas)
const extractionCache = new Map();
// Tiempo de expiración de la caché local: 60 minutos (para evitar caducidad de tokens m3u8)
const CACHE_TTL = 1000 * 60 * 60;

/* ── Dominios reconocidos de la familia StreamWish ────────── */
const STREAMWISH_DOMAINS = [
  'streamwish.com',
  'streamwish.to',
  'hgcloud.to',
  'hgcloud.net',
  'hglink.to',
  'hglamioz.com',
  'streamhg.com',
];

// Hosts que son puertas de enlace/redirección y NO sirven el HTML del player
// directamente (devuelven un shell de ~452-819 bytes con main.js).
// Cuando el usuario pasa una de estas URLs, saltamos directo a los espejos limpios.
const GATEWAY_HOSTS = new Set([
  'hglink.to',
  'streamwish.to',
  'hgcloud.to',
  'dhcplay.com',
  'strwish.com',
  'cybervynx.com',
]);

/**
 * Normaliza la URL al formato /e/<id> usando el mismo dominio.
 * Soporta rutas: /e/<id>  /v/<id>  /<id>
 */
function normalizeUrl(rawUrl) {
  const u = new URL(rawUrl);

  // Busca /e/<id>  o  /v/<id>
  let match = u.pathname.match(/\/[ev]\/([a-zA-Z0-9]+)/);
  if (match) return `${u.origin}/e/${match[1]}${u.search}`;

  // Fallback: primer segmento del path como ID
  const segments = u.pathname.split('/').filter(Boolean);
  if (segments.length) return `${u.origin}/e/${segments[0]}${u.search}`;

  throw new Error(`No se pudo normalizar la URL de StreamWish: ${rawUrl}`);
}

/* ── Helpers de extracción ───────────────────────────────── */

/** ¿Es una URL que parece ser un stream HLS? */
function isHlsUrl(url) {
  return /\.m3u8/i.test(url) ||
         /master\.txt/i.test(url) ||
         /\/hls\//i.test(url) ||
         /playlist\.txt/i.test(url) ||
         /\.urlset/i.test(url);  // StreamWish CDN: directorio .urlset/ contiene master.m3u8
}

/** Determina el type a devolver */
function guessType(url) {
  return isHlsUrl(url) ? 'm3u8' : 'mp4';
}

/**
 * Normaliza URLs HLS de los CDN de StreamWish:
 * Las URLs hls3 (*.cyou, *.individualbranding.cyou) a veces llegan sin
 * el archivo de playlist al final (terminan en .urlset en vez de .urlset/master.m3u8).
 * Esta función añade el sufijo correcto.
 */
function fixHlsUrl(url) {
  if (!url) return url;
  // Si la URL termina en .urlset (con o sin / al final), añadir /master.m3u8
  if (/\.urlset\/?$/i.test(url)) {
    return url.replace(/\/?$/, '/master.m3u8');
  }
  return url;
}

/* ── P.A.C.K.E.R decode robusto ─────────────────────────── */
//
// PROBLEMA del PACKER_RE original con ['\"](.*?)['\"]  (lazy, mixed quotes):
//   El payload del packer StreamWish usa comillas simples como delimitador
//   externo ('payload') y comillas dobles dentro del JSON de los valores.
//   El lazy .*? cierra al encontrar la primera " del JSON (en vez de la '
//   del final), capturando solo el inicio del payload y dejando `dict`
//   vacío → decodePacker devuelve null y parsePackerLinks queda sin links.
//
// SOLUCIÓN: Dos regex especializados, cada uno con su tipo de comilla fijo:
//   PACKER_RE_SQ – payload entre comillas simples (caso real de StreamWish)
//   PACKER_RE_DQ – payload entre comillas dobles   (variante alternativa)
//
// Ambos anclan al cierre del body packer con }\s*\( para no confundirse
// con otros eval( en el script.

// Comillas simples: }('payload',base,count,'dict'.split('|'))
const PACKER_RE_SQ = /\}\s*\('([\s\S]+?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,'([^']*)'\s*\.split\('\|'\)\)/;
// Comillas dobles:  }("payload",base,count,"dict".split("|"))
const PACKER_RE_DQ = /\}\s*\("([\s\S]+?)"\s*,\s*(\d+)\s*,\s*(\d+)\s*,"([^"]*)"\s*\.split\("\|"\)\)/;

function decodePacker(js) {
  // Intentar comillas simples primero (StreamWish siempre usa SQ).
  // Si no, intentar dobles como fallback.
  const match = js.match(PACKER_RE_SQ) || js.match(PACKER_RE_DQ);
  if (!match) return null;
  try {
    let [_, payload, base, count, dict] = match;
    base = parseInt(base);
    count = parseInt(count);
    const dictArr = dict.split('|');

    const dec = (c) => {
      return (c < base ? '' : dec(parseInt(c / base))) +
             ((c % base) > 35 ? String.fromCharCode((c % base) + 29) : (c % base).toString(36));
    };

    while (count--) {
      if (dictArr[count]) {
        const regex = new RegExp('\\b' + dec(count) + '\\b', 'g');
        payload = payload.replace(regex, dictArr[count]);
      }
    }
    return payload;
  } catch (err) {
    return null;
  }
}

/**
 * Extrae el objeto `links` (hls2/hls3/hls4) y las cookies (file_id, aff,
 * ref_url) que StreamWish setea en la página. hls2/hls3 apuntan al CDN real
 * (premilkyway.com / *.cyou) que sirve el contenido auténtico con solo
 * Referer: https://streamwish.to/; hls4 es la ruta /stream/ del espejo
 * (fallback, puede responder variantes solo-anuncios).
 */
function parsePackerLinks(js) {
  const cookiePairs = [];
  for (const m of js.matchAll(/\$\.cookie\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]*)['\"]/g)) {
    const k = m[1].trim();
    if (k && !cookiePairs.some(p => p.startsWith(k + '='))) cookiePairs.push(`${k}=${m[2]}`);
  }
  const cookies = cookiePairs.join('; ');

  const links = {};
  const decoded = decodePacker(js);
  if (decoded) {
    const lm = decoded.match(/links\s*=\s*\{([\s\S]*?)\};/s);
    if (lm) {
      for (const mm of lm[1].matchAll(/"([a-zA-Z0-9]+)"\s*:\s*"([^"]*)"/g)) {
        if (mm[1] && !links[mm[1]]) links[mm[1]] = mm[2];
      }
    }
  }
  return { links, cookies };
}

/**
 * Detecta si una playlist HLS de hls4 es solo anuncios (tiktokcdn ad-site).
 * En StreamWish, hls4 puede devolver un master válido cuya variante contiene
 * únicamente segmentos publicitarios cuando el video ya no está disponible.
 */
function isAdSegment(line) {
  return /ad-site|tiktokcdn\.com\/ad-/i.test(line);
}

async function isAdOnlyHls4(h4, body4, opts) {
  const media = (body) => body.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  let body = body4;
  if (body.includes('#EXT-X-STREAM-INF')) {
    const variant = media(body)[0];
    if (!variant) return false;
    const variantUrl = new URL(variant, h4).toString();
    const probe = await fetchWithRetry(variantUrl, {
      referer: opts.referer,
      origin: opts.origin,
      cookie: opts.cookie,
      timeout: 3500,
      httpsAgent,
      httpAgent,
    }, 1);
    body = String(probe.data || '');
    if (!body.includes('#EXTM3U')) return true;
    if (body.includes('#EXT-X-STREAM-INF')) return false;
  }
  const lines = media(body);
  return lines.length > 0 && lines.every(isAdSegment);
}

/**
 * Intenta decodificar strings base64 anidados en el JS
 * (patrón común en páginas que ofuscan con eval(atob(...)))
 */
function tryDecodeEval(js) {
  // 1. Intentar atob (existente)
  const atobMatch = js.match(/atob\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)/g);
  if (atobMatch) {
    for (const expr of atobMatch) {
      try {
        const b64 = expr.match(/['"]([A-Za-z0-9+/=]+)['"]/)[1];
        const decoded = Buffer.from(b64, 'base64').toString('utf-8');
        // Incluir .urlset como patrón válido de HLS (CDN hls3 de StreamWish)
        const urlMatch = decoded.match(/https?:\/\/[^\s"'<>]+(?:\.m3u8|master\.txt|playlist\.txt|\/hls\/|\.urlset)[^\s"'<>]*/i);
        if (urlMatch) return fixHlsUrl(urlMatch[0]);
      } catch { /* ignorar */ }
    }
  }

  // 2. Intentar P.A.C.K.E.R (Dean Edwards)
  const decodedPacker = decodePacker(js);
  if (decodedPacker) {
    // Incluir .urlset como patrón válido de HLS
    const urlMatch = decodedPacker.match(/https?:\/\/[^\s"'<>]+(?:\.m3u8|master\.txt|playlist\.txt|\/hls\/|\.urlset)[^\s"'<>]*/i);
    if (urlMatch) return fixHlsUrl(urlMatch[0]);
  }

  return null;
}

/**
 * Extrae scripts inline del HTML y los concatena.
 * @param {string} html
 */
function extractScripts(html) {
  const $ = cheerio.load(html);
  const parts = [];
  $('script').each((_, el) => {
    const src = $(el).attr('src');
    if (!src) parts.push($(el).html() || '');
  });
  return parts.join('\n');
}

/* ── Extractor principal ─────────────────────────────────── */

/**
 * @param {string} url  URL de la página embed de StreamWish/HGCloud
 * @returns {Promise<{ videoUrl: string, type: 'm3u8'|'mp4', referer: string }>}
 */
async function extract(url, forceFresh = false) {
  let embedUrl = normalizeUrl(url);
  let u = new URL(embedUrl);
  const id = u.pathname.split('/').filter(Boolean).pop();

  // CHECK CACHE (se omite cuando el proxy hace hot-swap y necesita una URL fresca)
  const cacheKey = id + u.search;
  const cached = extractionCache.get(cacheKey);
  if (forceFresh) {
    extractionCache.delete(cacheKey);
  } else if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    console.log(`[StreamWish] ⚡ Resultado obtenido de CACHE en memoria para ID: ${id}`);
    return cached.result;
  }

  // Espejos limpios y activos sin Cloudflare agresivo (ordenados por menor latencia observada)
  const CLEAN_MIRRORS = [
    'audinifer.com',
    'vibuxer.com',
    'embedwish.com',
    'hanerix.com',
    'wishonly.site',
    'hglamioz.com',
    'playnixes.com',
    'medixiru.com',
    'cdnwish.com',
  ];

  // Si el host original es un gateway (hglink.to, streamwish.to, etc. → solo loading page),
  // lo saltamos directamente y usamos los espejos activos.
  const hostsToTry = GATEWAY_HOSTS.has(u.host)
    ? CLEAN_MIRRORS
    : [u.host, ...CLEAN_MIRRORS];
  const uniqueHosts = [...new Set(hostsToTry)];

  console.log(`[StreamWish] 🔍 Iniciando búsqueda rápida concurrente (Race) en ${uniqueHosts.length} espejos...`);

  // Lanzar peticiones concurrentes a todos los espejos para un Failover rápido
  const fetchPromises = uniqueHosts.map(async (testHost) => {
      const testUrl = `https://${testHost}/e/${id}${u.search}`;

      const response = await fetchWithRetry(testUrl, {
          referer: 'https://www.google.com/',
          origin: `https://${testHost}`,
          timeout: 4500,
          httpsAgent,
          httpAgent
      }, 1);

      const testHtml = String(response.data || '');

      // HTML válido: tiene JS del player, no es Cloudflare ni página de loading.
      // También verificamos longitud mínima (la loading page de hglink.to es ~452-819 bytes).
      if ((testHtml.includes('setup({') || testHtml.includes('eval(function') || testHtml.includes('sources:[')) &&
          !testHtml.includes('Just a moment...') &&
          !testHtml.includes('Page is loading') &&
          !testHtml.includes('page is loading') &&
          testHtml.length > 2000) {
          return {
              html: testHtml,
              finalOrigin: `https://${testHost}`,
              finalEmbedUrl: testUrl,
              host: testHost
          };
      }
      throw new Error(`HTML no válido en espejo ${testHost} (${testHtml.length} bytes)`);
  });

  let html = '';
  let finalOrigin = '';
  let finalEmbedUrl = '';

  try {
      const fastestResult = await Promise.any(fetchPromises);
      html = fastestResult.html;
      finalOrigin = fastestResult.finalOrigin;
      finalEmbedUrl = fastestResult.finalEmbedUrl;
      console.log(`[StreamWish] ✅ ¡ÉXITO HTTP! Espejo más rápido: ${fastestResult.host}`);
  } catch (err) {
      console.log(`[StreamWish] 🛡️ Falló la obtención concurrente. Todos los espejos bloqueados o caídos.`);
      throw new Error('Bloqueo Cloudflare total o video no encontrado en ningún espejo.');
  }

  const scripts = extractScripts(html);
  const hostToLog = new URL(finalEmbedUrl).host;
  const host = hostToLog;

  // Siempre forzamos el referer a streamwish.to para la reproducción.
  const origin = 'https://streamwish.to';
  const search = u.search;

  console.log(`[StreamWish/${hostToLog}] 📄 HTML obtenido (${html.length} bytes), analizando...`);

  /* ── Estrategia 0: links.hls2 / links.hls3 (CDN real en paralelo) ────── */
  // El objeto `links` del packer trae los CDN auténticos: hls2 (premilkyway.com /
  // cdn-centaurus.com) y hls3 (master.txt). Probamos ambos EN PARALELO con
  // timeout corto (3s) para no rebasar el límite de 10s de Vercel cuando un nodo
  // esté caído. Preferimos hls2 si ambos responden válido (#EXTM3U).
  const { links, cookies } = parsePackerLinks(scripts);
  const hasPackerLinks = Boolean(links.hls2 || links.hls3 || links.hls4);

  const cdnCandidates = ['hls2', 'hls3']
    .map((key) => {
      if (!links[key]) return null;
      const raw = links[key].trim();
      let cdn = raw.startsWith('http') ? raw : `https://${hostToLog}${raw.startsWith('/') ? '' : '/'}${raw}`;
      cdn = fixHlsUrl(cdn);
      if (!isHlsUrl(cdn)) {
        console.log(`[StreamWish/${hostToLog}] ⏭️ ${key} no es HLS (${cdn.substring(0, 60)}...).`);
        return null;
      }
      return { key, cdn };
    })
    .filter(Boolean);

  if (cdnCandidates.length > 0) {
    const probeResults = await Promise.allSettled(
      cdnCandidates.map(async ({ key, cdn }) => {
        const probe = await fetchWithRetry(cdn, {
          referer: origin,
          origin: origin,
          timeout: 3000,
          httpsAgent,
          httpAgent,
        }, 1);
        const probeBody = String(probe.data || '');
        if (!probeBody.includes('#EXTM3U')) {
          throw new Error(`sin #EXTM3U (status=${probe.status})`);
        }
        return { key, cdn, probeBody };
      })
    );

    // Preferir hls2 sobre hls3 si ambos respondieron válido
    const hls2Hit = probeResults.find(r => r.status === 'fulfilled' && r.value.key === 'hls2');
    const anyHit  = hls2Hit || probeResults.find(r => r.status === 'fulfilled');

    if (anyHit) {
      const { key, cdn, probeBody } = anyHit.value;
      console.log(`[StreamWish/${hostToLog}] ✅ Estrategia 0 (links.${key} CDN real, master validado) → ${cdn.substring(0, 80)}`);
      const result = { videoUrl: cdn, type: 'm3u8', referer: origin, cookie: '', masterBody: probeBody };
      extractionCache.set(cacheKey, { timestamp: Date.now(), result });
      return result;
    }

    probeResults.forEach((r, idx) => {
      const key = cdnCandidates[idx].key;
      const reason = r.reason ? (r.reason.message || r.reason.code) : 'desconocido';
      console.log(`[StreamWish/${hostToLog}] ⏭️ links.${key} falló validación: ${reason}.`);
    });
  }

  /* ── Estrategia 0b: links.hls4 (ruta /stream/ del espejo) ── */
  // Cuando los CDN reales (hls2/hls3) están bloqueados o caídos desde IPs
  // de servidor, hls4 usa la ruta /stream/ del propio espejo que sirvió
  // el HTML. Requiere cookies (file_id, aff) y referer del espejo.
  // Se VALIDA con probe (#EXTM3U) con timeout acotado (3.5s) para evitar colgar Vercel.
  if (links.hls4) {
    const rawH4 = links.hls4.trim();
    const h4 = rawH4.startsWith('http')
      ? rawH4
      : `https://${hostToLog}${rawH4.startsWith('/') ? '' : '/'}${rawH4}`;
    if (/\.m3u8/i.test(h4)) {
      try {
        const mirrorReferer = `https://${hostToLog}/`;
        const probe4 = await fetchWithRetry(h4, {
          referer: mirrorReferer,
          origin: `https://${hostToLog}`,
          cookie: cookies || '',
          timeout: 3500,
          httpsAgent,
          httpAgent,
        }, 1);
        const body4 = String(probe4.data || '');
        if (body4.includes('#EXTM3U')) {
          // Verificar que la playlist no sea solo anuncios (tiktokcdn ad-site).
          const adOnly = await isAdOnlyHls4(h4, body4, {
            referer: mirrorReferer,
            origin: `https://${hostToLog}`,
            cookie: cookies || '',
          });
          if (adOnly) {
            console.log(`[StreamWish/${hostToLog}] ⏭️ hls4 entrega solo anuncios (video no disponible).`);
          } else {
            console.log(`[StreamWish/${hostToLog}] ✅ Estrategia 0b (links.hls4 espejo validado) → ${h4.substring(0, 80)}`);
            const result = { videoUrl: h4, type: 'm3u8', referer: mirrorReferer, cookie: cookies || '', masterBody: body4 };
            extractionCache.set(cacheKey, { timestamp: Date.now(), result });
            return result;
          }
        } else {
          console.log(`[StreamWish/${hostToLog}] ⏭️ hls4 respondió sin #EXTM3U (posible variante anuncios).`);
        }
      } catch (e) {
        console.log(`[StreamWish/${hostToLog}] ⏭️ hls4 no responde: ${e.message || e.code}.`);
      }
    }
  }

  // Si el packer sí traía el bloque `links` (hls2/hls3/hls4) y NINGUNO entregó
  // un #EXTM3U válido, NO caemos en Estrategia 3/5/6 porque volverían a extraer
  // el mismo link hls2 muerto del mismo script y lo guardarían en caché 60 min.
  if (hasPackerLinks) {
    const cdnErr = new Error(`El servidor CDN de StreamWish para este video no responde en este momento (${hostToLog}).`);
    cdnErr.cdnDown = true;
    throw cdnErr;
  }

  /* ── Estrategia 1: jwplayer setup  ─────────────────────── */
  let m = scripts.match(
    /\.setup\s*\(\s*\{[^}]*?sources\s*:\s*\[\s*\{[^}]*?file\s*:\s*["']([^"']+)["']/is
  );
  if (m && m[1].startsWith('http')) {
    let videoUrl = fixHlsUrl(m[1]);
    if (u.search && !videoUrl.includes('t=')) {
        videoUrl += (videoUrl.includes('?') ? '&' : '?') + u.search.substring(1);
    }
    console.log(`[StreamWish/${hostToLog}] ✅ Estrategia 1 (jwplayer setup) → ${videoUrl.substring(0, 80)}`);
    const result = { videoUrl, type: guessType(videoUrl), referer: origin };
    extractionCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  }

  /* ── Estrategia 2: file: "..." o file: '...' ────────────── */
  const filePatterns = [
    /file\s*:\s*["'](https?:\/\/[^"']*\.m3u8[^"']*)/i,
    /file\s*:\s*["'](https?:\/\/[^"']*master\.txt[^"']*)/i,
    /file\s*:\s*["'](https?:\/\/[^"']*playlist\.txt[^"']*)/i,
    /file\s*:\s*["'](https?:\/\/[^"']*\/hls\/[^"']+)/i,
    /file\s*:\s*["'](https?:\/\/[^"']*\.urlset[^"']*)/i,
    /file\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)/i,
  ];

  for (const pat of filePatterns) {
    m = scripts.match(pat) || html.match(pat);
    if (m && m[1]) {
      let videoUrl = fixHlsUrl(m[1]);
      if (search && !videoUrl.includes('t=')) {
          videoUrl += (videoUrl.includes('?') ? '&' : '?') + search.substring(1);
      }
      console.log(`[StreamWish/${host}] ✅ Estrategia 2 (file:) → ${videoUrl.substring(0, 80)}`);
      const result = { videoUrl, type: guessType(videoUrl), referer: origin };
      extractionCache.set(cacheKey, { timestamp: Date.now(), result });
      return result;
    }
  }

  /* ── Estrategia 3: eval(atob(...)) ofuscado ─────────────── */
  const evalDecoded = tryDecodeEval(scripts);
  if (evalDecoded) {
    let videoUrl = evalDecoded; // fixHlsUrl ya aplicado dentro de tryDecodeEval
    if (search && !videoUrl.includes('t=')) {
        videoUrl += (videoUrl.includes('?') ? '&' : '?') + search.substring(1);
    }
    console.log(`[StreamWish/${host}] ✅ Estrategia 3 (eval/atob) → ${videoUrl.substring(0, 80)}`);
    const result = { videoUrl, type: guessType(videoUrl), referer: origin };
    extractionCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  }

  /* ── Estrategia 4: sources array completo ───────────────── */
  m = scripts.match(/sources\s*:\s*\[\s*\{[^[\]]*?file\s*:\s*["'](https?:\/\/[^"']+)/is);
  if (m && m[1]) {
    let videoUrl = fixHlsUrl(m[1]);
    if (search && !videoUrl.includes('t=')) {
        videoUrl += (videoUrl.includes('?') ? '&' : '?') + search.substring(1);
    }
    console.log(`[StreamWish/${host}] ✅ Estrategia 4 (sources[]) → ${videoUrl.substring(0, 80)}`);
    const result = { videoUrl, type: guessType(videoUrl), referer: origin };
    extractionCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  }

  /* ── Estrategia 5: cualquier URL con /hls/ o .txt en el HTML */
  const hlsInHtml = html.match(/https?:\/\/[^\s"'<>]*(?:\/hls\/|master\.txt|playlist\.txt|\.urlset)[^\s"'<>]*/i);
  if (hlsInHtml) {
    let videoUrl = fixHlsUrl(hlsInHtml[0]);
    if (search && !videoUrl.includes('t=')) {
        videoUrl += (videoUrl.includes('?') ? '&' : '?') + search.substring(1);
    }
    console.log(`[StreamWish/${host}] ✅ Estrategia 5 (HLS en HTML) → ${videoUrl.substring(0, 80)}`);
    const result = { videoUrl, type: 'm3u8', referer: origin };
    extractionCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  }

  /* ── Estrategia 6: cualquier m3u8 en todo el documento ──── */
  const anyM3u8 = html.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i);
  if (anyM3u8) {
    let videoUrl = fixHlsUrl(anyM3u8[0]);
    if (search && !videoUrl.includes('t=')) {
        videoUrl += (videoUrl.includes('?') ? '&' : '?') + search.substring(1);
    }
    console.log(`[StreamWish/${host}] ✅ Estrategia 6 (m3u8 en HTML) → ${videoUrl.substring(0, 80)}`);
    const result = { videoUrl, type: 'm3u8', referer: origin };
    extractionCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  }

  /* ── Fallback: links.hls4 del espejo (/stream/) ────────── */
  // Último recurso: la ruta /stream/ DEL MISMO ESPEJO que resolvió la página.
  // Requiere las cookies (file_id, aff, ref_url) y el referer del espejo, y su
  // variante puede llegar SOLO-ANUNCIOS; solo se usa si el CDN real no sirvió.
  if (links.hls4) {
    const rawH4 = links.hls4.trim();
    const h4 = rawH4.startsWith('http')
      ? rawH4
      : `https://${hostToLog}${rawH4.startsWith('/') ? '' : '/'}${rawH4}`;
    if (/\.m3u8/i.test(h4)) {
      console.log(`[StreamWish/${hostToLog}] ⚠️ Fallback (links.hls4 /stream/ del espejo) → ${h4.substring(0, 80)}`);
      const cookieStr = cookies || '';
      const result = { videoUrl: h4, type: 'm3u8', referer: `https://${hostToLog}/`, cookie: cookieStr };
      extractionCache.set(cacheKey, { timestamp: Date.now(), result });
      return result;
    }
  }

  /* ── No encontrado ─────────────────────────────────────── */
  console.error(`[StreamWish/${host}] ❌ No se encontró ningún enlace de video`);
  console.error(`[StreamWish/${host}] 📋 Primeros 2000 chars del HTML:\n${html.substring(0, 2000)}`);
  throw new Error(`No se pudo extraer el enlace de video de StreamWish (${host}).`);
}

module.exports = { extract, STREAMWISH_DOMAINS };
