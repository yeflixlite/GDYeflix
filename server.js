/**
 * ============================================================
 *  VIDEO PROXY SERVER  –  server.js
 *  Punto de entrada principal del servidor Express
 *  100% gratuito · Node.js + Express + Axios
 * ============================================================
 */

'use strict';

const express = require('express');
const cors    = require('cors');
const path    = require('path');

const { embedHandler } = require('./controllers/embedController');
const { embedGuard } = require('./utils/accessGuard');
const { proxyMetricsMiddleware, metricsRouter } = require('./utils/metrics');

const app  = express();
const PORT = process.env.PORT || 3000;

// Configurar confianza en el proxy para Render/HTTPS
app.set('trust proxy', true);

// ── CORS ──────────────────────────────────────────────────────
// Solo los dominios de Yeflix y los propios proxies pueden consumir la API
// desde un navegador. Antes era '*': cualquier web podía incrustar el proxy
// y gastar el ancho de banda. Las peticiones sin Origin (servidor, curl,
// mismo origen) siguen pasando.
function originAllowed(origin) {
  const extra = String(process.env.PROXY_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean);

  let host = '';
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }

  if (extra.includes(origin.toLowerCase())) return true;
  return (
    host === 'yeflix.bond' || host.endsWith('.yeflix.bond') ||
    host.endsWith('.lovestoblog.com') ||
    host.endsWith('.vercel.app')
  );
}

app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    return cb(null, originAllowed(origin));
  },
  methods: ['GET', 'HEAD', 'OPTIONS'],
  optionsSuccessStatus: 204,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Medición pasiva: bytes/tiempo reales de cada respuesta de /proxy.
// No altera cuerpos ni cabeceras; solo observa.
app.use(proxyMetricsMiddleware);

// Sirve el frontend estático desde /public
app.use(express.static(path.join(__dirname, 'public')));

// ── Rutas de la API ───────────────────────────────────────────
app.use('/play',  require('./routes/play'));
app.use('/p',     require('./routes/playback'));   // enlaces opacos de reproducción
app.use('/proxy', require('./routes/proxy'));      // forma antigua (desactivada por defecto)
app.use('/metrics', metricsRouter());
app.use('/extract', require('./routes/extract'));
app.use('/fetch', require('./routes/fetch'));   // Proxy HTML ligero para PelisJuanita
app.use('/api/tv', require('./routes/tv')); // Nueva ruta para TV

// Servir reproductor dedicado para TV (live.html)
app.get('/live', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'live.html'));
});

// Ruta para compartir/embedear: /v?url=...
// Protegida: solo se abre si la petición viene de Yeflix (o del propio proxy).
app.get('/v', embedGuard, embedHandler);

// ── Ruta raíz  ────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Manejador de errores global ───────────────────────────────
app.use((err, req, res, _next) => {
  console.error('[ERROR]', err.message || err);
  if (res.headersSent) return; 
  res.status(500).json({ 
    ok: false,
    error: err.message || 'Error interno del servidor' 
  });
});

// ── Inicio ────────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'production') {
  app.listen(PORT, () => {
    console.log(`\n🚀  Server Proxy corriendo en http://localhost:${PORT}`);
    console.log(`📺  Abre el reproductor en  http://localhost:${PORT}/\n`);
  });
}

module.exports = app;
