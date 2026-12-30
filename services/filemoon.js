/**
 * ============================================================
 *  services/filemoon.js
 *  Extrae el enlace HLS (m3u8) de Filemoon (y sus mirrors como bysejikuar)
 *  Soporta tanto el patrón antiguo (JS) como el nuevo (API AES-GCM)
 * ============================================================
 */

'use strict';

const axios                = require('axios');
const crypto               = require('crypto');
const { fetchWithRetry }   = require('../utils/axiosClient');
const { getBrowserHeaders } = require('../utils/browserHeaders');
const captcha              = require('./filemoonCaptcha');

// Captured browser client fingerprint (required to pass automated-access check; wd=false evita video decoy de 60s)
const CLIENT_FINGERPRINT = {"user_agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36","architecture":"x86","bitness":"64","platform":"Windows","platform_version":"15.0.0","model":"","ua_full_version":"124.0.6367.207","brand_full_versions":[],"pixel_ratio":1,"screen_width":1920,"screen_height":1080,"color_depth":24,"languages":["es-419","es","es-ES","en","en-GB","en-US"],"timezone":"America/Guatemala","hardware_concurrency":8,"device_memory":8,"touch_points":0,"webgl_vendor":"Google Inc. (Intel)","webgl_renderer":"ANGLE (Intel, Intel(R) UHD Graphics (0x000046B3) Direct3D11 vs_5_0 ps_5_0, D3D11)","canvas_hash":"t2Dy42RtmGQ2TAYnlYwVZz95_TXGDVkrWYw52LpTNeY","audio_hash":"MJveI3vpd34iGuvYDlAu2IULlxJjuY7ADfx6jWxQzGE","webgl_params_hash":"BIoy8SYxo8-2WtAM5ui9D8sDkpzLPvGjVdblDUiGQ-c","fonts_hash":"lzj1zU5ludILXlVNHZmPLuS8xUBJ3BKnjO_osOEDH98","codecs_hash":"qJye5DfMLC0co_nw835Vyx_VcUOEnA01Coov9OtwHZs","media_devices":"ai1ao1vi1","pointer_type":"fine,hover","extra":{"vendor":"Google Inc.","appVersion":"5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"},"environment":{"wd":"false","gl":0,"pt":0,"pf":"Win32","ow":1920,"oh":1040,"av":true,"sc":true,"wk":{"ua":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36","pf":"Win32"}}};

function re(t, e) { return (t << e | t >>> (32 - e)) >>> 0; }
function ht(t, e) { return Math.imul(t, e) >>> 0; }
function ye(t) {
  t[0] = (t[0] + t[1]) >>> 0; t[3] = re(t[3] ^ t[0], 16);
  t[2] = (t[2] + t[3]) >>> 0; t[1] = re(t[1] ^ t[2], 12);
  t[0] = (t[0] + t[1]) >>> 0; t[3] = re(t[3] ^ t[0], 8);
  t[2] = (t[2] + t[3]) >>> 0; t[1] = re(t[1] ^ t[2], 7);
}
const be = 512, lt = 511, dr = 2, lr = 2654435761, hr = 2246822519;
function gr(t) {
  const e = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);
  for (let i = 0; i < t.length; i++) { e[0] = (e[0] + t[i]) >>> 0; e[0] = re(e[0], 7); ye(e); }
  for (let i = 0; i < 8; i++) ye(e);
  const r = new Uint32Array(be);
  for (let i = 0; i < be; i++) { ye(e); r[i] = (e[0] ^ e[2]) >>> 0; }
  for (let i = 0; i < dr; i++) {
    for (let s = 0; s < be; s++) {
      const a = r[s] & lt; let c = (r[s] + r[a]) >>> 0; c = re(c, 13);
      c = (c ^ ht(r[(s + 1) & lt], lr)) >>> 0; r[s] = c; e[0] = (e[0] ^ c) >>> 0; ye(e);
    }
  }
  const n = new Uint32Array(8); const o = be / 8;
  for (let i = 0; i < 8; i++) {
    ye(e); let s = e[0]; const a = i * o;
    for (let c = 0; c < o; c++) {
      const d = r[a + c]; s = (s + d) >>> 0; s = re(s, 5); s = (s ^ ht(d, hr)) >>> 0;
    }
    n[i] = (s ^ e[2]) >>> 0;
  }
  return n;
}
function wr(t) {
  let e = 0;
  for (let r = 0; r < t.length; r++) { const n = t[r]; if (n === 0) { e += 32; continue; } return e + Math.clz32(n); }
  return e;
}
function yr(t) {
  const e = new Uint8Array(t.length);
  for (let r = 0; r < t.length; r++) e[r] = t.charCodeAt(r) & 255;
  return e;
}
function solvePowCustom(nonce, difficulty) {
  let s = 0;
  const prefix = nonce + ':';
  while (true) {
    if (wr(gr(yr(prefix + s))) >= difficulty) return String(s);
    s++;
  }
}

function normalizeUrl(url) {
  const u = new URL(url);
  const match = u.pathname.match(/\/e\/([a-zA-Z0-9_-]+)/);
  if (!match) throw new Error('ID de Filemoon no encontrado en la URL.');
  return {
    embedUrl: `${u.origin}/e/${match[1]}`,
    id: match[1],
    origin: u.origin,
    hostname: u.hostname
  };
}

function base64UrlToBuffer(b64url) {
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64');
}

function filterKeyParts(version, key_parts) {
  if (!version || !Array.isArray(key_parts)) return key_parts || [];
  const v = String(version);
  const map = {};
  for (let n = 1; n <= 20; n++) {
    map[String(n)] = [n, 31 - n];
  }
  const indices = map[v];
  if (!indices) return key_parts;
  const [i, s] = indices;
  if (i < 1 || s < 1 || i > key_parts.length || s > key_parts.length) return [];
  return [key_parts[i - 1], key_parts[s - 1]].filter(k => typeof k === 'string' && k.length > 0);
}

function decryptPlayback(data) {
  try {
    const { iv, payload, key_parts, version } = data;
    if (!iv || !payload || !key_parts) return null;

    const filteredParts = filterKeyParts(version, key_parts);
    const key = Buffer.concat(filteredParts.map(base64UrlToBuffer));
    const ivBuf = base64UrlToBuffer(iv);
    const payloadBuf = base64UrlToBuffer(payload);

    const tagLength = 16;
    const ciphertext = payloadBuf.slice(0, payloadBuf.length - tagLength);
    const tag = payloadBuf.slice(payloadBuf.length - tagLength);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(ciphertext, 'binary', 'utf8');
    decrypted += decipher.final('utf8');

    return JSON.parse(decrypted);
  } catch (error) {
    console.error('[Filemoon] Fallo en decodificación AES:', error.message);
    return null;
  }
}

function base64UrlEncode(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function commonHeaders(iframe, extra = {}) {
  return {
    'User-Agent': UA,
    'Referer': iframe,
    'Accept': '*/*',
    'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    ...extra,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// La API de Byse devuelve 403/5xx transitorios (rate-limit del challenge).
async function postWithRetry(fn, attempts = 3, baseDelay = 500) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err.response && err.response.status;
      const retriable = !status || status === 403 || status === 429 || status >= 500;
      if (!retriable || i === attempts - 1) throw err;
      await sleep(baseDelay * (i + 1));
    }
  }
  throw lastErr;
}

/**
 * Captcha de imágenes de Byse: muestra 6 fichas y pide elegir la que tiene
 * cierta forma (círculo, cuadrado, rombo, triángulo, estrella, corazón,
 * hexágono o cruz). Suele pedir 2 aciertos consecutivos; cada verify puede
 * devolver un reto nuevo. Devuelve el token de captcha o null.
 */
async function solveImageCaptcha(iframeOrigin, iframeUrl, embedParent, id, fingerprint, firstImage) {
  let image = firstImage;

  for (let round = 0; round < 8; round++) {
    const tiles = Math.min(12, Math.max(1, Number(image.tiles) || 0));
    if (!image.image_base || !image.challenge_id || !image.target || !tiles) return null;

    const base = /^https?:\/\//i.test(image.image_base) ? image.image_base : `${iframeOrigin}${image.image_base}`;
    const features = [];
    for (let i = 0; i < tiles; i++) {
      try {
        const tileRes = await axios.get(`${base}/${i}`, {
          headers: commonHeaders(iframeUrl, {
            'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            'X-Embed-Parent': embedParent,
          }),
          responseType: 'arraybuffer',
          timeout: 10000,
        });
        features.push(captcha.analyze(Buffer.from(tileRes.data)));
      } catch (err) {
        features.push(null);
      }
    }

    const pick = captcha.pickTarget(features, image.target);
    if (pick.index < 0) {
      console.warn('[Filemoon] Captcha: no se pudo analizar ninguna ficha');
      return null;
    }

    const verifyUrl = `${iframeOrigin}/api/videos/${id}/embed/captcha/image/${encodeURIComponent(image.challenge_id)}/verify`;
    const verifyRes = await axios.post(verifyUrl, { selection: pick.index, fingerprint }, {
      headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json', 'X-Embed-Parent': embedParent }),
      timeout: 10000,
      validateStatus: () => true,
    });
    const data = verifyRes.data || {};
    console.log(`[Filemoon] Captcha imagen ronda ${round + 1}: objetivo=${image.target}, ficha=${pick.index}, estado=${data.status || verifyRes.status}`);

    if (verifyRes.status === 200 && data.status === 'ok' && data.token) return data.token;
    if (data.challenge) { image = data.challenge; continue; }
    return null;
  }
  return null;
}

async function extractViaApi(id, origin) {
  console.log(`[Filemoon] Resolviendo reto de firmas ECDSA para API Playback: ${id}`);

  try {
    // 1. Obtener detalles del iframe dinámico
    const detailsUrl = `${origin}/api/videos/${id}/embed/details`;
    const detailsRes = await axios.get(detailsUrl, {
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        'Referer': `${origin}/e/${id}`,
        'User-Agent': 'Mozilla/5.0',
      },
      timeout: 10000
    });

    if (!detailsRes.data || !detailsRes.data.embed_frame_url) return null;

    const iframeUrl = detailsRes.data.embed_frame_url;
    const iframeOrigin = new URL(iframeUrl).origin;

    const embedParent = `${origin}/e/${id}`;

    // 2. Notificar cargado de settings (no es imprescindible para el resto del flujo)
    const settingsUrl = `${iframeOrigin}/api/videos/${id}/embed/settings`;
    try {
      await axios.get(settingsUrl, {
        headers: commonHeaders(iframeUrl, { 'X-Requested-With': 'XMLHttpRequest', 'X-Embed-Parent': embedParent }),
        timeout: 10000
      });
    } catch (err) {
      console.warn(`[Filemoon] settings falló (se continúa): ${err.message}`);
    }

    // 3. Challenge (con reintentos: a veces responde 403 transitorio)
    const challengeUrl = `${iframeOrigin}/api/videos/access/challenge`;
    const chalRes = await postWithRetry(() => axios.post(challengeUrl, {}, {
      headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json' }),
      timeout: 10000
    }), 3, 500);
    const challenge = chalRes.data;
    if (!challenge || !challenge.nonce) return null;

    // 4. Attest (purpose "watch" obligatorio; sin él devuelve 400 challenge not found)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const rawSignature = crypto.sign('SHA256', Buffer.from(challenge.nonce), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363'
    });
    const signatureB64Url = base64UrlEncode(rawSignature);

    const clientObj = JSON.parse(JSON.stringify(CLIENT_FINGERPRINT));
    clientObj.user_agent = UA;

    const attestPayload = {
      purpose: 'watch',
      viewer_id: '',
      device_id: '',
      challenge_id: challenge.challenge_id,
      nonce: challenge.nonce,
      signature: signatureB64Url,
      public_key: { crv: 'P-256', ext: true, key_ops: ['verify'], kty: 'EC', x: jwk.x, y: jwk.y },
      client: clientObj,
      storage: {},
      attributes: { entropy: 'medium' }
    };

    const attestUrl = `${iframeOrigin}/api/videos/access/attest`;
    const attRes = await postWithRetry(() => axios.post(attestUrl, attestPayload, {
      headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json' }),
      timeout: 15000
    }), 2, 600);
    if (!attRes.data || !attRes.data.token) return null;

    const fingerprint = {
      token: attRes.data.token,
      viewer_id: attRes.data.viewer_id,
      device_id: attRes.data.device_id,
      confidence: attRes.data.confidence
    };

    // 5. Inicio del captcha (PoW +, si aplica, reto de imágenes)
    const captchaStartUrl = `${iframeOrigin}/api/videos/${id}/embed/captcha`;
    const captchaStartRes = await axios.post(captchaStartUrl, { fingerprint }, {
      headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json', 'X-Embed-Parent': embedParent }),
      timeout: 10000
    });
    const pow = captchaStartRes.data || {};
    if (!pow.pow_nonce || !pow.pow_token) return null;

    const hasPicture = pow.picture === true;
    const difficulty = hasPicture ? (pow.picture_difficulty || pow.pow_difficulty) : pow.pow_difficulty;
    const solution = solvePowCustom(pow.pow_nonce, difficulty);

    let captchaToken = null;
    if (hasPicture) {
      // 6a. Canjear el PoW por el reto de imágenes
      const imageRes = await axios.post(`${iframeOrigin}/api/videos/${id}/embed/captcha/image`, {
        pow_token: pow.pow_token,
        solution,
        fingerprint
      }, {
        headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json', 'X-Embed-Parent': embedParent }),
        timeout: 10000,
        validateStatus: () => true,
      });
      if (imageRes.status !== 200 || !imageRes.data || !imageRes.data.challenge_id) {
        console.warn(`[Filemoon] captcha/image ${imageRes.status} ${JSON.stringify(imageRes.data).slice(0, 160)}`);
        return null;
      }

      // 6b. Resolver los retos de imágenes (normalmente 2 aciertos seguidos)
      captchaToken = await solveImageCaptcha(iframeOrigin, iframeUrl, embedParent, id, fingerprint, imageRes.data);
    } else {
      // 6c. Algunos videos no piden imágenes: solo verificar el PoW
      const powVerifyRes = await axios.post(`${iframeOrigin}/api/videos/${id}/embed/captcha/verify`, {
        pow_token: pow.pow_token,
        solution,
        fingerprint
      }, {
        headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json', 'X-Embed-Parent': embedParent }),
        timeout: 10000
      });
      captchaToken = powVerifyRes.data && powVerifyRes.data.token;
    }

    if (!captchaToken) {
      console.warn('[Filemoon] No se obtuvo token de captcha');
      return null;
    }

    // 7. Playback (pass=native + token de captcha en cabecera)
    const playbackUrl = `${iframeOrigin}/api/videos/${id}/embed/playback?pass=native`;
    const pbRes = await axios.post(playbackUrl, { fingerprint }, {
      headers: commonHeaders(iframeUrl, { 'Content-Type': 'application/json', 'X-Embed-Parent': embedParent, 'X-Captcha-Token': captchaToken }),
      timeout: 15000
    });
    if (pbRes.data && pbRes.data.playback) {
      const decrypted = decryptPlayback(pbRes.data.playback);
      if (decrypted && decrypted.sources && decrypted.sources.length > 0) {
        const videoUrl = decrypted.sources[0].url;
        console.log(`[Filemoon] ✔ Enlace encontrado vía API Decryption`);
        return { videoUrl, type: 'm3u8' };
      }
    }
  } catch (err) {
    console.warn(`[Filemoon] Fallo en API Playback: ${err.message}`);
    if (err.response) console.warn('[Filemoon] status', err.response.status, (typeof err.response.data === 'string' ? err.response.data.slice(0,200) : JSON.stringify(err.response.data).slice(0,200)));
  }
  return null;
}

