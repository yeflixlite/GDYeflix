/**
 * ============================================================
 *  utils/urlDetector.js
 *  Detecta el proveedor de video a partir de la URL
 * ============================================================
 */

'use strict';

const PROVIDERS = {
  doodstream: [
    /dood\.(re|so|watch|to|la|pm|sh|ws|one|stream|video|cx|li|wf)/i,
    /doodstream\.com/i,
    /ds2play\.com/i,
    /dooood\.com/i,
    /playmogo\.com/i,
  ],
  streamtape: [
    /streamtape\.com/i,
    /streamtape\.net/i,
    /tapecontent\.net/i,
  ],
  streamwish: [
    /streamwish\.(com|to)/i,
    /flaswish\.com/i,
    /sfastwish\.com/i,
    /embedwish\.com/i,
    /wishembed\.net/i,
    /wishfast\.top/i,
    /awish\.pro/i,
    /dwish\.pro/i,
    /cilootv\.store/i,
    /bestx\.stream/i,
    /moviesapi\.club/i,
    /hglamioz\.com/i,
    /medixiru\.com/i,
    /playnixes\.com/i,
    /vibuxer\.com/i,
    /ghbrisk\.com/i,
    /streamhg\.com/i,
    /hgcloud\.(to|net|cc|me)/i,
    /hglink\.to/i,
    /niramirus\.com/i,
    /audinifer\.com/i,
    /hanerix\.com/i,
    /wishonly\.site/i,
    /cdnwish\.com/i,
    /strwish\.com/i,
    /dhcplay\.com/i,
    /cybervynx\.com/i,
  ],
  vidhide: [
    /vidhide\.com/i,
    /vidhidepro\.com/i,
    /vidhidevip\.com/i,
    /vidhideplay\.com/i,
    /ahvide\.com/i,
    /vhid\.to/i,
    /vplay\.to/i,
    /vidhide\.net/i,
    /hveembed\.com/i,
    /vsharea\.com/i,
    /minochinos\.com/i,
    /callistanise\.com/i,
    /morencius\.com/i,
    /vidhigh-(?:player|embed|stream)\./i,
  ],
  vidara: [
    /vidara\.(to|cc)/i,
    /vidaraa\./i,
  ],
  filemoon: [
    /filemoon\.(sx|com|to)/i,
    /filemooon\.com/i,
    /moonplayer\.net/i,
    /bysejikuar\.com/i,
    /bysesukior\.com/i,
    /bysekoze\.com/i,
    /bysedikamoum\.com/i,
    /bysevepoin\.com/i,
    /bysezoxexe\.com/i,
    /byse\.(sx|com|to)/i,
    /398fitus\.com/i,
  ],
  goodstream: [
    /goodstream\.(one|pro|cc)/i,
    /gdstream\.xyz/i,
    /gd-stream\.com/i,
    /goodstreamz\.com/i,
  ],
  nupload: [
    /nupload\.(me|top|my)/i,
  ],
  vimeus: [
    /vimeus\.net/i,
    /vimeos\.net/i,
  ],
  earvids: [
    /earvids\.com/i,
  ],
  voe: [
    /voe\.sx/i,
    /johnfullwonder\.com/i,
    /charlestoughrace\.com/i,
    /reitshof\.com/i,
    /v-o-e\.com/i,
    /voe-video\.com/i,
    /timmaybealready\.com/i,
    /richardquestionbuilding\.com/i,
    /jenniferperformer\.com/i,
    /p-v-o-e\.com/i,
    /nicolehappyoutside\.com/i,
    /rebeccapracticeloss\.com/i,
  ],
  mp4upload: [
    /mp4upload\.com/i,
  ],
  dailymotion: [
    /dailymotion\.com/i,
    /dai\.ly/i,
  ],
  direct: [
    /\.m3u8(\?|$)/i,
    /\.mp4(\?|$)/i,
    /\.webm(\?|$)/i,
    /\.ts(\?|$)/i,
  ],
};

/**
 * Detecta el proveedor de la URL dada.
 * @param {string} url
 * @returns {string}  proveedor detectado
 */
function detectProvider(url) {
  if (!url) return 'unknown';
  for (const [provider, patterns] of Object.entries(PROVIDERS)) {
    if (Array.isArray(patterns)) {
      for (const pattern of patterns) {
        if (pattern.test(url)) return provider;
      }
    }
  }
  return 'unknown';
}

/**
 * Extrae el ID del video según el proveedor.
 */
function extractVideoId(url, provider) {
  try {
    const u = new URL(url);
    switch (provider) {
      case 'doodstream': {
        const match = u.pathname.match(/\/(d|e|f|v)\/([a-zA-Z0-9]+)/);
        return match ? match[2] : null;
      }
      case 'streamtape': {
        const match = u.pathname.match(/\/(e|v|video)\/([a-zA-Z0-9]+)/);
        return match ? match[2] : null;
      }
      case 'streamwish':
      case 'vidhide':
      case 'vidara':
      case 'filemoon':
      case 'earvids': {
        const match = u.pathname.match(/\/(?:e|v|embed)\/([a-zA-Z0-9_-]+)/);
        return match ? match[1] : u.pathname.split('/').filter(Boolean).pop();
      }
      case 'nupload': {
        const match = u.pathname.match(/\/watch\/([a-zA-Z0-9]+)/);
        return match ? match[1] : u.pathname.split('/').filter(Boolean).pop();
      }
      case 'dailymotion': {
        const match = u.pathname.match(/\/video\/([a-zA-Z0-9]+)/);
        return match ? match[1] : u.pathname.split('/').filter(Boolean).pop();
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

module.exports = { detectProvider, extractVideoId, PROVIDERS };
