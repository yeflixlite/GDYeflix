/**
 * ============================================================
 *  services/vidhide.js
 *  Extrae el enlace HLS de VidHide (espejos clásicos) y de
 *  VidHigh (vidhigh-player.com, vidhigh-embed.com,
 *  vidhigh-stream.com), el reproductor nuevo de VidHide.
 * ============================================================
 */

'use strict';

const crypto             = require('crypto');
const cheerio            = require('cheerio');
const { fetchWithRetry } = require('../utils/axiosClient');
const https = require('https');
const http = require('http');

// Keep-alive agents para conexiones rápidas a espejos
const httpsAgent = new https.Agent({ keepAlive: true });
const httpAgent = new http.Agent({ keepAlive: true });

// Caché en memoria para evitar volver a extraer URLs resolubles
const extractionCache = new Map();
// TTL de caché: 15 minutos (los tokens de los CDN caducan con el tiempo
// y los tokens ligados a IP del servidor se invalidan si la IP rota en Vercel)
const CACHE_TTL = 1000 * 60 * 15;

const VIDHIGH_HOSTS = [
    'vidhigh-player.com',
    'vidhigh-embed.com',
    'vidhigh-stream.com',
];

function isVidHighUrl(rawUrl) {
    try {
        const h = new URL(rawUrl).hostname.toLowerCase();
        return /vidhigh-(?:player|embed|stream)\./i.test(h) || VIDHIGH_HOSTS.includes(h);
    } catch {
        return /vidhigh-(?:player|embed|stream)\./i.test(String(rawUrl || ''));
    }
}

// ── VidHigh: clave/IV derivados del día UTC y del hostname ───────────────
function vhKeyHex() {
    // Codepoints de 𝕊𝔼𝕮𝚁𝔼𝚃𝓚𝓔𝓨𝟙𝟚𝟛 en hex + día UTC en hex, recortado a 32 hex.
    const cps = [0x1d54a, 0x1d53c, 0x1d56e, 0x1d681, 0x1d53c, 0x1d683, 0x1d4da, 0x1d4d4, 0x1d4e8, 0x1d7d9, 0x1d7da, 0x1d7db];
    let s = '';
    for (const cp of cps) s += cp.toString(16);
    s = (s + Math.floor(Date.now() / 86400000).toString(16)).slice(0, 32);
    return s.padEnd(32, '0');
}

function vhIvHex(host) {
    // Codepoints de 🔐🗝️🔑🚪🛡️⚡ en hex + hex(hostname), recortado/rellenado a 32 hex.
    const cps = [0x1f510, 0x1f5dd, 0x1f511, 0x1f6aa, 0x1f6e1, 0x26a1];
    let s = '';
    for (const cp of cps) s += cp.toString(16);
    const h = String(host || '').toLowerCase();
    for (let i = 0; i < h.length; i++) s += h.charCodeAt(i).toString(16).padStart(2, '0');
    return s.length > 32 ? s.slice(0, 32) : s.padEnd(32, '0');
}

function vhEncrypt(slug, host) {
    const cipher = crypto.createCipheriv(
        'aes-128-cbc',
        Buffer.from(vhKeyHex(), 'hex'),
        Buffer.from(vhIvHex(host), 'hex')
    );
    return Buffer.concat([cipher.update(String(slug), 'utf8'), cipher.final()]).toString('hex');
}

function vhDecrypt(hex, host) {
    const decipher = crypto.createDecipheriv(
        'aes-128-cbc',
        Buffer.from(vhKeyHex(), 'hex'),
        Buffer.from(vhIvHex(host), 'hex')
    );
    return Buffer.concat([
        decipher.update(Buffer.from(String(hex).trim(), 'hex')),
        decipher.final(),
    ]).toString('utf8');
}

function vhSlug(rawUrl) {
    try {
        const u = new URL(rawUrl);
        const segs = u.pathname.split('/').filter(Boolean);
        if (!segs.length) return '';
        let s = segs[segs.length - 1];
        try { s = decodeURIComponent(s); } catch {}
        return /^[A-Za-z0-9_-]{4,32}$/.test(s) ? s : '';
    } catch {
        return '';
    }
}

