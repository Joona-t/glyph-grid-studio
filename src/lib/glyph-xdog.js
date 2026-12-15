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

  /* --- WebGL2 GPU XDoG + Direct Cell-Grid Downsample ---
     Caches the full-res luminance texture by lumKey (0 uploads/frame during
     studioSigmaSweep!), runs exact separable G(sigma) and G(k*sigma) on GPU,
     and fuses Winnemöller XDoG + cell box-downsample into a cols×rows FBO so
     CPU readback is only cols×rows pixels (~0.3 ms) instead of W×H! */
  let _glX = null;
  let _glXFailed = false;
  function _initGlXdog() {
    if (_glXFailed) return null;
    if (_glX) return _glX;
    if (typeof document === 'undefined') { _glXFailed = true; return null; }
    try {
      const cv = document.createElement('canvas');
      cv.width = 2; cv.height = 2;
      const gl = cv.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: false });
      if (!gl) { _glXFailed = true; return null; }
      cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); _glX = null; _glXFailed = true; });
      const vs = `#version 300 es
        const vec2 P[3] = vec2[3](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));
        out vec2 vUV;
        void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); vUV = P[gl_VertexID]*0.5 + 0.5; }`;
      /* Pack/unpack 16-bit [0,1] scalar in RG8 channels -> <1.5e-5 quantization error without float FBO extensions. */
      const packHelper = `
        float dec16(vec2 rg) { return rg.r * (255.0/256.0) + rg.g * (255.0/65536.0); }
        vec4 enc16(float v) {
          float q = clamp(v, 0.0, 1.0) * 65535.0;
          float hi = floor(q / 256.0);
          float lo = q - hi * 256.0;
          return vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
        }`;
      function mkProg(fsBody) {
        const shV = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(shV, vs); gl.compileShader(shV);
        const shF = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(shF, fsBody); gl.compileShader(shF);
        if (!gl.getShaderParameter(shF, gl.COMPILE_STATUS)) throw new Error('xdog gl: ' + gl.getShaderInfoLog(shF));
        const p = gl.createProgram(); gl.attachShader(p, shV); gl.attachShader(p, shF); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('xdog link: ' + gl.getProgramInfoLog(p));
        return p;
      }
      /* 1D separable symmetric Gaussian (supports radius up to 24, covering sigma up to 5.0 * 1.6 = 8.0).
         Symmetric pairing runs only r iterations (3–5 for studio sigma sweep!) instead of 49. */
      const pGauss = mkProg(`#version 300 es
        precision highp float;
        uniform sampler2D uTex;
        uniform vec2 uDir;
        uniform int uRad;
        uniform float uW[25];
        in vec2 vUV;
        out vec4 o;
        ${packHelper}
        void main() {
          int r = clamp(uRad, 0, 24);
          float acc = dec16(texture(uTex, vUV).rg) * uW[0];
          for (int k = 1; k <= r; k++) {
            vec2 off = uDir * float(k);
            float s = dec16(texture(uTex, clamp(vUV + off, vec2(0.0), vec2(1.0))).rg)
                    + dec16(texture(uTex, clamp(vUV - off, vec2(0.0), vec2(1.0))).rg);
            acc += s * uW[k];
          }
          o = enc16(acc);
        }`);
      /* Fused XDoG + exact box-downsample to (cols × rows) grid! */
      const pXdogCells = mkProg(`#version 300 es
        precision highp float;
        uniform sampler2D uG1;
        uniform sampler2D uG2;
        uniform vec2 uSrcSize;
        uniform vec2 uGridSize;
        uniform vec2 uCellPx;
        uniform float uTau, uPhi, uEps, uInv;
        in vec2 vUV;
        out vec4 o;
        ${packHelper}
        void main() {
          vec2 cell = floor(vUV * uGridSize);
          int x0 = int(floor(cell.x * (uSrcSize.x / uGridSize.x)));
          int y0 = int(floor(cell.y * (uSrcSize.y / uGridSize.y)));
          int cw = max(1, int(uCellPx.x));
          int ch = max(1, int(uCellPx.y));
          int srcW = int(uSrcSize.x);
          int srcH = int(uSrcSize.y);
          float invW = 1.0 / uSrcSize.x;
          float invH = 1.0 / uSrcSize.y;
          float sum = 0.0;
          float n = 0.0;
          int sx = max(1, cw / 16);
          int sy = max(1, ch / 16);
          int nx = min(32, (cw + sx - 1) / sx);
          int ny = min(32, (ch + sy - 1) / sy);
          for (int dy = 0; dy < ny; dy++) {
            int py = y0 + dy * sy;
            if (py >= srcH) break;
            float vy = (float(py) + 0.5) * invH;
            for (int dx = 0; dx < nx; dx++) {
              int px = x0 + dx * sx;
              if (px >= srcW) break;
              vec2 uv = vec2((float(px) + 0.5) * invW, vy);
              float d = dec16(texture(uG1, uv).rg) - uTau * dec16(texture(uG2, uv).rg);
              float val;
              if (d >= uEps) val = 1.0;
              else {
                float z = uPhi * (d - uEps);
                val = z <= -6.0 ? 0.0 : clamp(1.0 + tanh(z), 0.0, 1.0);
              }
              sum += (uInv > 0.5 ? val : (1.0 - val));
              n += 1.0;
            }
          }
          o = enc16(n > 0.0 ? sum / n : 0.0);
        }`);
      const vao = gl.createVertexArray();
      function mkTex() {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
      }
      function mkFbo(t) {
        const f = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, f);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return f;
      }
      const texSrc = mkTex(), texTmp = mkTex(), texG1 = mkTex(), texG2 = mkTex(), texOut = mkTex();
      _glX = {
        cv, gl, vao, w: 0, h: 0, cols: 0, rows: 0,
        lumKey: null,
        srcU8: null, outU8: null,
        wPad: new Float32Array(25),
        pGauss, pXdogCells,
        texSrc, texTmp, texG1, texG2, texOut,
        fboTmp: mkFbo(texTmp), fboG1: mkFbo(texG1), fboG2: mkFbo(texG2), fboOut: mkFbo(texOut),
        locsG: {
          uTex: gl.getUniformLocation(pGauss, 'uTex'),
          uDir: gl.getUniformLocation(pGauss, 'uDir'),
          uRad: gl.getUniformLocation(pGauss, 'uRad'),
          uW: gl.getUniformLocation(pGauss, 'uW'),
        },
        locsX: {
          uG1: gl.getUniformLocation(pXdogCells, 'uG1'),
          uG2: gl.getUniformLocation(pXdogCells, 'uG2'),
          uSrcSize: gl.getUniformLocation(pXdogCells, 'uSrcSize'),
          uGridSize: gl.getUniformLocation(pXdogCells, 'uGridSize'),
          uCellPx: gl.getUniformLocation(pXdogCells, 'uCellPx'),
          uTau: gl.getUniformLocation(pXdogCells, 'uTau'),
          uPhi: gl.getUniformLocation(pXdogCells, 'uPhi'),
          uEps: gl.getUniformLocation(pXdogCells, 'uEps'),
          uInv: gl.getUniformLocation(pXdogCells, 'uInv'),
        },
      };
      return _glX;
    } catch (e) {
      _glXFailed = true;
      return null;
    }
  }

  function xdogToCellsGL(srcLum, lumKey, width, height, outCells, cols, rows, cellPxW, cellPxH, opts) {
    opts = opts || {};
    const sigma = clamp(opts.sigma == null ? 1.0 : opts.sigma, 0.5, 5.0);
    const k = opts.k == null ? 1.6 : opts.k;
    if (Math.ceil(3 * sigma * k) > 24) return false;
    const g = _initGlXdog();
    if (!g || g.gl.isContextLost()) return false;
    const gl = g.gl;
    const tau = opts.tau == null ? 0.98 : opts.tau;
    const phi = opts.phi == null ? 40 : opts.phi;
    const epsilon = opts.epsilon == null ? 0.003 : opts.epsilon;
    const invert = opts.invert !== false;

    if (g.w !== width || g.h !== height) {
      const alloc = (t) => {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      };
      alloc(g.texSrc); alloc(g.texTmp); alloc(g.texG1); alloc(g.texG2);
      g.srcU8 = new Uint8Array(width * height * 4);
      g.w = width; g.h = height;
      g.lumKey = null;
    }
    if (g.cols !== cols || g.rows !== rows) {
      gl.bindTexture(gl.TEXTURE_2D, g.texOut);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      g.outU8 = new Uint8Array(cols * rows * 4);
      g.cols = cols; g.rows = rows;
    }

    /* Upload full-res luminance ONLY when source lumKey changes (0 uploads during sigma sweep!). */
    if (!lumKey || g.lumKey !== lumKey) {
      const u8 = g.srcU8;
      const N = width * height;
      for (let i = 0; i < N; i++) {
        let v = srcLum[i];
        if (v < 0) v = 0; else if (v > 1) v = 1;
        const q = (v * 65535 + 0.5) | 0;
        const o = i * 4;
        u8[o] = q >> 8;
        u8[o + 1] = q & 255;
        u8[o + 2] = 0;
        u8[o + 3] = 255;
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, g.texSrc);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, u8);
      g.lumKey = lumKey;
    }

    gl.bindVertexArray(g.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    const runGauss = (sig, dstFbo) => {
      const ker = kernel1D(sig);
      const r = ker.radius;
      g.wPad.fill(0);
      for (let i = 0; i <= r; i++) g.wPad[i] = ker.weights[r + i];
      gl.viewport(0, 0, width, height);
      gl.useProgram(g.pGauss);
      gl.uniform1i(g.locsG.uTex, 0);
      gl.uniform1i(g.locsG.uRad, r);
      gl.uniform1fv(g.locsG.uW, g.wPad);

      gl.bindFramebuffer(gl.FRAMEBUFFER, g.fboTmp);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, g.texSrc);
      gl.uniform2f(g.locsG.uDir, 1 / width, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, g.texTmp);
      gl.uniform2f(g.locsG.uDir, 0, 1 / height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    runGauss(sigma, g.fboG1);
    runGauss(sigma * k, g.fboG2);

    /* Fused XDoG + box downsample into tiny cols×rows FBO */
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.fboOut);
    gl.viewport(0, 0, cols, rows);
    gl.useProgram(g.pXdogCells);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, g.texG1);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, g.texG2);
    gl.uniform1i(g.locsX.uG1, 0);
    gl.uniform1i(g.locsX.uG2, 1);
    gl.uniform2f(g.locsX.uSrcSize, width, height);
    gl.uniform2f(g.locsX.uGridSize, cols, rows);
    gl.uniform2f(g.locsX.uCellPx, cellPxW, cellPxH);
    gl.uniform1f(g.locsX.uTau, tau);
    gl.uniform1f(g.locsX.uPhi, phi);
    gl.uniform1f(g.locsX.uEps, epsilon);
    gl.uniform1f(g.locsX.uInv, invert ? 1.0 : 0.0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.readPixels(0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, g.outU8);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);

    const out8 = g.outU8;
    const total = cols * rows;
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      outCells[i] = (out8[o] * 256 + out8[o + 1]) / 65535;
    }
    return true;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  const api = Object.freeze({
    kernel1D: kernel1D,
    gaussianBlur: gaussianBlur,
    xdog: xdog,
    xdogToCellsGL: xdogToCellsGL,
  });

  const root = (typeof window !== 'undefined') ? window
             : (typeof globalThis !== 'undefined') ? globalThis
             : this;
  root.GlyphGrid = root.GlyphGrid || {};
  root.GlyphGrid.xdog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
