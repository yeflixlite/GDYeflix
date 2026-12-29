/**
 * ============================================================
 *  services/vidara.js
 *  Extrae el enlace HLS de Vidara (vidara.to, vidaraa.cc y
 *  espejos dinámicos). Usa POST /api/stream con el filecode.
 * ============================================================
 */

'use strict';

const axios   = require('axios');
const https   = require('https');
const http    = require('http');

const httpsAgent = new https.Agent({ keepAlive: true });
const httpAgent = new http.Agent({ keepAlive: true });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const extractionCache = new Map();
const CACHE_TTL = 1000 * 60 * 15;

const BASE_HOSTS = ['vidara.to', 'vidaraa.cc'];

function parseEmbed(rawUrl) {
    let u;
    try {
        u = new URL(String(rawUrl || '').trim());
    } catch {
        throw new Error('Enlace de Vidara inválido.');
    }
    const segs = u.pathname.split('/').filter(Boolean);
    let id = segs.pop() || '';
    // Si la ruta es /e/ID o /v/ID, el último segmento ya es el ID.
    try { id = decodeURIComponent(id); } catch {}
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
        throw new Error('No se pudo obtener el ID de Vidara.');
    }
    return {
        id,
        origin: u.origin,
        hostname: u.hostname.toLowerCase(),
        embedUrl: `${u.origin}/e/${id}`,
    };
}

function extractMirrorsFromHtml(html) {
    const hosts = [];
    const text = String(html || '');
    const patterns = [
        /(?:var\s+|const\s+|let\s+)?MIRROR\s*[:=]\s*["']([^"']+)["']/gi,
        /["']mirror["']\s*:\s*["']([^"']+)["']/gi,
        /https?:\/\/([a-z0-9.-]*vidara[a-z0-9.-]*)\//gi,
    ];
    for (const re of patterns) {
        let m;
        while ((m = re.exec(text)) !== null) {
            let h = String(m[1] || '').trim().toLowerCase();
            h = h.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
            if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h) && !hosts.includes(h)) hosts.push(h);
        }
    }
    return hosts;
}

function jsonFromResponse(data) {
    if (!data) return null;
    if (typeof data === 'object') return data;
    try { return JSON.parse(String(data)); } catch { return null; }
}

async function verifyPlaylist(url, referer) {
    const res = await axios.get(url, {
        headers: {
            'User-Agent': UA,
            Accept: '*/*',
            Referer: referer,
        },
        timeout: 7000,
        validateStatus: () => true,
        maxRedirects: 5,
        httpsAgent,
        httpAgent,
    });
    const body = String(res.data || '');
    return res.status >= 200 && res.status < 400 && body.includes('#EXTM3U');
}

async function extract(rawUrl, forceFresh = false) {
    const { id, origin: inputOrigin, hostname: inputHost, embedUrl } = parseEmbed(rawUrl);

    const cacheKey = `vidara:${inputHost}:${id}`;
    const cached = extractionCache.get(cacheKey);
    if (!forceFresh && cached && Date.now() - cached.timestamp < CACHE_TTL) {
        console.log(`[Vidara] ⚡ Resultado obtenido de CACHE para ID: ${id}`);
        return cached.result;
    }

    const origins = [`https://${inputHost}`];
    // La página del embed puede indicar un espejo activo (MIRROR).
    try {
        const page = await axios.get(embedUrl, {
            headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' },
            timeout: 7000,
            validateStatus: () => true,
            maxRedirects: 5,
            httpsAgent,
            httpAgent,
        });
        for (const h of extractMirrorsFromHtml(page.data)) {
            const o = `https://${h}`;
            if (!origins.includes(o)) origins.push(o);
        }
    } catch { /* seguimos con los orígenes conocidos */ }
    for (const h of BASE_HOSTS) {
        const o = `https://${h}`;
        if (!origins.includes(o)) origins.push(o);
    }

    console.log(`[Vidara] 🔍 Resolviendo ID ${id} en ${origins.map(o => o.replace('https://', '')).join(', ')}`);

    for (const origin of origins) {
        const referers = [`${origin}/`, `${origin}/e/${id}`, 'https://vidara.to/'];
        const uniqueRefs = [...new Set(referers)];
        for (const ref of uniqueRefs) {
            let json = null;
            try {
                const res = await axios.post(`${origin}/api/stream`, {
                    filecode: id,
                    device: 'web',
                    codecs: {},
                }, {
                    headers: {
                        'User-Agent': UA,
                        Accept: 'application/json, text/plain, */*',
                        'Content-Type': 'application/json',
                        Origin: origin,
                        Referer: ref,
                    },
                    timeout: 8000,
                    validateStatus: () => true,
                    maxRedirects: 5,
                    httpsAgent,
                    httpAgent,
                });
                if (res.status < 200 || res.status >= 300) continue;
                json = jsonFromResponse(res.data);
            } catch {
                continue;
            }
            if (!json) continue;

            const rawUrls = [
                json.streaming_url,
                json.streamingUrl,
                json.url,
                json.stream,
                json.data?.streaming_url,
                json.data?.url,
            ].filter((v) => typeof v === 'string' && /^https?:\/\//i.test(v))
             .filter((v, i, arr) => arr.indexOf(v) === i);

            for (const videoUrl of rawUrls) {
                try {
                    if (!(await verifyPlaylist(videoUrl, `${origin}/`))) continue;
                    const result = {
                        videoUrl,
                        type: 'm3u8',
                        referer: `${origin}/`,
                    };
                    extractionCache.set(cacheKey, { timestamp: Date.now(), result });
                    console.log(`[Vidara] ✅ Stream validado en ${origin.replace('https://', '')}`);
                    return result;
                } catch { /* probar siguiente URL */ }
            }
        }
    }

    const err = new Error(`Los servidores de video de Vidara para este enlace no responden en este momento (${id}).`);
    err.cdnDown = true;
    throw err;
}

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