function isHlsUrl(url) {
    return /\.m3u8/i.test(url) || /\.txt(\?|$)/i.test(url) || /\/hls\//i.test(url) || /playlist/i.test(url);
}

function guessType(url) {
    return isHlsUrl(url) ? 'm3u8' : 'mp4';
}

async function extractVidHigh(rawUrl, forceFresh = false) {
    const slug = vhSlug(rawUrl);
    if (!slug) throw new Error('VidHigh: no se pudo obtener el slug del enlace.');

    let inputHost = '';
    try { inputHost = new URL(rawUrl).hostname.toLowerCase(); } catch {}
    const hosts = [...new Set([inputHost, ...VIDHIGH_HOSTS].filter(Boolean))];

    const cacheKey = 'vidhigh:' + slug;
    const cached = extractionCache.get(cacheKey);
    if (!forceFresh && cached && Date.now() - cached.timestamp < CACHE_TTL) {
        console.log(`[VidHide/VidHigh] ⚡ Resultado obtenido de CACHE para slug: ${slug}`);
        return cached.result;
    }

    console.log(`[VidHide/VidHigh] 🔍 Resolviendo slug ${slug}...`);

    for (const h of hosts) {
        const origin = `https://${h}`;
        const pageUrl = `${origin}/${slug}`;
        let tracking = '';
        try {
            const c = vhEncrypt(slug, h);
            const trackUrl = `${origin}/api/stream/tracking?c=${c}&transport=body`;
            const res = await fetchWithRetry(trackUrl, {
                referer: pageUrl,
                origin,
                headers: {
                    Accept: 'application/json, text/plain, */*',
                    Referer: pageUrl,
                    Origin: origin,
                },
                timeout: 8000,
                httpsAgent,
                httpAgent,
            }, 1);
            tracking = res.headers?.['x-tracking']
                || res.headers?.['X-Tracking']
                || (res.data && typeof res.data === 'object' ? (res.data.tracking || '') : '');
        } catch {
            continue;
        }
        if (!tracking) continue;

        let stream = null;
        try {
            const plain = vhDecrypt(tracking, h);
            const json = JSON.parse(plain);
            stream = json && (json.stream || json);
        } catch {
            continue;
        }
        if (!stream || typeof stream !== 'object') continue;

        const candidates = [stream.hls, stream.tiktok, stream.tiktok_alt, stream.direct]
            .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
            .filter((u, i, arr) => arr.indexOf(u) === i);
        if (!candidates.length) continue;

        const referer = `${origin}/`;
        for (const videoUrl of candidates) {
            try {
                const verify = await fetchWithRetry(videoUrl, {
                    referer,
                    timeout: 6000,
                    httpsAgent,
                    httpAgent,
                }, 1);
                const body = String(verify.data || '');
                if (!body.includes('#EXTM3U')) continue;
                const type = /\.m3u8|\/hls\/|mpegurl|master|playlist/i.test(videoUrl) ? 'm3u8' : guessType(videoUrl);
                const result = {
                    videoUrl,
                    type,
                    referer,
                    masterBody: body.includes('#EXT-X-STREAM-INF') || body.includes('#EXT-X-MEDIA') ? body : undefined,
                };
                extractionCache.set(cacheKey, { timestamp: Date.now(), result });
                console.log(`[VidHide/VidHigh] ✅ Stream validado en ${h}`);
                return result;
            } catch {
                // probar el siguiente CDN de la misma respuesta
            }
        }
    }

    const err = new Error(`Los servidores de video de VidHigh para este enlace no responden en este momento (${slug}).`);
    err.cdnDown = true;
    throw err;
}

function normalizeUrl(rawUrl) {
    const u = new URL(rawUrl);

    // Buscar el ID del video en rutas comunes: /v/ID, /e/ID, /embed/ID
    const match = u.pathname.match(/\/(?:v|e|embed)\/([a-zA-Z0-9_-]+)/);
    if (match) {
        let id = match[1];
        // Compatibilidad con enlaces antiguos que traían un carácter extra al final.
        // Los IDs nuevos (slugs de VidHigh) pueden incluir guiones y no se recortan.
        if (!id.includes('-') && id.length > 12) id = id.substring(0, 12);
        return `${u.origin}/v/${id}${u.search}`;
    }

    // Fallback: Si no hay ruta conocida, asumimos que el último segmento es el ID
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length) {
        let id = segments.pop();
        if (!id.includes('-') && id.length > 12) id = id.substring(0, 12);
        return `${u.origin}/v/${id}${u.search}`;
    }

    return rawUrl;
}

