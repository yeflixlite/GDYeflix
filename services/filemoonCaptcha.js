'use strict';
/**
 * Resolución de los captchas de formas de Byse/Filemoon ("ahetxy").
 * Las imágenes son PNG 220x220 con una figura de color sobre fondo oscuro.
 * Se segmenta la figura por luminancia y se elige, entre las fichas, la que
 * más se parece a la forma pedida (target) usando descriptores invariantes
 * a rotación y escala.
 */
const zlib = require('zlib');

function decodePng(buf) {
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('PNG inválido');
  let pos = 8, width = 0, height = 0, bitDepth = 8, colorType = 2, interlace = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('PNG no soportado');
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0;
  if (!bpp) throw new Error('PNG colorType no soportado: ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * bpp);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[rp++];
    const o = y * stride, po = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[o + x - bpp] : 0;
      const b = y > 0 ? out[po + x] : 0;
      const c = (x >= bpp && y > 0) ? out[po + x - bpp] : 0;
      let v = raw[rp + x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      out[o + x] = v & 255;
    }
    rp += stride;
  }
  return { width, height, bpp, data: out };
}

function segment(png) {
  const { width: w, height: h, bpp, data } = png;
  const lum = new Float32Array(w * h);
  const hist = new Array(256).fill(0);
  for (let i = 0; i < w * h; i++) {
    const l = 0.299 * data[i * bpp] + 0.587 * data[i * bpp + 1] + 0.114 * data[i * bpp + 2];
    lum[i] = l;
    hist[Math.min(255, Math.max(0, Math.round(l)))]++;
  }
  const total = w * h;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = i; }
  }
  const rawMask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) rawMask[i] = lum[i] > thr ? 1 : 0;
  // Componente conectado más grande (4-vecinos)
  const label = new Int32Array(w * h);
  let bestSize = 0, bestLabel = 0, cur = 0;
  const stack = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!rawMask[i] || label[i]) continue;
    cur++;
    let sp = 0, size = 0;
    stack[sp++] = i; label[i] = cur;
    while (sp) {
      const p = stack[--sp]; size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && rawMask[p - 1] && !label[p - 1]) { label[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && rawMask[p + 1] && !label[p + 1]) { label[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && rawMask[p - w] && !label[p - w]) { label[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && rawMask[p + w] && !label[p + w]) { label[p + w] = cur; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestLabel = cur; }
  }
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = label[i] === bestLabel ? 1 : 0;
  return { mask, area: bestSize, w, h };
}

function convexHull(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}
function polyArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(a) / 2;
}

function analyze(pngBuf) {
  const seg = segment(decodePng(pngBuf));
  const { mask, w, h } = seg;
  const area = seg.area;
  if (!area) return null;
  let cx = 0, cy = 0, minX = w, maxX = 0, minY = h, maxY = 0;
  const boundary = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!mask[i]) continue;
    cx += x; cy += y;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (x === 0 || !mask[i - 1] || x === w - 1 || !mask[i + 1] || y === 0 || !mask[i - w] || y === h - 1 || !mask[i + w]) boundary.push([x, y]);
  }
  cx /= area; cy /= area;
  const hull = convexHull(boundary.map(p => [p[0] + 0.5, p[1] + 0.5]));
  const hullArea = polyArea(hull);
  const solidity = area / (hullArea || 1);

  const N = 360;
  const r = new Float32Array(N);
  const maxR = Math.hypot(w, h);
  for (let k = 0; k < N; k++) {
    const a = (k / N) * Math.PI * 2;
    const dx = Math.cos(a), dy = Math.sin(a);
    let rr = 0;
    for (let t = 0.5; t < maxR; t += 0.5) {
      const x = Math.round(cx + dx * t), y = Math.round(cy + dy * t);
      if (x < 0 || y < 0 || x >= w || y >= h) break;
      if (mask[y * w + x]) rr = t; else break;
    }
    r[k] = rr;
  }
  let rSum = 0; for (let k = 0; k < N; k++) rSum += r[k];
  const rMean = rSum / N;
  let rVar = 0; for (let k = 0; k < N; k++) rVar += (r[k] - rMean) ** 2;
  const radialCv = Math.sqrt(rVar / N) / (rMean || 1);

  const corr = (shift) => { let s = 0; for (let k = 0; k < N; k++) s += (r[k] - rMean) * (r[(k + shift) % N] - rMean); return s / N; };
  const c0 = corr(0) || 1e-9;
  const ac = (n) => corr(Math.round(N / n)) / c0;

  // picos radiales suavizados
  const smooth = new Float32Array(N);
  for (let k = 0; k < N; k++) { let s = 0; for (let d = -2; d <= 2; d++) s += r[(k + d + N) % N]; smooth[k] = s / 5; }
  const peaks = [];
  for (let k = 0; k < N; k++) {
    let isMax = true;
    for (let d = -8; d <= 8; d++) { if (d && smooth[(k + d + N) % N] > smooth[k]) { isMax = false; break; } }
    if (!isMax) continue;
    let mn = Infinity; for (let d = -35; d <= 35; d++) mn = Math.min(mn, smooth[(k + d + N) % N]);
    peaks.push({ k, angle: k, val: smooth[k], prom: smooth[k] - mn });
  }
  const merged = [];
  for (const p of peaks) {
    const last = merged[merged.length - 1];
    if (last && p.k - last.k < 12) { if (p.val > last.val) { last.k = p.k; last.val = p.val; last.angle = p.k; last.prom = Math.max(last.prom, p.prom); } }
    else merged.push({ ...p });
  }
  if (merged.length > 1 && (merged[0].k + N - merged[merged.length - 1].k) < 12) {
    if (merged[0].val >= merged[merged.length - 1].val) merged.pop(); else merged.shift();
  }
  const strong = merged.filter(p => p.prom > 0.06 * rMean);
  const cornerAngles = strong.map(p => p.k);

  return {
    area, solidity, radialCv,
    rMean, rMax: Math.max(...r), rMin: Math.min(...r),
    peaks: cornerAngles, nPeaks: cornerAngles.length,
    ac: { 2: ac(2), 3: ac(3), 4: ac(4), 5: ac(5), 6: ac(6), 8: ac(8) },
    cornerAngles, bbox: [maxX - minX + 1, maxY - minY + 1],
  };
}

