/**
 * ============================================================
 *  controllers/embedController.js
 *  Reproductor embed estilo YouTube — rojo, con controles
 *  personalizados, menú de calidad e idioma tipo engranaje.
 * ============================================================
 */

'use strict';

async function embedHandler(req, res, next) {
  try {
    const { url } = req.query;

    if (!url) {
      return res.status(400).send('Error: Falta el parámetro ?url= en el embed.');
    }

    const html = `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Yeflix · Reproductor</title>
    <script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>
    <script>
        // Stub: el SDK de Cast llama a esta función cuando termina de cargar.
        window.__onGCastApiAvailable = function (isAvailable) { window.__castReady = isAvailable; };
    </script>
    <script src="https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1"></script>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link href="https://fonts.googleapis.com/css2?family=Roboto:wght@400;500;700&display=swap" rel="stylesheet">
    <style>
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        body, html {
            width: 100%; height: 100%;
            background: #000;
            font-family: 'Roboto', sans-serif;
            overflow: hidden;
            user-select: none;
            -webkit-user-select: none;
        }

        /* ── Contenedor principal ─────────────────────────── */
        #player-wrap {
            position: relative;
            width: 100%; height: 100%;
            background: #000;
            cursor: none;
        }
        #player-wrap.controls-visible { cursor: default; }

        video {
            width: 100%; height: 100%;
            display: block;
            background: #000;
        }

        /* ── Loader inicial estilo Yeflix ─────────────────── */
        #loader {
            position: absolute; inset: 0; z-index: 200;
            background: #000;
            display: flex; flex-direction: column;
            align-items: center; justify-content: center;
            transition: opacity 0.6s ease;
        }
        #loader.hidden { opacity: 0; pointer-events: none; }

        .yx-logo {
            font-family: 'Roboto', sans-serif;
            font-weight: 700;
            font-size: 48px;
            letter-spacing: 6px;
            color: #ff0000;
            text-transform: uppercase;
            margin-bottom: 36px;
            text-shadow: 0 0 40px rgba(255,0,0,0.4);
        }
        .yx-spinner-ring {
            width: 52px; height: 52px;
            border: 3px solid rgba(255,255,255,0.08);
            border-top-color: #ff0000;
            border-radius: 50%;
            animation: spin 0.9s linear infinite;
        }
        .yx-loader-text {
            margin-top: 18px;
            font-size: 13px;
            color: rgba(255,255,255,0.4);
            letter-spacing: 1px;
            font-weight: 400;
        }
        @keyframes spin { to { transform: rotate(360deg); } }

        /* ── Error ────────────────────────────────────────── */
        #error-view {
            position: absolute; inset: 0; z-index: 210;
            display: none; flex-direction: column;
            align-items: center; justify-content: center;
            background: #000; color: #fff; gap: 12px;
        }
        #error-view svg { color: #ff0000; }
        #error-view p { font-size: 15px; color: rgba(255,255,255,0.7); max-width: 320px; text-align: center; }

        /* ── Buffering overlay ────────────────────────────── */
        #buffering {
            position: absolute; inset: 0; z-index: 50;
            display: none; align-items: center; justify-content: center;
            pointer-events: none;
        }
        #buffering.visible { display: flex; }
        .buf-ring {
            width: 50px; height: 50px;
            border: 3px solid rgba(255,255,255,0.15);
            border-top-color: #ff0000;
            border-radius: 50%;
            animation: spin 0.8s linear infinite;
        }

        /* ── Gradiente inferior ───────────────────────────── */
        #controls-gradient {
            position: absolute; bottom: 0; left: 0; right: 0;
            height: 120px;
            background: linear-gradient(transparent, rgba(0,0,0,0.85));
            pointer-events: none;
            opacity: 0;
            transition: opacity 0.25s;
        }
        #player-wrap.controls-visible #controls-gradient { opacity: 1; }

        /* ── Barra de controles ───────────────────────────── */
        #controls {
            position: absolute; bottom: 0; left: 0; right: 0;
            padding: 0 max(12px, env(safe-area-inset-right)) 12px max(12px, env(safe-area-inset-left));
            display: flex; flex-direction: column; gap: 4px;
            opacity: 0;
            transition: opacity 0.25s;
            z-index: 100;
        }
        #player-wrap.controls-visible #controls { opacity: 1; }

        /* ── Barra de progreso ────────────────────────────── */
        #progress-area {
            position: relative;
            width: 100%;
            height: 16px;
            display: flex; align-items: center;
            cursor: pointer;
        }
        #progress-track {
            position: relative;
            width: 100%;
            height: 3px;
            background: rgba(255,255,255,0.25);
            border-radius: 2px;
            transition: height 0.15s ease;
            overflow: hidden;
        }
        #progress-area:hover #progress-track { height: 5px; }
        #progress-fill {
            height: 100%;
            background: #ff0000;
            border-radius: 2px;
            width: 0%;
            transition: width 0.1s linear;
            position: relative;
        }
        #progress-fill::after {
            content: '';
            position: absolute; right: -5px; top: 50%;
            transform: translateY(-50%) scale(0);
            width: 12px; height: 12px;
            background: #ff0000;
            border-radius: 50%;
            transition: transform 0.15s ease;
        }
        #progress-area:hover #progress-fill::after { transform: translateY(-50%) scale(1); }
        #progress-buffer {
            position: absolute; left: 0; top: 0;
            height: 100%;
            background: rgba(255,255,255,0.2);
            border-radius: 2px;
            width: 0%;
        }

        /* ── Fila de botones ──────────────────────────────── */
        #controls-row {
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .ctrl-btn {
            background: none; border: none;
            color: #fff; cursor: pointer;
            width: 36px; height: 36px;
            display: flex; align-items: center; justify-content: center;
            border-radius: 50%;
            transition: background 0.15s;
            flex-shrink: 0;
        }
        .ctrl-btn:hover { background: rgba(255,255,255,0.12); }
        .ctrl-btn svg { width: 22px; height: 22px; fill: currentColor; }
        
        @media (max-width: 480px) {
            .ctrl-btn { width: 32px; height: 32px; }
            .ctrl-btn svg { width: 20px; height: 20px; }
            #controls-row { gap: 2px; }
            #time-display { font-size: 11px; margin-left: 2px; margin-right: 2px; }
        }

        /* ── Tiempo ───────────────────────────────────────── */
        #time-display {
            font-size: 13px;
            color: #fff;
            white-space: nowrap;
            margin: 0 4px;
            font-variant-numeric: tabular-nums;
        }

        /* ── Volumen ──────────────────────────────────────── */
        #volume-wrap {
            display: flex; align-items: center; gap: 4px;
        }
        #volume-slider-wrap {
            width: 0;
            overflow: hidden;
            transition: width 0.2s ease;
        }
        #volume-wrap:hover #volume-slider-wrap { width: 72px; }
        #volume-slider {
            -webkit-appearance: none;
            width: 72px; height: 3px;
            background: linear-gradient(to right, #fff 100%, rgba(255,255,255,0.3) 100%);
            border-radius: 2px;
            outline: none;
            cursor: pointer;
        }
        #volume-slider::-webkit-slider-thumb {
            -webkit-appearance: none;
            width: 12px; height: 12px;
            border-radius: 50%;
            background: #fff;
            cursor: pointer;
        }

        /* ── Espaciador ───────────────────────────────────── */
        .spacer { flex: 1; }

        /* ── Botón de ajustes ─────────────────────────────── */
        #settings-btn { position: relative; }

        /* ── Panel de ajustes estilo YouTube ─────────────── */
        #settings-panel {
            position: absolute;
            bottom: 52px; right: 8px;
            background: rgba(28,28,28,0.97);
            border-radius: 12px;
            overflow: hidden;
            min-width: 200px;
            box-shadow: 0 8px 32px rgba(0,0,0,0.6);
            display: none;
            flex-direction: column;
            z-index: 300;
            backdrop-filter: blur(12px);
        }
        #settings-panel.open { display: flex; }

        /* ── Vistas del panel ─────────────────────────────── */
        .panel-view { display: flex; flex-direction: column; }
        .panel-view.hidden { display: none; }

        .panel-header {
            display: flex; align-items: center; gap: 8px;
            padding: 10px 16px 8px;
            border-bottom: 1px solid rgba(255,255,255,0.08);
            cursor: pointer;
        }
        .panel-header:hover { background: rgba(255,255,255,0.06); }
        .panel-header svg { width: 18px; height: 18px; fill: #fff; flex-shrink: 0; }
        .panel-header-label { font-size: 13px; color: rgba(255,255,255,0.7); flex: 1; }

        .panel-item {
            display: flex; align-items: center; justify-content: space-between;
            padding: 10px 16px;
            cursor: pointer;
            gap: 10px;
            transition: background 0.1s;
        }
        .panel-item:hover { background: rgba(255,255,255,0.08); }
        .panel-item-label { font-size: 14px; color: #fff; font-weight: 500; }
        .panel-item-value { font-size: 13px; color: rgba(255,255,255,0.55); }
        .panel-item-icon { width: 16px; height: 16px; fill: rgba(255,255,255,0.55); flex-shrink: 0; }

        /* Sub-panel */
        .subpanel-item {
            display: flex; align-items: center; gap: 10px;
            padding: 10px 16px;
            cursor: pointer;
            transition: background 0.1s;
        }
        .subpanel-item:hover { background: rgba(255,255,255,0.08); }
        .subpanel-item.active .subpanel-dot { background: #ff0000; }
        .subpanel-item.active .subpanel-text { color: #fff; font-weight: 500; }
        .subpanel-dot {
            width: 8px; height: 8px;
            border-radius: 50%;
            background: transparent;
            border: 2px solid rgba(255,255,255,0.4);
            flex-shrink: 0;
        }
        .subpanel-text { font-size: 14px; color: rgba(255,255,255,0.75); }

        /* ── Título del subpanel ──────────────────────────── */
        .subpanel-title {
            display: flex; align-items: center; gap: 8px;
            padding: 10px 16px 8px;
            border-bottom: 1px solid rgba(255,255,255,0.08);
            cursor: pointer;
        }
        .subpanel-title:hover { background: rgba(255,255,255,0.06); }
        .subpanel-title svg { width: 18px; height: 18px; fill: rgba(255,255,255,0.7); }
        .subpanel-title span { font-size: 14px; color: rgba(255,255,255,0.9); font-weight: 500; }

        /* ── Click para play/pause (área central) ─────────── */
        #click-area {
            position: absolute; inset: 0;
            z-index: 10;
            cursor: pointer;
        }

        /* ── Ripple de play/pause ─────────────────────────── */
        #play-ripple {
            position: absolute; top: 50%; left: 50%;
            transform: translate(-50%, -50%) scale(0);
            width: 72px; height: 72px;
            border-radius: 50%;
            background: rgba(0,0,0,0.5);
            display: flex; align-items: center; justify-content: center;
            z-index: 20; pointer-events: none;
            transition: transform 0.12s ease, opacity 0.3s ease;
            opacity: 0;
        }
        #play-ripple.show { transform: translate(-50%, -50%) scale(1); opacity: 1; }
        #play-ripple.hide { transform: translate(-50%, -50%) scale(1.3); opacity: 0; }
        #play-ripple svg { width: 32px; height: 32px; fill: #fff; }

        /* ── Continuar viendo ─────────────────────────────── */
        #resume-modal {
            position: absolute; inset: 0; z-index: 500;
            display: none; align-items: flex-end; justify-content: center;
            padding-bottom: 80px;
            pointer-events: none;
        }
        #resume-modal.visible { display: flex; pointer-events: all; }
        #resume-box {
            background: rgba(18, 18, 18, 0.96);
            backdrop-filter: blur(16px);
            border: 1px solid rgba(255,255,255,0.12);
            border-radius: 14px;
            padding: 18px 24px;
            display: flex; flex-direction: column; align-items: center; gap: 14px;
            box-shadow: 0 12px 48px rgba(0,0,0,0.7);
            max-width: 340px; width: 90%;
            animation: resumeSlideUp 0.3s ease;
        }
        @keyframes resumeSlideUp {
            from { opacity: 0; transform: translateY(20px); }
            to   { opacity: 1; transform: translateY(0); }
        }
        #resume-text {
            font-size: 14px; color: rgba(255,255,255,0.85);
            text-align: center; line-height: 1.4;
            font-family: 'Roboto', sans-serif;
        }
        #resume-text strong { color: #fff; }
        #resume-btns { display: flex; gap: 10px; width: 100%; }
        .resume-btn {
            flex: 1; border: none; border-radius: 8px;
            padding: 10px 14px; font-size: 13px; font-weight: 600;
            cursor: pointer; transition: filter 0.15s;
            font-family: 'Roboto', sans-serif;
        }
        .resume-btn:hover { filter: brightness(1.15); }
        #btn-continue { background: #ff0000; color: #fff; }
        #btn-restart  { background: rgba(255,255,255,0.12); color: rgba(255,255,255,0.85); }

        /* ── Logo watermark ───────────────────────────────── */
        #watermark {
            position: absolute; top: 14px; left: 16px;
            font-size: 18px; font-weight: 700;
            color: #ff0000; letter-spacing: 3px;
            opacity: 0; z-index: 90;
            transition: opacity 0.3s;
            pointer-events: none;
            text-shadow: 0 1px 6px rgba(0,0,0,0.6);
        }
        #player-wrap.controls-visible #watermark { opacity: 1; }

        /* ── Botón Chromecast (se muestra solo si hay SDK disponible) ── */
        #cast-btn {
            display: none;
            align-items: center;
            justify-content: center;
        }
        #cast-btn.cast-available { display: flex; }
        #cast-btn svg path { fill: currentColor; }
        #cast-btn.cast-connected svg path { fill: #ff0000; }
        #cast-btn { color: rgba(255,255,255,0.9); }

    </style>
</head>
<body>

<div id="player-wrap">

    <!-- Loader inicial -->
    <div id="loader">
        <div class="yx-logo">YEFLIX</div>
        <div class="yx-spinner-ring"></div>
        <div class="yx-loader-text">Cargando video...</div>
    </div>

    <!-- Continuar viendo -->
    <div id="resume-modal">
        <div id="resume-box">
            <div id="resume-text">¿Continuar desde <strong id="resume-time">0:00</strong>?</div>
            <div id="resume-btns">
                <button class="resume-btn" id="btn-continue">▶ CONTINUAR</button>
                <button class="resume-btn" id="btn-restart">↺ EMPEZAR DE NUEVO</button>
            </div>
        </div>
    </div>

    <!-- Error -->
    <div id="error-view">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" stroke="#ff0000" stroke-width="1.5"/>
            <path d="M12 8v4M12 16h.01" stroke="#ff0000" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
        <p id="error-text">No se pudo cargar el video.</p>
    </div>

    <!-- Área de click ─ play/pause central -->
    <div id="click-area"></div>

    <!-- Ripple animado al click -->
    <div id="play-ripple">
        <svg id="ripple-icon" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
    </div>

    <!-- Buffering -->
    <div id="buffering"><div class="buf-ring"></div></div>

    <!-- Video -->
    <video id="video" playsinline></video>

    <!-- Logo watermark -->
    <div id="watermark">YEFLIX</div>

    <!-- Gradiente inferior -->
    <div id="controls-gradient"></div>

    <!-- Controles -->
    <div id="controls">

        <!-- Barra de progreso -->
        <div id="progress-area">
            <div id="progress-track">
                <div id="progress-buffer"></div>
                <div id="progress-fill"></div>
            </div>
        </div>

        <!-- Fila de botones -->
        <div id="controls-row">

            <!-- Play/Pause -->
            <button class="ctrl-btn" id="playpause-btn" title="Reproducir/Pausar">
                <svg id="pp-icon" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            </button>

            <!-- Atrasar 10s -->
            <button class="ctrl-btn" id="backward-btn" title="Atrasar 10s">
                <svg viewBox="0 0 24 24"><path d="M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8zm-1.1 11h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.12-.32.04-.29.04-.48v-.97z"/></svg>
            </button>
            
            <!-- Adelantar 10s -->
            <button class="ctrl-btn" id="forward-btn" title="Adelantar 10s">
                <svg viewBox="0 0 24 24"><path d="M18 13c0 3.31-2.69 6-6 6s-6-2.69-6-6 2.69-6 6-6v4l5-5-5-5v4c-4.42 0-8 3.58-8 8s3.58 8 8 8 8-3.58 8-8h-2zm-5.11 3h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.12-.32.04-.29.04-.48v-.97z"/></svg>
            </button>

            <!-- Volumen -->
            <div id="volume-wrap">
                <button class="ctrl-btn" id="mute-btn" title="Silenciar">
                    <svg id="vol-icon" viewBox="0 0 24 24">
                        <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/>
                    </svg>
                </button>
                <div id="volume-slider-wrap">
                    <input type="range" id="volume-slider" min="0" max="1" step="0.05" value="1">
                </div>
            </div>

            <!-- Tiempo -->
            <span id="time-display">0:00 / 0:00</span>

            <div class="spacer"></div>

            <!-- Transmitir (Chromecast) -->
            <button class="ctrl-btn" id="cast-btn" title="Transmitir en TV (Chromecast)">
                <svg viewBox="0 0 24 24">
                    <path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.92-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z"/>
                </svg>
            </button>

            <!-- Ajustes -->
            <div style="position:relative">
                <button class="ctrl-btn" id="settings-btn" title="Ajustes">
                    <svg viewBox="0 0 24 24">
                        <path d="M19.14 12.94c.04-.3.06-.61.06-.94s-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>
                    </svg>
                </button>

                <!-- Panel de ajustes -->
                <div id="settings-panel">

                    <!-- Vista principal -->
                    <div class="panel-view" id="panel-main">
                        <div class="panel-item" id="menu-quality">
                            <span class="panel-item-label">Calidad</span>
                            <span class="panel-item-value" id="quality-current">Auto</span>
                            <svg class="panel-item-icon" viewBox="0 0 24 24"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
                        </div>
                        <div class="panel-item" id="menu-audio" style="display:none">
                            <span class="panel-item-label">Idioma</span>
                            <span class="panel-item-value" id="audio-current">—</span>
                            <svg class="panel-item-icon" viewBox="0 0 24 24"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
                        </div>
                    </div>

                    <!-- Vista de calidades -->
                    <div class="panel-view hidden" id="panel-quality">
                        <div class="subpanel-title" id="back-from-quality">
                            <svg viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
                            <span>Calidad</span>
                        </div>
                        <div id="quality-list"></div>
                    </div>

                    <!-- Vista de idiomas -->
                    <div class="panel-view hidden" id="panel-audio">
                        <div class="subpanel-title" id="back-from-audio">
                            <svg viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
                            <span>Idioma</span>
                        </div>
                        <div id="audio-list"></div>
                    </div>

                </div>
            </div>

            <!-- Pantalla completa -->
            <button class="ctrl-btn" id="fullscreen-btn" title="Pantalla completa">
                <svg id="fs-icon" viewBox="0 0 24 24">
                    <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/>
                </svg>
            </button>

        </div>
    </div>
</div>

<script>
(function() {
    'use strict';

    // ── Referencias DOM ────────────────────────────────────────
    const wrap          = document.getElementById('player-wrap');
    const video         = document.getElementById('video');
    const loader        = document.getElementById('loader');
    const errorView     = document.getElementById('error-view');
    const errorText     = document.getElementById('error-text');
    const buffering     = document.getElementById('buffering');
    const playRipple    = document.getElementById('play-ripple');
    const rippleIcon    = document.getElementById('ripple-icon');
    const clickArea     = document.getElementById('click-area');
    const ppBtn         = document.getElementById('playpause-btn');
    const bwBtn         = document.getElementById('backward-btn');
    const fwBtn         = document.getElementById('forward-btn');
    const ppIcon        = document.getElementById('pp-icon');
    const muteBtn       = document.getElementById('mute-btn');
    const volIcon       = document.getElementById('vol-icon');
    const volSlider     = document.getElementById('volume-slider');
    const timeDisplay   = document.getElementById('time-display');
    const progressArea  = document.getElementById('progress-area');
    const progressFill  = document.getElementById('progress-fill');
    const progressBuf   = document.getElementById('progress-buffer');
    const settingsBtn   = document.getElementById('settings-btn');
    const settingsPanel = document.getElementById('settings-panel');
    const fsBtn         = document.getElementById('fullscreen-btn');
    const fsIcon        = document.getElementById('fs-icon');
    const castBtn       = document.getElementById('cast-btn');
    const menuQuality   = document.getElementById('menu-quality');
    const menuAudio     = document.getElementById('menu-audio');
    const qualityCurrent= document.getElementById('quality-current');
    const audioCurrent  = document.getElementById('audio-current');
    const panelMain     = document.getElementById('panel-main');
    const panelQuality  = document.getElementById('panel-quality');
    const panelAudio    = document.getElementById('panel-audio');
    const qualityList   = document.getElementById('quality-list');
    const audioList     = document.getElementById('audio-list');
    const backQuality   = document.getElementById('back-from-quality');
    const backAudio     = document.getElementById('back-from-audio');

    // ── Estado ─────────────────────────────────────────────────
    let hls             = null;
    let hideTimer       = null;
    let isSeeking       = false;

    // ── Sistema «Continuar viendo» ─────────────────────────────
    const PROGRESS_KEY_PREFIX = 'yx_progress_';
    let   progressKey         = null;   // se asigna en init()
    let   saveIntervalId      = null;
    const SAVE_INTERVAL_MS    = 20000;  // 20 segundos
    const MIN_PERCENT         = 0.05;   // 5%  — mínimo para mostrar modal
    const MAX_PERCENT         = 0.95;   // 95% — considerado como completado

    /** Genera una clave localStorage corta a partir de la URL del contenido */
    function makeProgressKey(rawUrl) {
        let h = 0;
        for (let i = 0; i < rawUrl.length; i++) {
            h = (Math.imul(31, h) + rawUrl.charCodeAt(i)) | 0;
        }
        return PROGRESS_KEY_PREFIX + Math.abs(h).toString(36);
    }

    function saveProgress() {
        if (!progressKey || !video.duration || video.duration < 10) return;
        try {
            const pos  = video.currentTime;
            const dur  = video.duration;
            const pct  = pos / dur;
            const entry = {
                position : pos,
                duration : dur,
                completed: pct >= MAX_PERCENT,
                updatedAt: Date.now()
            };
            localStorage.setItem(progressKey, JSON.stringify(entry));
        } catch(e) { /* localStorage puede no estar disponible; el video continúa igual */ }
    }

    function loadProgress() {
        if (!progressKey) return null;
        try {
            const raw = localStorage.getItem(progressKey);
            return raw ? JSON.parse(raw) : null;
        } catch(e) { return null; }
    }

    function startProgressTracking() {
        if (saveIntervalId) clearInterval(saveIntervalId);
        saveIntervalId = setInterval(saveProgress, SAVE_INTERVAL_MS);

        // Guardar al pausar
        video.addEventListener('pause', saveProgress);

        // Guardar cuando termina y marcarlo como completado
        video.addEventListener('ended', () => {
            try {
                if (progressKey) {
                    const entry = { position: 0, duration: video.duration, completed: true, updatedAt: Date.now() };
                    localStorage.setItem(progressKey, JSON.stringify(entry));
                }
            } catch(e) {}
        });

        // Guardar al salir de la página
        window.addEventListener('beforeunload', saveProgress);
    }

    function stopProgressTracking() {
        if (saveIntervalId) { clearInterval(saveIntervalId); saveIntervalId = null; }
    }

    /** Muestra el modal si hay progreso válido; devuelve true si se muestra */
    function maybeShowResumeModal(entry) {
        const resumeModal = document.getElementById('resume-modal');
        const resumeTimeEl= document.getElementById('resume-time');
        const btnContinue = document.getElementById('btn-continue');
        const btnRestart  = document.getElementById('btn-restart');

        if (!entry || entry.completed) return false;
        const pct = entry.position / (entry.duration || 1);
        if (pct < MIN_PERCENT || pct >= MAX_PERCENT) return false;

        resumeTimeEl.textContent = fmt(entry.position);
        resumeModal.classList.add('visible');

        btnContinue.onclick = () => {
            resumeModal.classList.remove('visible');
            video.currentTime = entry.position;
            video.play().catch(() => {});
        };
        btnRestart.onclick = () => {
            resumeModal.classList.remove('visible');
            video.currentTime = 0;
            try { localStorage.removeItem(progressKey); } catch(e) {}
            video.play().catch(() => {});
        };
        return true;
    }

    // ── Iconos SVG ─────────────────────────────────────────────
    const ICON_PLAY    = '<path d="M8 5v14l11-7z"/>';
    const ICON_PAUSE   = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
    const ICON_VOL     = '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/>';
    const ICON_MUTE    = '<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>';
    const ICON_FS_ENTER= '<path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/>';
    const ICON_FS_EXIT = '<path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/>';

    // ── Auto-ocultar controles ─────────────────────────────────
    function showControls() {
        wrap.classList.add('controls-visible');
        clearTimeout(hideTimer);
        if (!video.paused) {
            hideTimer = setTimeout(() => {
                if (!settingsPanel.classList.contains('open')) {
                    wrap.classList.remove('controls-visible');
                }
            }, 3000);
        }
    }

    wrap.addEventListener('mousemove', (e) => {
        if (window.matchMedia("(pointer: coarse)").matches) return;
        showControls();
    });
    wrap.addEventListener('touchstart', (e) => {
        if (e.target !== clickArea) showControls();
    }, { passive: true });

    // ── Formato de tiempo ──────────────────────────────────────
    function fmt(s) {
        if (!isFinite(s)) return '0:00';
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const ss = Math.floor(s % 60);
        if (h > 0) {
            return h + ':' + (m < 10 ? '0' : '') + m + ':' + (ss < 10 ? '0' : '') + ss;
        }
        return m + ':' + (ss < 10 ? '0' : '') + ss;
    }

    // ── Barra de progreso ──────────────────────────────────────
    video.addEventListener('timeupdate', () => {
        if (!video.duration || isSeeking) return;
        const pct = (video.currentTime / video.duration) * 100;
        progressFill.style.width = pct + '%';
        timeDisplay.textContent  = fmt(video.currentTime) + ' / ' + fmt(video.duration);
    });

    video.addEventListener('progress', () => {
        if (!video.duration) return;
        try {
            const buf = video.buffered;
            if (buf.length) {
                const pct = (buf.end(buf.length - 1) / video.duration) * 100;
                progressBuf.style.width = pct + '%';
            }
        } catch(e) {}
    });

    // Seek al hacer click en la barra
    function seekTo(e) {
        if (!video.duration) return;
        const rect = progressArea.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        video.currentTime = ratio * video.duration;
        progressFill.style.width = (ratio * 100) + '%';
    }

    progressArea.addEventListener('mousedown', (e) => {
        isSeeking = true;
        seekTo(e);
    });
    document.addEventListener('mousemove', (e) => { if (isSeeking) seekTo(e); });
    document.addEventListener('mouseup',   () => { isSeeking = false; });

    // ── Play / Pause ───────────────────────────────────────────
    function togglePlay() {
        if (video.paused) { video.play().catch(()=>{}); }
        else              { video.pause(); }
    }

    function showRipple(paused) {
        rippleIcon.innerHTML = paused ? ICON_PAUSE : ICON_PLAY;
        playRipple.classList.remove('hide');
        playRipple.classList.add('show');
        setTimeout(() => {
            playRipple.classList.remove('show');
            playRipple.classList.add('hide');
        }, 400);
    }

    clickArea.addEventListener('click', () => {
        const wasPaused = video.paused;
        togglePlay();
        showRipple(!wasPaused);
    });

    ppBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePlay();
    });

    bwBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        video.currentTime = Math.max(0, video.currentTime - 10);
    });

    fwBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        video.currentTime = Math.min(video.duration || 0, video.currentTime + 10);
    });

    video.addEventListener('play',  () => { ppIcon.innerHTML = ICON_PAUSE;  showControls(); });
    video.addEventListener('pause', () => { ppIcon.innerHTML = ICON_PLAY;   showControls(); });

    // ── Volumen ────────────────────────────────────────────────
    muteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        video.muted = !video.muted;
        syncVolIcon();
    });

    volSlider.addEventListener('input', (e) => {
        e.stopPropagation();
        video.volume = parseFloat(volSlider.value);
        video.muted  = video.volume === 0;
        syncVolIcon();
    });

    function syncVolIcon() {
        const val = (video.muted || video.volume === 0) ? 0 : video.volume;
        if (val === 0) {
            volIcon.innerHTML = ICON_MUTE;
            volSlider.value   = 0;
        } else {
            volIcon.innerHTML = ICON_VOL;
            volSlider.value   = val;
        }
        volSlider.style.background = 'linear-gradient(to right, #fff ' + (val * 100) + '%, rgba(255,255,255,0.3) ' + (val * 100) + '%)';
    }

    // ── Buffering ──────────────────────────────────────────────
    video.addEventListener('waiting',  () => buffering.classList.add('visible'));
    video.addEventListener('stalled',  () => buffering.classList.add('visible'));
    video.addEventListener('canplay',  () => buffering.classList.remove('visible'));
    video.addEventListener('playing',  () => buffering.classList.remove('visible'));

    // ── Fullscreen ─────────────────────────────────────────────
    // iOS Safari no soporta requestFullscreen() ni screen.orientation.lock(),
    // así que para iPhone/iPad usamos el fullscreen NATIVO del <video>
    // (webkitEnterFullscreen): solo el video pasa a landscape y la página
    // host queda portrait. En Android/desktop se mantiene el comportamiento
    // actual (fullscreen del wrapper + lock landscape).
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const supportsNativeVideoFS = typeof video.webkitEnterFullscreen === 'function';

    fsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isIOS && supportsNativeVideoFS) {
            if (video.webkitDisplayingFullscreen) {
                video.webkitExitFullscreen();
            } else {
                video.webkitEnterFullscreen();
            }
            return;
        }
        if (!document.fullscreenElement) {
            wrap.requestFullscreen().catch(()=>{});
        } else {
            document.exitFullscreen().catch(()=>{});
        }
    });

    if (supportsNativeVideoFS) {
        video.addEventListener('webkitbeginfullscreen', () => { fsIcon.innerHTML = ICON_FS_EXIT; });
        video.addEventListener('webkitendfullscreen',   () => { fsIcon.innerHTML = ICON_FS_ENTER; });
    }

    document.addEventListener('fullscreenchange', () => {
        if (document.fullscreenElement) {
            fsIcon.innerHTML = ICON_FS_EXIT;
            if (screen.orientation && screen.orientation.lock) {
                screen.orientation.lock('landscape').catch(() => {});
            }
        } else {
            fsIcon.innerHTML = ICON_FS_ENTER;
            if (screen.orientation && screen.orientation.unlock) {
                screen.orientation.unlock();
            }
        }
    });

    // ── Chromecast (Cast SDK) ───────────────────────────────────
    // La URL del cast SIEMPRE es la del proxy (absoluta y pública):
    // el Chromecast es otro dispositivo y no puede usar rutas relativas
    // ni los CDNs directos con tokens ligados a la IP del servidor.
    let lastCastMediaUrl = '';

    function buildCastUrl() {
        if (!lastCastMediaUrl) return '';
        try { return new URL(lastCastMediaUrl, location.origin).href; } catch (e) { return ''; }
    }

    function initCast() {
        if (typeof window.cast === 'undefined' ||
            typeof window.cast.framework === 'undefined' ||
            typeof window.chrome === 'undefined' ||
            !window.chrome.cast) return;
        try {
            const castContext = cast.framework.CastContext.getInstance();
            castContext.setOptions({
                receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
                autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
            });

            castBtn.classList.add('cast-available');

            castBtn.addEventListener('click', () => {
                const session = castContext.getCurrentSession();
                if (session) {
                    castContext.endCurrentSession(true);
                    return;
                }
                const castUrl = buildCastUrl();
                if (!castUrl) return;
                const mediaInfo = new chrome.cast.media.MediaInfo(castUrl, 'application/x-mpegURL');
                mediaInfo.metadata = new chrome.cast.media.GenericMediaMetadata();
                mediaInfo.metadata.title = document.title;
                mediaInfo.streamType = chrome.cast.media.StreamType.LIVE;
                const request = new chrome.cast.media.LoadRequest(mediaInfo);
                castContext.requestSession()
                    .then(() => {
                        return castContext.getCurrentSession().loadMedia(request);
                    })
                    .catch((err) => {
                        console.error('[Cast] Error al transmitir:', err);
                    });
            });

            castContext.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, (event) => {
                if (event.castState === cast.framework.CastState.CONNECTED) {
                    castBtn.classList.add('cast-connected');
                    castBtn.title = 'Detener transmisión';
                    video.pause();
                } else {
                    castBtn.classList.remove('cast-connected');
                    castBtn.title = 'Transmitir en TV (Chromecast)';
                }
            });
        } catch (err) {
            console.error('[Cast] Error de inicialización:', err);
        }
    }

    // Inicializa si el SDK ya cargó; si no, hace polling hasta que aparezca (carga asíncrona).
    if (window.__castReady || (window.cast && window.cast.framework)) {
        initCast();
    } else {
        const castPoll = setInterval(() => {
            if (window.__castReady || (window.cast && window.cast.framework)) {
                clearInterval(castPoll);
                initCast();
            }
        }, 400);
    }

    // ── Teclado ────────────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT') return;
        switch(e.code) {
            case 'Space': e.preventDefault(); togglePlay(); break;
            case 'KeyF':  fsBtn.click(); break;
            case 'KeyM':  muteBtn.click(); break;
            case 'ArrowRight': video.currentTime = Math.min(video.duration||0, video.currentTime + 5); break;
            case 'ArrowLeft':  video.currentTime = Math.max(0, video.currentTime - 5); break;
        }
    });

    // ── Panel de ajustes ───────────────────────────────────────
    function showPanel(view) {
        [panelMain, panelQuality, panelAudio].forEach(p => p.classList.add('hidden'));
        view.classList.remove('hidden');
    }

    settingsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        settingsPanel.classList.toggle('open');
        if (settingsPanel.classList.contains('open')) {
            showPanel(panelMain);
            showControls();
        }
    });

    menuQuality.addEventListener('click', () => showPanel(panelQuality));
    menuAudio.addEventListener('click',   () => showPanel(panelAudio));
    backQuality.addEventListener('click', () => showPanel(panelMain));
    backAudio.addEventListener('click',   () => showPanel(panelMain));

    document.addEventListener('click', (e) => {
        if (!settingsPanel.contains(e.target) && e.target !== settingsBtn) {
            settingsPanel.classList.remove('open');
        }
    });

    // ── Construir lista de calidades ───────────────────────────
    function buildQualityUI() {
        if (!hls) return;
        qualityList.innerHTML = '';

        const autoItem = makeSubItem('Auto', hls.currentLevel === -1);
        autoItem.addEventListener('click', () => {
            hls.currentLevel = -1;
            qualityCurrent.textContent = 'Auto';
            setActiveSubItem(qualityList, autoItem);
            settingsPanel.classList.remove('open');
        });
        qualityList.appendChild(autoItem);

        hls.levels.forEach((lvl, i) => {
            const label = lvl.height ? lvl.height + 'p' : (lvl.name || 'Nivel ' + i);
            const item  = makeSubItem(label, hls.currentLevel === i);
            item.addEventListener('click', () => {
                hls.currentLevel = i;
                qualityCurrent.textContent = label;
                setActiveSubItem(qualityList, item);
                settingsPanel.classList.remove('open');
            });
            qualityList.appendChild(item);
        });
    }

    // ── Construir lista de idiomas ─────────────────────────────
    function buildAudioUI() {
        if (!hls || !hls.audioTracks || hls.audioTracks.length <= 1) return;
        audioList.innerHTML = '';
        menuAudio.style.display = 'flex';

        hls.audioTracks.forEach((t, i) => {
            const label = t.name || t.lang || 'Pista ' + (i + 1);
            const item  = makeSubItem(label, hls.audioTrack === i);
            item.addEventListener('click', () => {
                hls.audioTrack = i;
                audioCurrent.textContent = label;
                setActiveSubItem(audioList, item);
                settingsPanel.classList.remove('open');
            });
            audioList.appendChild(item);
        });

        // Mostrar pista activa actual
        const active = hls.audioTracks[hls.audioTrack];
        if (active) audioCurrent.textContent = active.name || active.lang || '—';
    }

    function makeSubItem(label, active) {
        const div = document.createElement('div');
        div.className = 'subpanel-item' + (active ? ' active' : '');
        div.innerHTML =
            '<div class="subpanel-dot"></div>' +
            '<span class="subpanel-text">' + label + '</span>';
        return div;
    }

    function setActiveSubItem(list, item) {
        list.querySelectorAll('.subpanel-item').forEach(el => el.classList.remove('active'));
        item.classList.add('active');
    }

    // ── Métrica pasiva de TTFF (no altera la reproducción) ─────
    // Mide desde que arranca el script hasta el primer frame real y suma los
    // bytes que el navegador descargó por /proxy en ese intervalo.
    var __ttffT0 = performance.now();
    var __ttffDone = false;
    var __playbackMode = 'proxy';
    var __provider = '?';
    var __tPlay = -1;
    var __tManifest = -1;

    function reportTtff() {
        if (__ttffDone) return;
        __ttffDone = true;
        try {
            var bytes = 0;
            if (performance.getEntriesByType) {
                var entries = performance.getEntriesByType('resource');
                for (var i = 0; i < entries.length; i++) {
                    if (entries[i].name && entries[i].name.indexOf('/proxy') !== -1) {
                        bytes += entries[i].transferSize || entries[i].encodedBodySize || 0;
                    }
                }
            }
            var ms = Math.round(performance.now() - __ttffT0);
            console.log('[ttff] mode=' + __playbackMode + ' ms=' + ms + ' proxyBytes=' + bytes +
                        ' play=' + __tPlay + 'ms manifest=' + __tManifest + 'ms');
            fetch('/metrics/ttff?ms=' + ms + '&mode=' + encodeURIComponent(__playbackMode) +
                  '&provider=' + encodeURIComponent(__provider) + '&bytes=' + bytes +
                  '&play=' + __tPlay + '&manifest=' + __tManifest,
                  { keepalive: true }).catch(function () {});
        } catch (e) { /* una métrica nunca debe romper el reproductor */ }
    }

    // ── Inicialización del reproductor ─────────────────────────
    // Si fallbackUrl viene definido, primero se prueba streamUrl (HLS directo
    // del proveedor, sin pasar por Vercel). Para no congelar el reproductor,
    // el intento directo usa reintentos mínimos y un watchdog de 6s: si falla
    // (CORS/403/tokens caducos) o tarda demasiado, se pasa al proxy al instante.
    function startStreaming(streamUrl, type, fallbackUrl) {
        if (type === 'm3u8' && Hls.isSupported()) {
            const tryingDirect = !!fallbackUrl;
            __playbackMode = tryingDirect ? 'direct' : 'proxy';

            hls = new Hls({
                enableWorker:            true,
                progressive:             true,
                lowLatencyMode:          false,
                startLevel:              -1,
                abrEwmaDefaultEstimate:  300000,
                // Prefetch acotado: 15s por delante (antes 20s) y techo de 30s
                // (antes 60s). Reduce los segmentos que se descargan "de más"
                // cuando el usuario pausa o cierra, sin tocar el colchón de
                // arranque. En fuentes proxeadas eso es Data Transfer de Vercel.
                maxBufferLength:         15,
                maxMaxBufferLength:      30,
                maxBufferSize:           14 * 1024 * 1024,
                nudgeOffset:             0.1,
                nudgeMaxRetries:         10,
                fragLoadingMaxRetry:     tryingDirect ? 2 : 6,
                manifestLoadingMaxRetry: tryingDirect ? 1 : 4,
                levelLoadingMaxRetry:    tryingDirect ? 1 : 4,
            });

            let watchdog = null;

            if (fallbackUrl) {
                const currentHls = hls;
                let usedFallback = false;

                watchdog = setTimeout(() => {
                    if (usedFallback) return;
                    usedFallback = true;
                    currentHls.destroy();
                    hls = null;
                    startStreaming(fallbackUrl, type);
                }, 6000);

                currentHls.on(Hls.Events.ERROR, (_evt, data) => {
                    if (usedFallback) return;
                    if (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                        usedFallback = true;
                        clearTimeout(watchdog);
                        currentHls.destroy();
                        hls = null;
                        startStreaming(fallbackUrl, type);
                    }
                });
            } else {
                const currentHls = hls;
                let lastMediaRecover = 0;
                let mediaRecoverCount = 0;
                let netRecoverCount = 0;

                currentHls.on(Hls.Events.ERROR, (_evt, data) => {
                    if (!data.fatal) return;

                    const alreadyPlaying = video.currentTime > 0 || !video.paused && video.readyState >= 2;

                    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                        const now = Date.now();
                        if (mediaRecoverCount < 4 && (now - lastMediaRecover > 3000)) {
                            lastMediaRecover = now;
                            mediaRecoverCount++;
                            if (mediaRecoverCount >= 2) {
                                currentHls.swapAudioCodec();
                            }
                            currentHls.recoverMediaError();
                            return;
                        }
                    }

                    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                        if (netRecoverCount < 4) {
                            netRecoverCount++;
                            // Si falló un fragmento puntual (ej. 404 en un segmento intermedio)
                            // durante la reproducción, saltamos justo al siguiente segmento para
                            // no detener toda la película ni tapar la pantalla.
                            if (alreadyPlaying && data.frag && Number.isFinite(data.frag.start) && Number.isFinite(data.frag.duration)) {
                                const nextPos = data.frag.start + data.frag.duration + 0.1;
                                setTimeout(() => {
                                    if (hls === currentHls) currentHls.startLoad(nextPos);
                                }, 400);
                            } else {
                                setTimeout(() => {
                                    if (hls === currentHls) currentHls.startLoad();
                                }, 1000);
                            }
                            return;
                        }
                    }

                    // Nunca tapar con pantalla negra un video que ya está reproduciéndose
                    // (evita que salga el cartel mientras el audio/video siguen sonando).
                    if (alreadyPlaying) {
                        buffering.classList.remove('visible');
                        return;
                    }

                    loader.style.display = 'none';
                    buffering.classList.remove('visible');
                    errorView.style.display = 'flex';
                    errorText.textContent = 'No se pudo cargar el video desde el servidor de origen.';
                });
            }

            hls.loadSource(streamUrl);
            hls.attachMedia(video);

            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                if (watchdog) { clearTimeout(watchdog); watchdog = null; }
                if (__tManifest < 0) __tManifest = Math.round(performance.now() - __ttffT0);
                buildQualityUI();
            });

            hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
                buildAudioUI();
            });

            hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
                if (hls.autoLevelEnabled) {
                    qualityCurrent.textContent = 'Auto';
                } else {
                    const lvl = hls.levels[data.level];
                    qualityCurrent.textContent = lvl && lvl.height ? lvl.height + 'p' : 'Nivel ' + data.level;
                }
            });

        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            // Safari nativo
            video.src = streamUrl;
            if (fallbackUrl) {
                video.addEventListener('error', function onNativeErr() {
                    video.removeEventListener('error', onNativeErr);
                    video.src = fallbackUrl;
                }, { once: true });
            }
        } else {
            video.src = streamUrl;
        }
    }

    // ── Flujo principal ────────────────────────────────────────
    async function init() {
        const originalUrl = "${encodeURIComponent(url)}";

        // Asignar clave de progreso basada en la URL del contenido
        progressKey = makeProgressKey(decodeURIComponent(originalUrl));

        try {
            const data = await fetch('/play?url=' + originalUrl).then(r => r.json());
            __tPlay = Math.round(performance.now() - __ttffT0);
            if (data.error) throw new Error(data.error);

            let finalUrl = data.proxyUrl;

            // Si es un Data URI masivo (base64 m3u8), lo convertimos a un Blob Object URL 
            // manualmente para no saturar los límites de longitud de URL del navegador.
            if (finalUrl && finalUrl.startsWith('data:')) {
                try {
                    const parts = finalUrl.split(',');
                    const mimeMatch = parts[0].match(/:(.*?);/);
                    const mime = mimeMatch ? mimeMatch[1] : 'application/vnd.apple.mpegurl';
                    const b64Data = parts[1];
                    
                    const byteCharacters = atob(b64Data);
                    const byteNumbers = new Array(byteCharacters.length);
                    for (let i = 0; i < byteCharacters.length; i++) {
                        byteNumbers[i] = byteCharacters.charCodeAt(i);
                    }
                    const byteArray = new Uint8Array(byteNumbers);
                    const blob = new Blob([byteArray], { type: mime });
                    finalUrl = URL.createObjectURL(blob);
                } catch(e) {
                    console.error("Error decodificando Data URI a Blob", e);
                }
            }

            // Loader ágil: 1s mínimo de pre-buffer en segundo plano (para que
            // hls.js detecte/descargue el arranque). Se oculta en cuanto canplay
            // dispara tras 1s, y jamás pasa del tope de 3.5s.
            const MIN_LOADER_MS = 1000;
            const MAX_LOADER_MS = 3500;

            const readyPromise = new Promise((resolve) => {
                if (video.readyState >= 3) { resolve(); return; }
                video.addEventListener('canplay', () => resolve(), { once: true });
            });
            const minLoader = new Promise((resolve) => setTimeout(resolve, MIN_LOADER_MS));
            const capLoader = new Promise((resolve) => setTimeout(resolve, MAX_LOADER_MS));

            // Arrancar streaming en segundo plano (muted) mientras el loader está visible
            // StreamWish: si el proveedor ya entrega un HLS válido (directPlay),
            // reproducimos su HLS directo (los segmentos NO pasan por Vercel).
            // El proxy queda como respaldo automático si el directo bloquea por CORS.
            const useDirect = data.directPlay && data.videoUrl;
            __provider = data.provider || '?';
            if (video.requestVideoFrameCallback) {
                video.requestVideoFrameCallback(function () { reportTtff(); });
            }
            video.addEventListener('playing', function () { reportTtff(); }, { once: true });
            startStreaming(useDirect ? data.videoUrl : finalUrl, data.type, useDirect ? finalUrl : null);

            // Guardar URL pública para Chromecast (siempre el proxy: relativo → absoluto)
            // El botón solo se muestra si el SDK de Cast se inicializó (initCast).
            if (finalUrl && !finalUrl.startsWith('blob:') && !finalUrl.startsWith('data:')) {
                lastCastMediaUrl = finalUrl;
            }

            // Esperar: (3s mínimo Y video listo) o tope de 4s
            await Promise.race([Promise.all([minLoader, readyPromise]), capLoader]);

            // Fade out del loader y mostrar video
            loader.classList.add('hidden');
            setTimeout(() => { loader.style.display = 'none'; }, 600);

            buffering.classList.remove('visible');
            showControls();

            // Iniciar seguimiento de progreso
            startProgressTracking();

            // Mostrar modal «Continuar viendo» si hay progreso guardado
            const savedEntry = loadProgress();
            if (savedEntry && !savedEntry.completed) {
                const showWhenReady = () => {
                    if (video.duration && video.duration > 10) {
                        video.pause();
                        maybeShowResumeModal(savedEntry);
                    } else {
                        video.addEventListener('loadedmetadata', () => {
                            video.pause();
                            maybeShowResumeModal(savedEntry);
                        }, { once: true });
                    }
                };
                showWhenReady();
            }

        } catch (err) {
            loader.style.display = 'none';
            errorView.style.display = 'flex';
            errorText.textContent  = err.message || 'No se pudo cargar el video.';
        }
    }

    init();

})();
</script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);

  } catch (err) {
    next(err);
  }
}

module.exports = { embedHandler };
