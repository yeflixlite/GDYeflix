/**
 * routes/playback.js  –  GET /p/<token>
 * Enlaces de reproducción opacos (cifrados y con caducidad).
 */

'use strict';

const { Router } = require('express');
const { proxyTokenHandler } = require('../controllers/proxyController');
const { playbackRateLimit } = require('../utils/playbackGuard');

const router = Router();

router.get('/:token', playbackRateLimit, proxyTokenHandler);

module.exports = router;