function tryDecodeEval(js) {
    const atobMatch = js.match(/atob\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)/g);
    if (!atobMatch) return null;
    for (const expr of atobMatch) {
        try {
            const b64 = expr.match(/['"]([A-Za-z0-9+/=]+)['"]/)[1];
            const decoded = Buffer.from(b64, 'base64').toString('utf-8');
            const urlMatch = decoded.match(/https?:\/\/[^\s"'<>]+(?:\.m3u8|master\.txt|playlist\.txt|\/hls\/)[^\s"'<>]*/i);
            if (urlMatch) return urlMatch[0];
        } catch { }
    }
    return null;
}

function unpackCandidates(js, baseOrigin) {
    // Unpacker para p,a,c,k,e,d que extrae todas las fuentes disponibles (hls4, hls2)
    if (!js.includes('p,a,c,k,e,d')) return null;
    try {
        const pMatch = js.match(/}\s*\(\s*'([\s\S]+?)',\s*(\d+),\s*(\d+),\s*'([\s\S]+?)'\.split\('\|'\)\)\)/);
        if (pMatch) {
            let p = pMatch[1];
            const a = parseInt(pMatch[2]);
            let c = parseInt(pMatch[3]);
            const k = pMatch[4].split('|');

            const eFunc = (n) => (n < a ? '' : eFunc(parseInt(n / a))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));

            while (c--) {
                if (k[c]) p = p.replace(new RegExp('\\b' + eFunc(c) + '\\b', 'g'), k[c]);
            }

            const relStreamMatch = p.match(/["'](\/stream\/[^"'\\]+\.m3u8[^"'\\]*)["']/i);
            const hls4 = (relStreamMatch && baseOrigin) ? (baseOrigin + relStreamMatch[1]) : null;

            const urlMatch = p.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/i);
            const hls2 = urlMatch ? urlMatch[0] : null;

            if (hls4 || hls2) return { hls4, hls2 };
        }
    } catch(e) {}
    return null;
}

function extractScripts(html) {
    const $ = cheerio.load(html);
    const parts = [];
    $('script').each((_, el) => {
        const src = $(el).attr('src');
        if (!src) parts.push($(el).html() || '');
    });
    return parts.join('\n');
}