async function extractViaHtml(embedUrl, origin) {
  console.log(`[Filemoon] Intentando Scraping HTML: ${embedUrl}`);

  const pageRes = await fetchWithRetry(embedUrl, {
    referer: 'https://www.google.com/',
    origin,
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });

  const html = pageRes.data;

  let match = html.match(/file\s*:\s*["'](https?:\/\/[^"']+\.m3u8[^"']*)/i);
  if (!match) match = html.match(/["'](https?:\/\/[^"']+\.m3u8[^"']*)/i);

  if (match) {
    console.log(`[Filemoon] ✔ m3u8 encontrado vía HTML`);
    return { videoUrl: match[1], type: 'm3u8' };
  }

  match = html.match(/file\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)/i);
  if (match) {
    console.log(`[Filemoon] ✔ mp4 encontrado vía HTML`);
    return { videoUrl: match[1], type: 'mp4' };
  }

  return null;
}

const FILEMOON_MIRRORS = ['https://bysevepoin.com', 'https://bysezoxexe.com', 'https://bysedikamoum.com'];

async function extract(url) {
  const { embedUrl, id, origin } = normalizeUrl(url);
  const origins = [...new Set([origin, ...FILEMOON_MIRRORS])];
  let lastErr = null;
  for (const testOrigin of origins) {
    // El ID de Filemoon se comparte entre espejos: si el dominio original
    // bloquea el acceso (p. ej. byse.sx "access blocked on this domain"),
    // el mismo video sigue disponible en bysevepoin.com / bysezoxexe.com.
    try {
      const apiResult = await extractViaApi(id, testOrigin);
      if (apiResult) return { ...apiResult, referer: testOrigin };

      const testEmbed = `${testOrigin}/e/${id}`;
      const htmlResult = await extractViaHtml(testEmbed, testOrigin);
      if (htmlResult) return { ...htmlResult, referer: testOrigin };
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(`No se pudo extraer el enlace de Filemoon (${lastErr?.message || 'ambas estrategias fallaron'}).`);
}

module.exports = { extract };
