---
title: Yeflix Proxy
emoji: 📺
colorFrom: red
colorTo: gray
sdk: docker
pinned: false
---

# 🌐 Video Streaming Proxy (HGCloud & StreamWish)

Servidor proxy robusto desarrollado en Node.js para extraer y reproducir videos de proveedores protegidos (HGCloud, StreamWish, Doodstream, etc.) sin restricciones de CORS y con soporte para múltiples idiomas y calidades.

## 🚀 Características
- **Extracción Inteligente**: Sistema dual (HTTP + Puppeteer) para saltar protecciones de JavaScript.
- **Multi-Idioma**: Soporte completo para elegir pistas de audio (Español, Inglés, etc.).
- **Selector de Calidad**: Permite cambiar entre 1080p, 720p, 480p o modo Automático.
- **Filtro Anti-Trabas**: Elimina anuncios y trackers que bloquean la reproducción.
- **Embed Ready**: Genera enlaces listos para compartir o insertar en otras webs.

## 🔐 Enlaces de reproducción (seguridad)

El reproductor ya no pide `/proxy?url=https://cdn-real.com/...` (eso exponía la URL
del CDN, el referer y la cookie en devtools). Ahora pide **`/p/<token>`**, un blob
cifrado con AES-256-GCM que no se puede leer ni modificar sin la clave del servidor,
con caducidad y válido solo dentro del reproductor (Referer / Sec-Fetch-Site).

Variables de entorno recomendadas:

| Variable | Para qué |
|---|---|
| `PROXY_TOKEN_SECRET` | Clave con la que se firman los enlaces. **Defínela** en el panel del hosting. Sin ella se usa una clave de respaldo (estable por despliegue en Vercel, efímera por proceso en el resto) y se avisa por consola. |
| `PROXY_TOKEN_TTL_MINUTES` | Minutos que vive un enlace (por defecto `240`). |
| `PROXY_RATE_PER_SEC` / `PROXY_RATE_BURST` | Límite por IP en `/p` (por defecto `50`/s y ráfaga `150`). |
| `PROXY_ALLOWED_ORIGINS` | Dominios extra permitidos en CORS (separados por coma), además de `*.yeflix.bond`, `*.lovestoblog.com` y `*.vercel.app`. |
| `PROXY_ALLOWED_EMBED_HOSTS` | Hosts extra desde los que se permite incrustar el reproductor. |
| `PROXY_ALLOW_LEGACY=true` | Reactiva la forma antigua `/proxy?url=` (desactivada por defecto). |
| `EMBED_GUARD=off` | Desactiva el 403 de `/v`. El bloqueo está activo en cualquier host público (Vercel y VPS) y solo se salta en localhost. |

## 🔗 Cómo compartir videos
Para compartir un video con tus compañeros, usa el siguiente formato de URL:

`https://TU-DOMINIO.com/v?url=URL_DEL_VIDEO`

**Ejemplo:**
`https://TU-DOMINIO.com/v?url=https://hgcloud.to/e/yvapz6js5a01`

---
**Desarrollado para yeflix2025**