async function extract(url, forceFresh = false) {
    const raw = String(url || '').trim();
    if (!raw) throw new Error('URL de VidHide vacía.');
    if (isVidHighUrl(raw)) return extractVidHigh(raw, forceFresh);

    const embedUrl = normalizeUrl(raw);
    const u        = new URL(embedUrl);
    const origin   = u.origin;
    const host     = u.hostname;
    const search   = u.search;
    const id       = u.pathname.split('/').filter(Boolean).pop();

    // CACHE CHECK
    const cacheKey = id + search;
    const cached = extractionCache.get(cacheKey);
    if (!forceFresh && cached && Date.now() - cached.timestamp < CACHE_TTL) {
        console.log(`[VidHide] ⚡ Resultado obtenido de CACHE en memoria para ID: ${id}`);
        return cached.result;
    }

    // Espejos limpios y activos de VidHide (se eliminaron vsharea.com y vidhide.com por estar caídos)
    const CLEAN_MIRRORS = [
        'morencius.com',
        'minochinos.com',
        'callistanise.com'
    ];

    let hostsToTry = [host, ...CLEAN_MIRRORS];
    let uniqueHosts = [...new Set(hostsToTry)];

    console.log(`[VidHide] 🔍 Iniciando búsqueda rápida concurrente (Race) en espejos...`);

    const fetchPromises = uniqueHosts.map(async (testHost) => {
        const testUrl = `https://${testHost}/v/${id}${search}`;

        let response = await fetchWithRetry(testUrl, {
            referer : 'https://google.com/',
            origin: `https://${testHost}`,
            timeout: 5000,
            httpsAgent,
            httpAgent
        }, 1);

        let testHtml = response.data;

        // Bypass de cookies (shell de carga o redirección)
        if (testHtml.length < 2000 && (testHtml.includes('Page is loading') || testHtml.includes('Redirecting'))) {
            const cookies = response.headers['set-cookie'];
            response = await fetchWithRetry(testUrl, {
                referer: testUrl,
                origin: `https://${testHost}`,
                headers: { 'Cookie': cookies ? cookies.join('; ') : '' },
                timeout: 5000,
                httpsAgent,
                httpAgent
            }, 1);
            testHtml = response.data;
        }

        // Si el espejo redirige al reproductor nuevo VidHigh, resolverlo directamente.
        const finalUrl = response.request?.res?.responseUrl || testUrl;
        if (isVidHighUrl(finalUrl)) {
            try {
                const vh = await extractVidHigh(finalUrl, true);
                return { directResult: vh };
            } catch { /* seguir con HTML clásico */ }
        }

        // Verificamos si es un HTML válido
        if ((testHtml.includes('setup({') || testHtml.includes('eval(function') || testHtml.includes('sources:[')) && !testHtml.includes('Just a moment...')) {
            return {
                html: testHtml,
                finalOrigin: `https://${testHost}`,
                finalEmbedUrl: testUrl,
                host: testHost
            };
        }
        throw new Error(`HTML no válido en espejo ${testHost}`);
    });

    let html = '';
    let finalOrigin = '';
    let finalEmbedUrl = '';

    try {
        const fastestResult = await Promise.any(fetchPromises);
        if (fastestResult.directResult) {
            extractionCache.set(cacheKey, { timestamp: Date.now(), result: fastestResult.directResult });
            return fastestResult.directResult;
        }
        html = fastestResult.html;
        finalOrigin = fastestResult.finalOrigin;
        finalEmbedUrl = fastestResult.finalEmbedUrl;
        console.log(`[VidHide] ✅ ¡ÉXITO HTTP! Host más rápido: ${fastestResult.host}`);
    } catch (err) {
        throw new Error(`Bloqueo total en VidHide (${host}). Los espejos no respondieron con contenido válido.`);
    }

    const scripts = extractScripts(html);
    console.log(`[VidHide/${host}] 📄 HTML obtenido (${html.length} bytes)`);

    let m = scripts.match(/\.setup\s*\(\s*\{[^}]*?sources\s*:\s*\[\s*\{[^}]*?file\s*:\s*["']([^"']+)["']/is);
    if (m && m[1].startsWith('http')) {
        const result = { videoUrl: addTokens(m[1], search), type: guessType(m[1]), referer: finalOrigin };
        extractionCache.set(cacheKey, { timestamp: Date.now(), result });
        return result;
    }

    const filePatterns = [
        /file\s*:\s*["'](https?:\/\/[^"']*\.m3u8[^"']*)/i,
        /file\s*:\s*["'](https?:\/\/[^"']*master\.txt[^"']*)/i,
        /file\s*:\s*["'](https?:\/\/[^"']*playlist\.txt[^"']*)/i,
        /file\s*:\s*["'](https?:\/\/[^"']*\/hls\/[^"']+)/i,
        /file\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)/i,
    ];

    for (const pat of filePatterns) {
        m = scripts.match(pat) || html.match(pat);
        if (m && m[1]) {
            const result = { videoUrl: addTokens(m[1], search), type: guessType(m[1]), referer: finalOrigin };
            extractionCache.set(cacheKey, { timestamp: Date.now(), result });
            return result;
        }
    }

    const evalDecoded = tryDecodeEval(scripts);
    if (evalDecoded) {
        const result = { videoUrl: addTokens(evalDecoded, search), type: guessType(evalDecoded), referer: finalOrigin };
        extractionCache.set(cacheKey, { timestamp: Date.now(), result });
        return result;
    }

    // Validar en paralelo hls4 (/stream/ del espejo: rápido y sin consumo de banda en Vercel)
    // y hls2 (acek-cdn.com: respaldo cuando /stream/ devuelve 504/timeout).
    // Si hls2 apunta a un subdominio acek-cdn lento/caído, probamos también el nodo sano
    // conocido (o5czhgnohwluyzcb.acek-cdn.com) con los mismos tokens.
    const packed = unpackCandidates(scripts, finalOrigin);
    if (packed) {
        const candidates = [];
        if (packed.hls4) candidates.push({ key: 'hls4', url: packed.hls4, timeout: 3000 });
        if (packed.hls2) {
            candidates.push({ key: 'hls2', url: packed.hls2, timeout: 3500 });
            if (/acek-cdn\.com/i.test(packed.hls2) && !/o5czhgnohwluyzcb\.acek-cdn\.com/i.test(packed.hls2)) {
                const healthyUrl = packed.hls2.replace(/https?:\/\/[^.]+\.acek-cdn\.com/i, 'https://o5czhgnohwluyzcb.acek-cdn.com');
                candidates.push({ key: 'hls2_fallback', url: healthyUrl, timeout: 3500 });
            }
        }

        const probes = await Promise.allSettled(
            candidates.map(async ({ key, url: candUrl, timeout: candTimeout }) => {
                const probe = await fetchWithRetry(candUrl, {
                    referer: finalOrigin,
                    origin: finalOrigin,
                    timeout: candTimeout,
                    httpsAgent,
                    httpAgent
                }, 1);
                const body = String(probe.data || '');
                if (!body.includes('#EXTM3U')) {
                    throw new Error(`sin #EXTM3U (status=${probe.status})`);
                }
                return { key, url: candUrl, body };
            })
        );

        const hls4Hit     = probes.find(r => r.status === 'fulfilled' && r.value.key === 'hls4');
        const hls2Hit     = probes.find(r => r.status === 'fulfilled' && r.value.key === 'hls2');
        const anyHit      = hls4Hit || hls2Hit || probes.find(r => r.status === 'fulfilled');

        if (anyHit) {
            const chosen = anyHit.value;
            console.log(`[VidHide/${host}] ✅ Fuente validada (${chosen.key}) → ${chosen.url.substring(0, 75)}`);
            const result = { videoUrl: chosen.url, type: guessType(chosen.url), referer: finalOrigin, masterBody: chosen.body };
            extractionCache.set(cacheKey, { timestamp: Date.now(), result });
            return result;
        }

        probes.forEach((r, idx) => {
            const key = candidates[idx].key;
            const reason = r.reason ? (r.reason.message || r.reason.code) : 'desconocido';
            console.log(`[VidHide/${host}] ⏭️ ${key} falló validación: ${reason}`);
        });

        const cdnErr = new Error(`Los servidores de video de VidHide para este enlace no responden en este momento (${host}).`);
        cdnErr.cdnDown = true;
        throw cdnErr;
    }

    m = scripts.match(/sources\s*:\s*\[\s*\{[^[\]]*?file\s*:\s*["'](https?:\/\/[^"']+)/is);
    if (m && m[1]) {
        const result = { videoUrl: addTokens(m[1], search), type: guessType(m[1]), referer: finalOrigin };
        extractionCache.set(cacheKey, { timestamp: Date.now(), result });
        return result;
    }

    const hlsInHtml = html.match(/https?:\/\/[^\s"'<>]*(?:\/hls\/|master\.txt|playlist\.txt)[^\s"'<>]*/i);
    if (hlsInHtml) {
        const result = { videoUrl: addTokens(hlsInHtml[0], search), type: 'm3u8', referer: finalOrigin };
        extractionCache.set(cacheKey, { timestamp: Date.now(), result });
        return result;
    }

    const anyM3u8 = html.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i);
    if (anyM3u8) {
        const result = { videoUrl: addTokens(anyM3u8[0], search), type: 'm3u8', referer: finalOrigin };
        extractionCache.set(cacheKey, { timestamp: Date.now(), result });
        return result;
    }

    throw new Error(`No se pudo extraer el enlace de video de VidHide (${host}).`);
}

function addTokens(videoUrl, search) {
    if (search && !videoUrl.includes('t=')) {
        return videoUrl + (videoUrl.includes('?') ? '&' : '?') + search.substring(1);
    }
    return videoUrl;
}

// Invalidar caché de un ID específico o toda la caché (para hot-swap)
function _clearCache(id) {
    if (id) {
        for (const key of extractionCache.keys()) {
            if (key.includes(id)) extractionCache.delete(key);
        }
    } else {
        extractionCache.clear();
    }
}

module.exports = { extract, _clearCache };
