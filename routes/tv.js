/**
 * ============================================================
 *  routes/tv.js
 *  Rutas para extracción de TV en vivo
 * ============================================================
 */

'use strict';

const express = require('express');
const router = express.Router();
const { playbackPath, newSessionId } = require('../utils/playbackToken');

// Mapa de servicios de TV (Lazy Loading)
const TV_SERVICES = {
    'espn2': () => require('../services/envivos/espn2'),
    'tudn' : () => require('../services/envivos/tudn'),
    'tycsports' : () => require('../services/envivos/tycsports'),
    'telemundo' : () => require('../services/envivos/telemundo'),
    'fox2' : () => require('../services/envivos/fox2')
};

/**
 * GET /api/tv/extract?id=<channelId>
 */
router.get('/extract', async (req, res) => {
    const { id } = req.query;

    if (!id || !TV_SERVICES[id]) {
        return res.status(404).json({ error: 'Canal no encontrado o no soportado.' });
    }

    try {
        console.log(`[TV API] Petición para canal: ${id}`);
        const service = TV_SERVICES[id]();
        const result = await service.extract();

        // Enlace de reproducción: URL real y referer viajan cifrados en el token
        const proxyUrl = playbackPath({
            u: result.videoUrl,
            r: result.referer || '',
            p: id,
            s: newSessionId(),
        });

        // ── Modo directo con fallback ─────────────────────────────
        // El CDN de TV (ftlly) responde Access-Control-Allow-Origin: * → el
        // navegador puede pedir master y segmentos al origen y Vercel deja de
        // facturar el vídeo. Algunos tokens están atados a la IP que los pidió,
        // así que el reproductor intenta el directo y cae a /proxy en ~4s si el
        // manifest no carga. DASH/DRM e iframes quedan intactos.
        const isHls = (result.type || 'm3u8') === 'm3u8';
        const tryDirect =
            isHls &&
            !result.drm &&
            /^https?:\/\//i.test(result.videoUrl || '');

        res.json({
            videoUrl: result.videoUrl,
            proxyUrl: proxyUrl,
            directUrl: tryDirect ? result.videoUrl : null,
            tryDirect: tryDirect,
            type: result.type,
            provider: id,
            drm: result.drm || null
        });

    } catch (err) {
        console.error('[TV API Error]', err.message);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
