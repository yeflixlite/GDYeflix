/**
 * ============================================================
 *  controllers/playController.js
 *  Orquesta la detección del proveedor y llama al servicio
 *  correcto para obtener el enlace real del video.
 *  JSON response endpoint.
 * ============================================================
 */

'use strict';

const { detectProvider }   = require('../utils/urlDetector');
const { tryExpandShortcut } = require('../utils/shortcut');
const { playbackPath, newSessionId } = require('../utils/playbackToken');

/** Mapa proveedor → servicio HTTP (Lazy loaded inside handler) */
let HTTP_SERVICE_MAP = null;

function getServiceMap() {
  if (HTTP_SERVICE_MAP) return HTTP_SERVICE_MAP;
  
  // Lazy require to avoid crashes on Vercel/Serverless
  HTTP_SERVICE_MAP = {
    streamwish  : require('../services/streamwish'),
    hgcloud     : require('../services/streamwish'),
    vidhide     : require('../services/vidhide'),
    vidara      : require('../services/vidara'),
    filemoon    : require('../services/filemoon'),
    voe         : require('../services/voe'),
    nupload     : require('../services/nupload'),
    vimeus      : require('../services/vimeus'),
  };
  return HTTP_SERVICE_MAP;
}

/** Mapa proveedor → servicio HTTP */
async function playHandler(req, res, next) {
  try {
    const { url, mode = 'auto' } = req.query;

    if (!url) {
      return res.status(400).json({ error: 'Parámetro "url" requerido.' });
    }

    let decodedUrl;
    try {
      decodedUrl = decodeURIComponent(url);
      new URL(decodedUrl);
    } catch {
      // Atajo "proveedor=ID" (ej. streamwish=abc123, vidhide=xyz789)
      const expanded = tryExpandShortcut(decodeURIComponent(url));
      if (!expanded) {
        return res.status(400).json({ error: 'La URL proporcionada no es válida.' });
      }
      decodedUrl = expanded;
    }

    const serviceMap = getServiceMap();
    const provider = detectProvider(decodedUrl);

    console.log(`\n[Play] Proveedor detectado: ${provider} → ${decodedUrl}`);

    let result = null;
    let method = null;

    // Lógica de extracción optimizada para VELOCIDAD
    if (mode === 'puppeteer') {
      const puppeteerExtractor = require('../services/puppeteerExtractor');
      result = await puppeteerExtractor.extract(decodedUrl);
      method = 'puppeteer';
    } else if (mode === 'http') {
      const service = serviceMap[provider];
      if (!service) throw new Error(`Proveedor HTTP no soportado: ${provider}`);
      result = await service.extract(decodedUrl);
      method = 'http';
    } else {
      // MODO AUTO: Siempre intenta HTTP primero (1s) antes de ir a Puppeteer (15s)
      try {
        const service = serviceMap[provider];
        if (!service) throw new Error(`Proveedor HTTP no soportado: ${provider}`);
        result = await service.extract(decodedUrl);
        method = 'http';
      } catch (err) {
        // Si el servicio ya usa Puppeteer por dentro o el CDN origen está caído, no desperdiciar 60s en Puppeteer
        if (provider === 'doodstream' || err.cdnDown) {
            throw new Error(err.cdnDown ? err.message : `Fallo en la extracción dedicada: ${err.message}`);
        }

        console.warn(`[Play] HTTP falló para ${provider}, intentando Puppeteer como fallback...`);
        try {
          const puppeteerExtractor = require('../services/puppeteerExtractor');
          result = await puppeteerExtractor.extract(decodedUrl);
          method = 'puppeteer';
        } catch (puppErr) {
          // Si falla el require de puppeteer (en Vercel por ejemplo)
          if (puppErr.message.includes('Cannot find module')) {
             throw new Error(`Fallo en HTTP: ${err.message}. Puppeteer no está disponible en este servidor.`);
          }
          throw new Error(`Fallo total. HTTP: ${err.message}. Puppeteer: ${puppErr.message}`);
        }
      }
    }

    // Si el extractor ya validó el master en su probe (StreamWish), lo guardamos
    // en memoria unos segundos para evitar un segundo fetch cuando el player pida /p/.
    if (result.masterBody) {
      require('./proxyController').setRawMasterCache(result.videoUrl, result.masterBody);
    }

    // Enlace de reproducción: los datos del origen (URL del CDN, referer,
    // cookie, embed) viajan CIFRADOS dentro del token, nunca como query string.
    const isHlsTxt        = /\.txt(\?|$)/i.test(result.videoUrl);
    const sid             = newSessionId();
    // streamwish/hgcloud/vidhide/filemoon: el proxy necesita saber el embed
    // original para poder re-extraer en caliente (hot-swap) si el CDN da
    // 403/404 a mitad del video (los edge.* de Filemoon rotan tokens por POP).
    const tokenFields = {
      u : result.videoUrl,
      r : result.referer || '',
      c : result.cookie  || '',
      b : (provider === 'streamwish' || provider === 'hgcloud' || provider === 'vidhide' || provider === 'vidara' || provider === 'vimeus' || provider === 'filemoon') ? decodedUrl : '',
      p : provider,
      f : isHlsTxt ? 1 : 0,
      s : sid,
    };
    if (result.xvsPlayback) tokenFields.x = result.xvsPlayback;
    // wrapLevel: cuando el servicio indica que el m3u8 es single-level (sin
    // #EXT-X-STREAM-INF) el proxy genera un master sintético con esa calidad.
    if (result.wrapLevel) tokenFields.w = result.wrapLevel;
    
    // ── Segmentos directos (StreamWish / HGCloud) ─────────────
    // Verificado desde un navegador real: premilkyway responde el master y los
    // segmentos con CORS abierto y el token NO está atado a la IP. El manifest
    // se sigue sirviendo por Vercel (validación + hot-swap), pero los .ts los
    // pide el navegador al CDN → Vercel solo factura el playlist (~KB).
    // Si un nodo bloqueara CORS, el reproductor cae a proxyUrlAll (todo proxeado).
    const directSegments =
      (provider === 'streamwish' || provider === 'hgcloud') &&
      result.type === 'm3u8' &&
      process.env.PROXY_SEGMENTS !== 'true';

    const proxyUrl = playbackPath(tokenFields);
    const proxyUrlAll = directSegments
      ? playbackPath({ ...tokenFields, d: 1 })
      : null;

    // ÓPTIMO DE BANDA: algunos CDNs permiten carga directa (CORS abierto, sin
    // IP-binding). El proxy sigue siendo el respaldo si el directo falla.
    //
    // VOE excluido (16/09/2026): CDN ligado a IP del servidor → 403/CORS directo.
    // StreamWish/HGCloud excluido (25/09/2026): misma razón.
    //
    // VidHide EXCLUIDO (28/11/2026): acek-cdn.com devuelve tokens ligados a la IP
    // del servidor en la extracción. El navegador (IP diferente) recibe 403 después
    // de que el token caduca o en nodos que validan IP. Además el CORS del CDN
    // acek-cdn.com es ACAO:* solo para URLs frescas con token correcto; una URL
    // caducada da 403 sin ACAO → el browser lo interpreta como CORS fail y muestra
    // el error en consola. TODO el tráfico VidHide pasa por /proxy (hot-swap incluido).
    //
    // Filemoon/Byse EXCLUIDO (30/12/2026): los CDN edge.* (vjvfkrvw.com,
    // w9tqjf3p.com, rrfzaqyu.com...) firman cada playlist/segmento con tokens
    // que rotan por extracción y por POP. En directo el navegador recibe 404
    // intermitentes (sin Access-Control-Allow-Origin → error CORS en consola)
    // y el HLS nativo de móvil se queda colgado sin disparar el fallback.
    // Todo el tráfico Filemoon pasa por /p, con hot-swap si un segmento falla.
    const directPlay = false;

    // ── FIN DE LÓGICA INLINE BYPASS (REMOVIDO POR CORS/RELATIVE_PATH ISSUES) ──

    return res.json({
      videoUrl : result.videoUrl,
      proxyUrl,
      proxyUrlAll,
      directPlay,
      directSegments,
      type     : result.type,
      provider,
      method,
    });

  } catch (err) {
    console.error('[Play Error]', err.message);
    res.status(500).json({ error: err.message });
  }
}

module.exports = { playHandler };
