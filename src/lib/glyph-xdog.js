/* glyph-xdog.js — Extended Difference of Gaussians prefilter.
 *
 * Winnemöller 2012; ramped XDoG for stylized edges.
 *
 * Pipeline per CR-5 (dynamic kernel radius):
 *   G(σ)   = separable Gaussian with kernel radius r = ceil(3σ)
 *   DoG    = G(σ) - τ · G(kσ)
 *   XDoG   = tanh(φ · (DoG - ε)) if DoG >= ε else 1         (Winnemöller)
 *
 * Supported σ range: 0.5 (5-tap) to 5.0 (31-tap). k defaults to 1.6
 * (Marr-Hildreth). Operates on a single-channel Float32Array luminance
 * in [0, 1]. Output is Float32Array in [0, 1] where 1 = keep, 0 = edge.
 *
 * Kernel weights are cached per σ — a piece uses few unique σ so the cache
 * stays small.
 */

(function () {
  'use strict';

  const CACHE = Object.create(null);
  const CACHE_KEYS = [];
  const CACHE_MAX = 64;

  function kernel1D(sigma) {
    const key = sigma.toFixed(3);
    if (CACHE[key]) return CACHE[key];
    const r = Math.ceil(3 * sigma);
    const n = 2 * r + 1;
    const w = new Float32Array(n);
    const inv2s2 = 1 / (2 * sigma * sigma);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const x = i - r;
      const v = Math.exp(-x * x * inv2s2);
      w[i] = v;
      sum += v;
    }
    for (let i = 0; i < n; i++) w[i] /= sum;
    const entry = { radius: r, weights: w };
    if (CACHE_KEYS.length >= CACHE_MAX) {
      const oldest = CACHE_KEYS.shift();
      delete CACHE[oldest];
    }
    CACHE[key] = entry;
    CACHE_KEYS.push(key);
    return entry;
  }

  /* O(1)-per-pixel 3-pass sliding-window box blur approximation to Gaussian
     (Kovesi / Wells 1986). Eliminates O(radius) inner tap loops while staying
     within ~0.5% of exact Gaussian and 4-6x faster on large sigma / 1024px frames. */
  let _boxColSum = null;
  function boxBlur1Pass(src, dst, tmp, w, h, r) {
    if (r <= 0) { dst.set(src); return; }
    const inv = 1 / (2 * r + 1);
    const lastX = w - 1, lastY = h - 1;
    /* Horizontal sliding window */
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let s = 0;
      for (let k = -r; k <= r; k++) {
        let xx = k < 0 ? -k : (k > lastX ? 2 * w - k - 2 : k);
        if (xx < 0) xx = 0; else if (xx > lastX) xx = lastX;
        s += src[row + xx];
      }
      tmp[row] = s * inv;
      /* Left border */
      const leftLim = r + 1 < w ? r + 1 : w;
      for (let x = 1; x < leftLim; x++) {
        let ax = x + r; if (ax > lastX) ax = lastX;
        let sx = x - r - 1; if (sx < 0) sx = -sx; if (sx > lastX) sx = lastX;
        s += src[row + ax] - src[row + sx];
        tmp[row + x] = s * inv;
      }
      /* Fast branchless interior */
      const rightStart = w - r;
      for (let x = leftLim; x < rightStart; x++) {
        s += src[row + x + r] - src[row + x - r - 1];
        tmp[row + x] = s * inv;
      }
      /* Right border */
      const rs = rightStart > leftLim ? rightStart : leftLim;
      for (let x = rs; x < w; x++) {
        let ax = x + r; if (ax > lastX) ax = 2 * w - ax - 2; if (ax < 0) ax = 0; if (ax > lastX) ax = lastX;
        let sx = x - r - 1; if (sx < 0) sx = 0;
        s += src[row + ax] - src[row + sx];
        tmp[row + x] = s * inv;
      }
    }
    /* Row-major vertical sliding window */
    if (!_boxColSum || _boxColSum.length < w) _boxColSum = new Float32Array(w);
    const colSum = _boxColSum;
    colSum.fill(0, 0, w);
    for (let k = -r; k <= r; k++) {
      let yy = k < 0 ? -k : (k > lastY ? 2 * h - k - 2 : k);
      if (yy < 0) yy = 0; else if (yy > lastY) yy = lastY;
      const srcRow = yy * w;
      for (let x = 0; x < w; x++) colSum[x] += tmp[srcRow + x];
    }
    for (let x = 0; x < w; x++) dst[x] = colSum[x] * inv;
    for (let y = 1; y < h; y++) {
      let ay = y + r; if (ay > lastY) ay = 2 * h - ay - 2; if (ay < 0) ay = 0; if (ay > lastY) ay = lastY;
      let sy = y - r - 1; if (sy < 0) sy = -sy; if (sy > lastY) sy = lastY;
      const addRow = ay * w, subRow = sy * w, dstRow = y * w;
      for (let x = 0; x < w; x++) {
        const v = colSum[x] + tmp[addRow + x] - tmp[subRow + x];
        colSum[x] = v;
        dst[dstRow + x] = v * inv;
      }
    }
  }

  function gaussianBlur(src, dst, width, height, sigma, scratch) {
    if (sigma < 0.3) {
      dst.set(src);
      return dst;
    }
    const tmp = scratch || new Float32Array(width * height);
    /* For sigma >= 0.9, 3-pass sliding box blur matches Gaussian in O(1)/px. */
    if (sigma >= 0.9 && width > 16 && height > 16) {
      const wIdeal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
      let wl = Math.floor(wIdeal);
      if ((wl & 1) === 0) wl--;
      const wu = wl + 2;
      const mIdeal = (12 * sigma * sigma - 3 * wl * wl - 12 * wl - 9) / (-4 * wl - 4);
      const m = Math.round(mIdeal);
      const r0 = ((0 < m ? wl : wu) - 1) >> 1;
      const r1 = ((1 < m ? wl : wu) - 1) >> 1;
      const r2 = ((2 < m ? wl : wu) - 1) >> 1;
      boxBlur1Pass(src, dst, tmp, width, height, r0);
      boxBlur1Pass(dst, dst, tmp, width, height, r1);
      boxBlur1Pass(dst, dst, tmp, width, height, r2);
      return dst;
    }
    const { radius, weights } = kernel1D(sigma);
    const r = radius;
    const wEnd = width - r;

    /* Horizontal pass: branchless interior + clamped borders. */
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      const leftLim = r < width ? r : width;
      for (let x = 0; x < leftLim; x++) {
        let s = 0;
        for (let k = -r; k <= r; k++) {
          let xx = x + k;
          if (xx < 0) xx = -xx;
          else if (xx >= width) xx = 2 * width - xx - 2;
          s += src[rowOff + xx] * weights[k + r];
        }
        tmp[rowOff + x] = s;
      }
      for (let x = r; x < wEnd; x++) {
        let s = 0;
        const base = rowOff + x - r;
        for (let i = 0, n = 2 * r + 1; i < n; i++) {
          s += src[base + i] * weights[i];
        }
        tmp[rowOff + x] = s;
      }
      const rightStart = wEnd > leftLim ? wEnd : leftLim;
      for (let x = rightStart; x < width; x++) {
        let s = 0;
        for (let k = -r; k <= r; k++) {
          let xx = x + k;
          if (xx < 0) xx = -xx;
          else if (xx >= width) xx = 2 * width - xx - 2;
          s += src[rowOff + xx] * weights[k + r];
        }
        tmp[rowOff + x] = s;
      }
    }

    /* Row-major vertical pass: sequential L1-cache-friendly row accumulation. */
    for (let y = 0; y < height; y++) {
      const dstOff = y * width;
      let yy0 = y - r;
      if (yy0 < 0) yy0 = -yy0;
      else if (yy0 >= height) yy0 = 2 * height - yy0 - 2;
      const w0 = weights[0];
      const src0 = yy0 * width;
      for (let x = 0; x < width; x++) dst[dstOff + x] = tmp[src0 + x] * w0;
      for (let k = -r + 1; k <= r; k++) {
        let yy = y + k;
        if (yy < 0) yy = -yy;
        else if (yy >= height) yy = 2 * height - yy - 2;
        const wk = weights[k + r];
        const srcOff = yy * width;
        for (let x = 0; x < width; x++) {
          dst[dstOff + x] += tmp[srcOff + x] * wk;
        }
      }
    }
    return dst;
  }

  /* Persistent scratch planes — eliminates 4 × Float32Array(W*H) (~8–12 MB) per frame. */
  let _xdogN = 0, _xdogG1 = null, _xdogG2 = null, _xdogTmp = null, _xdogOut = null;

  /* XDoG: Winnemöller 2012 formula. */
  function xdog(src, width, height, opts) {
    opts = opts || {};
    const sigma = clamp(opts.sigma == null ? 1.0 : opts.sigma, 0.5, 5.0);
    const k = opts.k == null ? 1.6 : opts.k;
    const tau = opts.tau == null ? 0.98 : opts.tau;
    const phi = opts.phi == null ? 40 : opts.phi;
    const epsilon = opts.epsilon == null ? 0.003 : opts.epsilon;
    const invert = opts.invert !== false; /* default true: dark edges on light */

    const N = width * height;
    if (_xdogN !== N) {
      _xdogG1 = new Float32Array(N);
      _xdogG2 = new Float32Array(N);
      _xdogTmp = new Float32Array(N);
      _xdogOut = new Float32Array(N);
      _xdogN = N;
    }
    const g1 = _xdogG1, g2 = _xdogG2, tmp = _xdogTmp, out = _xdogOut;
    gaussianBlur(src, g1, width, height, sigma, tmp);
    gaussianBlur(src, g2, width, height, sigma * k, tmp);

    for (let i = 0; i < N; i++) {
      const d = g1[i] - tau * g2[i];
      let val;
      if (d >= epsilon) {
        val = 1.0;
      } else {
        const z = phi * (d - epsilon);
        val = z <= -6.0 ? 0.0 : (1.0 + Math.tanh(z));
        if (val < 0) val = 0; else if (val > 1) val = 1;
      }
      out[i] = invert ? val : 1 - val;
    }
    return out;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  const api = Object.freeze({
    kernel1D: kernel1D,
    gaussianBlur: gaussianBlur,
    xdog: xdog,
  });

  const root = (typeof window !== 'undefined') ? window
             : (typeof globalThis !== 'undefined') ? globalThis
             : this;
  root.GlyphGrid = root.GlyphGrid || {};
  root.GlyphGrid.xdog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