// Prototipos medidos sobre captchas reales (invariantes a rotación/escala)
const PROTOS = {
  circle:   { sol: 1.006, cv: 0.006, nP: 0,   ac3: 0.00, ac4: 0.00, ac5: 0.00, ac6: 0.00 },
  hexagon:  { sol: 1.002, cv: 0.044, nP: 6,   ac3: 0.985, ac4: -0.83, ac5: 0.21, ac6: 0.98 },
  triangle: { sol: 1.003, cv: 0.215, nP: 3,   ac3: 1.00, ac4: -0.11, ac5: -0.63, ac6: -0.73 },
  heart:    { sol: 0.986, cv: 0.103, nP: 3,   ac3: 0.61, ac4: -0.12, ac5: -0.65, ac6: -0.78 },
  square:   { sol: 1.002, cv: 0.106, nP: 4,   ac3: -0.465, ac4: 1.00, ac5: 0.19, ac6: -0.465, square: true, cornerOff: 45 },
  diamond:  { sol: 1.002, cv: 0.106, nP: 4,   ac3: -0.465, ac4: 1.00, ac5: 0.19, ac6: -0.465, square: true, cornerOff: 0 },
  star:     { sol: 0.568, cv: 0.244, nP: 5,   ac3: -0.46, ac4: -0.06, ac5: 1.00, ac6: 0.39 },
  cross:    { sol: 0.727, cv: 0.258, nP: 8.5, ac3: -0.47, ac4: 1.00, ac5: 0.22, ac6: -0.47 },
};

function cornerOffset(f) {
  // distancia angular mínima de las esquinas al eje X (0/90/180/270)
  if (!f.cornerAngles.length) return 45;
  let s = 0, n = 0;
  for (const a of f.cornerAngles) {
    const m = ((a % 90) + 90) % 90;
    s += Math.min(m, 90 - m); n++;
  }
  return s / n;
}

function distance(f, shape) {
  const p = PROTOS[shape];
  if (!p) throw new Error('forma desconocida: ' + shape);
  let d = 0;
  d += ((f.solidity - p.sol) / 0.04) ** 2 * 0.6;
  d += ((f.radialCv - p.cv) / 0.03) ** 2 * 1.0;
  d += ((f.nPeaks - p.nP) / 1.5) ** 2 * 1.2;
  const wAc = f.radialCv < 0.02 ? 0.15 : 1.0; // en círculos la autocorrelación es ruido
  for (const k of ['3', '4', '5', '6']) {
    d += ((f.ac[k] - p[k === '3' ? 'ac3' : k === '4' ? 'ac4' : k === '5' ? 'ac5' : 'ac6']) / 0.12) ** 2 * wAc;
  }
  if (p.square) {
    const isQuad = f.ac[4] > 0.7 && (f.nPeaks === 4 || f.nPeaks === 5);
    if (isQuad) {
      const off = cornerOffset(f);
      // square: esquinas cerca de 45° (entre 25 y 65); diamond: cerca de 0/90 (0..20)
      d += ((off - p.cornerOff) / 12) ** 2 * 1.5;
    } else {
      d += 4; // no es un cuadrilátero
    }
  }
  return d;
}

function classify(f) {
  let best = null, bestD = Infinity;
  const scores = {};
  for (const shape of Object.keys(PROTOS)) {
    const d = distance(f, shape);
    scores[shape] = d;
    if (d < bestD) { bestD = d; best = shape; }
  }
  return { shape: best, distance: bestD, scores };
}

/** Elige, entre las fichas analizadas, la que más se parece al target. */
function pickTarget(features, target) {
  const t = String(target || '').toLowerCase();
  let best = -1, bestD = Infinity;
  const ranked = [];
  features.forEach((f, i) => {
    if (!f) return;
    const d = distance(f, t);
    ranked.push({ i, d });
    if (d < bestD) { bestD = d; best = i; }
  });
  ranked.sort((a, b) => a.d - b.d);
  return { index: best, distance: bestD, ranked };
}

module.exports = { decodePng, analyze, classify, distance, pickTarget, PROTOS, SHAPES: Object.keys(PROTOS) };
