/**
 * ============================================================
 *  services/vimeus.js
 *  Extrae el enlace HLS (m3u8) de Vimeus / Vimeos
 *  (vimeus.net/e/... → vimeos.net/embed-....html → XVSPlaybackGuard)
 * ============================================================
 */

'use strict';

const https = require('https');
const http  = require('http');
const { fetchWithRetry } = require('../utils/axiosClient');

const httpsAgent = new https.Agent({ keepAlive: true });
const httpAgent  = new http.Agent({ keepAlive: true });

// Caché en memoria (15 min: las credenciales XVSPlaybackGuard duran ~3h)
const extractionCache = new Map();
const CACHE_TTL = 1000 * 60 * 15;

/**
 * Resuelve el embed interno de vimeos.net a partir de una URL de vimeus.net
 * (o devuelve la URL directamente si ya apunta a vimeos.net).
 */
async function resolveVimeosEmbed(url) {
  const u = new URL(url);
  if (/vimeos\.net$/i.test(u.hostname)) {
    return url;
  }

  const res = await fetchWithRetry(url, {
    referer: `${u.origin}/`,
    origin: u.origin,
    timeout: 8000,
    httpsAgent,
    httpAgent,
  }, 2);

  const html = String(res.data || '');
  if (res.status >= 400 || !html) {
    throw new Error(`Vimeus respondió ${res.status} al obtener la página embed.`);
  }

  // Estrategia 1: <script type="text/json" id="data">{...}</script>
  const dataMatch = html.match(/<script[^>]*id=["']data["'][^>]*>([\s\S]*?)<\/script>/i);
  if (dataMatch) {
    try {
      const parsed = JSON.parse(dataMatch[1].trim());
      const embeds = Array.isArray(parsed.embeds) ? parsed.embeds : [];
      const preferred = embeds.find(e => e && typeof e.url === 'string' && /vimeos\.net/i.test(e.url))
        || embeds.find(e => e && typeof e.url === 'string' && /^https?:\/\//i.test(e.url));
      if (preferred && preferred.url) return preferred.url;
    } catch { /* fallback a regex */ }
  }

  // Estrategia 2: regex directa en HTML
  const direct = html.match(/https?:\/\/vimeos\.net\/embed-[a-zA-Z0-9]+\.html[^\s"'<>]*/i);
  if (direct) return direct[0];

  throw new Error('No se encontró ningún embed interno de Vimeos en la página de Vimeus.');
}

/**
 * Extrae el stream HLS y su credencial X-XVS-Playback desde vimeos.net.
 * @param {string} url
 * @param {boolean} forceFresh
 */
async function extract(url, forceFresh = false) {
  const cacheKey = url;
  const cached = extractionCache.get(cacheKey);
  if (forceFresh) {
    extractionCache.delete(cacheKey);
  } else if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    console.log(`[Vimeus] ⚡ Resultado obtenido de CACHE en memoria.`);
    return cached.result;
  }

  const vimeosEmbedUrl = await resolveVimeosEmbed(url);
  const vimeosOrigin   = new URL(vimeosEmbedUrl).origin;

  const axios = require('axios');
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  // 1. GET inicial del embed de vimeos.net (entrega el formulario pg_challenge)
  // Nota: no usamos getBrowserHeaders() porque envía Sec-Fetch-Site: none y vimeos.net
  // rechaza el formulario POST si Sec-Fetch-Site no coincide con una navegación real.
  const getRes = await axios.get(vimeosEmbedUrl, {
    headers: {
      'User-Agent': ua,
      'Referer': 'https://vimeus.net/',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    timeout: 8000,
    httpsAgent,
    httpAgent,
    validateStatus: () => true,
  });

  let playerHtml = String(getRes.data || '');
  const setCookies = getRes.headers['set-cookie'];
  const cookieHeader = Array.isArray(setCookies)
    ? setCookies.map(c => c.split(';')[0]).join('; ')
    : '';

  // 2. Si entrega el formulario auto-enviable de playback, hacemos el POST
  if (playerHtml.includes('id="playback"') || playerHtml.includes('name="pg_challenge"')) {
    const params = new URLSearchParams();
    for (const m of playerHtml.matchAll(/<input[^>]+name=["']([^"']+)["'][^>]+value=["']([^"']*)["']/gi)) {
      params.append(m[1], m[2]);
    }

    const postHeaders = {
      'User-Agent': ua,
      'Referer': vimeosEmbedUrl,
      'Origin': vimeosOrigin,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'iframe',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };

    const postRes = await axios.post(vimeosEmbedUrl, params.toString(), {
      headers: postHeaders,
      timeout: 8000,
      httpsAgent,
      httpAgent,
      validateStatus: () => true,
    });
    playerHtml = String(postRes.data || '');
  }

  // 3. Extraer grant de XVSPlaybackGuard.create({...})
  let videoUrl = '';
  let credential = '';

  const guardMatch = playerHtml.match(/XVSPlaybackGuard\.create\(\s*(\{[\s\S]*?\})\s*\)/);
  if (guardMatch) {
    try {
      const grant = JSON.parse(guardMatch[1]);
      if (grant && grant.url) videoUrl = grant.url;
      if (grant && grant.credential) credential = grant.credential;
    } catch { /* fallback a regex */ }
  }

  if (!videoUrl) {
    const m3u8Match = playerHtml.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/i);
    if (m3u8Match) videoUrl = m3u8Match[0];
  }

  if (!videoUrl) {
    throw new Error('No se pudo extraer la URL m3u8 de Vimeus/Vimeos.');
  }

  // 4. Validar el master con Origin + Referer + X-XVS-Playback y pre-calentar masterBody
  const probeHeaders = {
    referer: `${vimeosOrigin}/`,
    origin: vimeosOrigin,
    timeout: 6000,
    httpsAgent,
    httpAgent,
    headers: credential ? { 'X-XVS-Playback': credential } : {},
  };

  let masterBody = '';
  try {
    const probe = await fetchWithRetry(videoUrl, probeHeaders, 1);
    const body = String(probe.data || '');
    if (probe.status >= 200 && probe.status < 300 && body.includes('#EXTM3U')) {
      masterBody = body;
      console.log(`[Vimeus] ✅ Master validado (${probe.status}) → ${videoUrl.substring(0, 75)}...`);
    } else {
      console.log(`[Vimeus] ⚠️ Probe devolvió status=${probe.status} (sin #EXTM3U).`);
    }
  } catch (e) {
    console.log(`[Vimeus] ⚠️ Probe falló: ${e.message}`);
  }

  const result = {
    videoUrl,
    type: 'm3u8',
    referer: `${vimeosOrigin}/`,
    cookie: '',
    xvsPlayback: credential,
    ...(masterBody ? { masterBody } : {}),
  };

  extractionCache.set(cacheKey, { timestamp: Date.now(), result });
  return result;
}

module.exports = { extract };
