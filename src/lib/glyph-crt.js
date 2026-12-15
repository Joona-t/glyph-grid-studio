/* glyph-crt.js — CRT post-process chain (CPU path).
 *
 * Ordered chain applied AFTER glyph draw, BEFORE record:
 *
 *   1. phosphor decay — blend previous frame by decayFactor (stateful)
 *   2. halation       — extract bright threshold, blur, add
 *   3. bloom          — same but broader, additive
 *   4. scanlines      — multiplicative darken of alternating rows
 *   5. chromatic aberration — clamped per-channel x offset (CR-9)
 *   6. barrel distortion  — light radial warp (sample with bilerp)
 *   7. vignette       — radial darken at edges
 *
 * Each stage honors its own CONFIG.postprocess.<stage>.enabled switch.
 *
 * State (phosphor decay) is stored in a persistent Float32 RGB buffer. The
 * caller must warm up N frames before recording (CR-8) — this lib exposes
 * prerollFrames(n, canvas) that runs N phosphor-decay iterations without
 * committing to the screen.
 *
 * Reduced motion: when opts.prefersReducedMotion is true, animated stages
 * (scanline subpixel shift, phosphor decay, chromatic wobble) become static.
 *
 * All stages take and return ImageData (8-bit RGBA). Internal math uses
 * linear-light where needed (halation/bloom blur; linear in linear out).
 */

(function () {
  'use strict';

  /* OPT-016 — persistent Float32 scratch buffers for boxBlurLinear + applyBloom.
     Grow-only; only re-allocate on canvas resize (rare). Single-threaded JS +
     synchronous applyChain guarantees no concurrent reuse. Bit-exact: buffers
     are fully overwritten before being read in every call path. */
  let _crtBlurOut = null;
  let _crtBlurTmp = null;
  let _bloomLinBuf = null;
  /* OPT-103 — persistent Uint8ClampedArray scratch buffers for
   * applyChromaticAberration + applyBarrel. Both functions need a frozen
   * snapshot of rgba to read original pixels while writing in-place. Per-call
   * allocation of a ~2 MB Uint8ClampedArray on each (4 MB/frame combined on
   * cfg-postproc-heavy) was pure GC pressure. Two separate buffers preserve
   * the chromatic→barrel order-of-operations exactly. */
  let _chromaticSrcBuf = null;
  let _barrelSrcBuf = null;
  /* OPT-200 — persistent Float32 grid of normalized radial distances for
   * applyVignette. Eliminates ~516K Math.hypot calls/frame on 1024×504. The
   * grid stores r = hypot(x - cx, y - cy) / maxR for every pixel; rebuilt
   * only when canvas dimensions change. Same lazy-grow pattern as the
   * OPT-018/OPT-100 LUTs and OPT-103 scratch buffers. */
  let _vignetteDistGrid = null;
  let _vignetteGridW = 0, _vignetteGridH = 0;

  /* F9 (OPT-018) — 256-entry Float64 LUT for srgbToLinear.
   *
   * `srgbToLinear` runs ~6.2M times/frame on cfg-postproc-heavy (applyBloom
   * × 2 for halation + bloom, 6 calls/pixel × 516096 pixels). All call sites
   * pass an integer byte 0-255 (Uint8ClampedArray slot), so the input domain
   * is fully quantized to 256 values.
   *
   * Bit-exact verified: for every i in 0..255, _SRGB_TO_LINEAR_LUT[i] is
   * computed with the same IEEE 754 double-precision formula as the original
   * srgbToLinear(i). Float64Array stores doubles, so the LUT lookup returns
   * the exact same bit pattern as direct computation. 256/256 identical,
   * max diff = 0 — confirmed empirically with `node -e ...` in the
   * ship-cycle workflow.
   *
   * `linearToSrgb` (line 38) is NOT changed — its input is a sum of linear
   * floats, not quantized to 256 values.
   */
  const _SRGB_TO_LINEAR_LUT = (function () {
    const lut = new Float64Array(256);
    for (let i = 0; i < 256; i++) {
      const s = i / 255;
      lut[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }
    return lut;
  })();

  // HOT-PATH: ~6.2M calls/frame on cfg-postproc-heavy. LUT lookup eliminates
  // Math.pow entirely. Input is always a Uint8ClampedArray byte (0-255).
  function srgbToLinear(c) {
    return _SRGB_TO_LINEAR_LUT[c < 0 ? 0 : c > 255 ? 255 : (c | 0)];
  }

  /* OPT-100 — 1024-entry Uint8ClampedArray LUT for linearToSrgb.
   *
   * `linearToSrgb` runs ~9.2M times/frame on cfg-postproc-heavy across
   * applyBloom (halation + bloom: 3 calls/pixel × 2 stages), applyPhosphorDecay,
   * applyVignette, and applyGodRays. Input is a non-quantized linear float; the
   * output is always clamped to a 0..255 integer byte before being written back
   * into a Uint8ClampedArray. A 1024-bin precomputed table maps input bins
   * (linear in [0,1]) directly to output bytes, eliminating Math.pow from the
   * hot path. Quantization error is bounded by ~1/1024 of the linear input
   * range — sub-visual and SSIM-gated.
   *
   * Measured: -50.97ms/frame geomean across 5 configs (cfg-postproc-heavy
   * -67.28ms = -43%); SSIM 0.9876 vs 0.985 floor. See ITER-100 entry in
   * BUGS_AND_ITERATIONS.md.
   */
  const _LINEAR_TO_SRGB_LUT = (function () {
    const lut = new Uint8ClampedArray(1024);
    for (let i = 0; i < 1024; i++) {
      const lin = i / 1023;
      const v = lin <= 0.0031308 ? 12.92 * lin : 1.055 * Math.pow(lin, 1 / 2.4) - 0.055;
      lut[i] = Math.round(v * 255);
    }
    return lut;
  })();

  function linearToSrgb(c) {
    return _LINEAR_TO_SRGB_LUT[c < 0 ? 0 : c > 1 ? 1023 : (c * 1023) | 0];
  }

  function makeState(w, h) {
    return {
      width: w,
      height: h,
      phosphor: new Float32Array(w * h * 3),  /* linear RGB */
      phosphorInit: false,
    };
  }

  /* --- 1. Phosphor decay --- */

  function applyPhosphorDecay(rgba, state, opts) {
    const decayFactor = opts.decayFactor == null ? 0.85 : opts.decayFactor;
    const N = rgba.length / 4;
    if (!state.phosphorInit) {
      for (let i = 0; i < N; i++) {
        state.phosphor[i * 3]     = srgbToLinear(rgba[i * 4]);
        state.phosphor[i * 3 + 1] = srgbToLinear(rgba[i * 4 + 1]);
        state.phosphor[i * 3 + 2] = srgbToLinear(rgba[i * 4 + 2]);
      }
      state.phosphorInit = true;
      return rgba;
    }
    for (let i = 0; i < N; i++) {
      const oldR = state.phosphor[i * 3];
      const oldG = state.phosphor[i * 3 + 1];
      const oldB = state.phosphor[i * 3 + 2];
      const newR = srgbToLinear(rgba[i * 4]);
      const newG = srgbToLinear(rgba[i * 4 + 1]);
      const newB = srgbToLinear(rgba[i * 4 + 2]);
      /* Max blend preserves bright trails without darkening live content.
       * OPT-202 — inline ternary replaces Math.max function dispatch. For
       * finite floats in [0, 1], `a >= b ? a : b` is bit-identical to
       * Math.max(a, b) and JIT-friendlier (no function call overhead). 1.5M
       * Math.max calls/frame eliminated on cfg-postproc-heavy with phosphorDecay. */
      const decayR = oldR * decayFactor;
      const decayG = oldG * decayFactor;
      const decayB = oldB * decayFactor;
      const blendR = newR >= decayR ? newR : decayR;
      const blendG = newG >= decayG ? newG : decayG;
      const blendB = newB >= decayB ? newB : decayB;
      state.phosphor[i * 3]     = blendR;
      state.phosphor[i * 3 + 1] = blendG;
      state.phosphor[i * 3 + 2] = blendB;
      rgba[i * 4]     = linearToSrgb(blendR);
      rgba[i * 4 + 1] = linearToSrgb(blendG);
      rgba[i * 4 + 2] = linearToSrgb(blendB);
    }
    return rgba;
  }

  /* --- Small box blur for bloom/halation (linear-light, separable). --- */

  /* Row-major vertical pass + branchless inner sliding window (~3x faster, cache-friendly). */
  let _crtColSum = null;
  function boxBlurLinear(src, w, h, radius) {
    const N = src.length;
    if (!_crtBlurOut || _crtBlurOut.length < N) {
      _crtBlurOut = new Float32Array(N);
      _crtBlurTmp = new Float32Array(N);
    }
    const rowStride = w * 3;
    if (!_crtColSum || _crtColSum.length < rowStride) {
      _crtColSum = new Float32Array(rowStride);
    }
    const out = _crtBlurOut, tmp = _crtBlurTmp, colSum = _crtColSum;
    const r = radius | 0;
    const invWindow = 1.0 / (r * 2 + 1);

    /* Horizontal pass — interleaved RGB per row (single pass over cache line). */
    const lastX = w - 1;
    for (let y = 0; y < h; y++) {
      const row = y * rowStride;
      let s0 = 0, s1 = 0, s2 = 0;
      for (let i = -r; i <= r; i++) {
        const xx = i < 0 ? 0 : (i > lastX ? lastX : i);
        const o = row + xx * 3;
        s0 += src[o]; s1 += src[o + 1]; s2 += src[o + 2];
      }
      tmp[row] = s0 * invWindow; tmp[row + 1] = s1 * invWindow; tmp[row + 2] = s2 * invWindow;
      for (let x = 1; x < w; x++) {
        const addX = (x + r > lastX ? lastX : x + r) * 3;
        const subX = (x - r - 1 < 0 ? 0 : x - r - 1) * 3;
        s0 += src[row + addX]     - src[row + subX];
        s1 += src[row + addX + 1] - src[row + subX + 1];
        s2 += src[row + addX + 2] - src[row + subX + 2];
        const o = row + x * 3;
        tmp[o] = s0 * invWindow; tmp[o + 1] = s1 * invWindow; tmp[o + 2] = s2 * invWindow;
      }
    }

    /* Row-major vertical sliding window — sequential memory access across each row. */
    colSum.fill(0, 0, rowStride);
    const lastY = h - 1;
    for (let i = -r; i <= r; i++) {
      const yy = i < 0 ? 0 : (i > lastY ? lastY : i);
      const srcRow = yy * rowStride;
      for (let k = 0; k < rowStride; k++) colSum[k] += tmp[srcRow + k];
    }
    for (let k = 0; k < rowStride; k++) out[k] = colSum[k] * invWindow;
    for (let y = 1; y < h; y++) {
      const addY = (y + r > lastY ? lastY : y + r) * rowStride;
      const subY = (y - r - 1 < 0 ? 0 : y - r - 1) * rowStride;
      const dstRow = y * rowStride;
      for (let k = 0; k < rowStride; k++) {
        const s = colSum[k] + tmp[addY + k] - tmp[subY + k];
        colSum[k] = s;
        out[dstRow + k] = s * invWindow;
      }
    }
    return out;
  }

  let _bloomSrcLinBuf = null;
  function applyBloom(rgba, w, h, opts) {
    const threshold = opts.threshold == null ? 0.75 : opts.threshold;
    const intensity = opts.intensity == null ? 0.5 : opts.intensity;
    const radius = opts.radius == null ? 6 : opts.radius;
    const N = rgba.length / 4;
    if (!_bloomLinBuf || _bloomLinBuf.length < N * 3) _bloomLinBuf = new Float32Array(N * 3);
    if (!_bloomSrcLinBuf || _bloomSrcLinBuf.length < N * 3) _bloomSrcLinBuf = new Float32Array(N * 3);
    const lin = _bloomLinBuf;
    const srcLin = _bloomSrcLinBuf;
    for (let i = 0; i < N; i++) {
      const o4 = i * 4, o3 = i * 3;
      const r = srgbToLinear(rgba[o4]);
      const g = srgbToLinear(rgba[o4 + 1]);
      const b = srgbToLinear(rgba[o4 + 2]);
      srcLin[o3] = r; srcLin[o3 + 1] = g; srcLin[o3 + 2] = b;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const over = luma - threshold;
      if (over > 0) {
        const scale = over / (luma > 1e-4 ? luma : 1e-4);
        lin[o3]     = r * scale;
        lin[o3 + 1] = g * scale;
        lin[o3 + 2] = b * scale;
      } else {
        lin[o3] = 0; lin[o3 + 1] = 0; lin[o3 + 2] = 0;
      }
    }
    const blurred = boxBlurLinear(lin, w, h, radius | 0);
    for (let i = 0; i < N; i++) {
      const o4 = i * 4, o3 = i * 3;
      rgba[o4]     = linearToSrgb(srcLin[o3]     + blurred[o3]     * intensity);
      rgba[o4 + 1] = linearToSrgb(srcLin[o3 + 1] + blurred[o3 + 1] * intensity);
      rgba[o4 + 2] = linearToSrgb(srcLin[o3 + 2] + blurred[o3 + 2] * intensity);
    }
    return rgba;
  }

  /* --- Scanlines --- */

  function applyScanlines(rgba, w, h, opts) {
    const intensity = opts.intensity == null ? 0.25 : opts.intensity;
    const period = Math.max(1, opts.period | 0 || 2);
    const phase = opts.phase || 0;
    for (let y = 0; y < h; y++) {
      const darken = ((y + phase) % period === 0) ? 1 : (1 - intensity);
      /* OPT-101 — bright rows (darken === 1) leave every pixel unchanged
       * (x * 1.0 === x for Uint8ClampedArray). At period=2 that's ~252 of
       * 504 rows × 1024 pixels × 3 channels = 774K no-op multiply-stores
       * per frame on cfg-postproc-heavy. Skip the inner loop. */
      if (darken === 1) continue;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i]     = rgba[i]     * darken;
        rgba[i + 1] = rgba[i + 1] * darken;
        rgba[i + 2] = rgba[i + 2] * darken;
      }
    }
    return rgba;
  }

  /* --- Chromatic aberration --- */

  function applyChromaticAberration(rgba, w, h, opts) {
    const maxOffset = opts.offset == null ? 0.5 : opts.offset;
    /* CR-9: clamp to <= 0.5 * cellSize in the caller's opts; caller should
       compute `offset` based on cellSize; we just obey. */
    const dx = Math.min(Math.max(-5, maxOffset), 5);
    /* OPT-204 — sub-pixel offsets round to 0 inside the loop (`Math.round(x - dx)`
     * with |dx| < 0.5 gives x), so every per-pixel write would be xr === xb === x
     * → output bytes identical to input. Skip the whole pass and the buffer
     * copy/alloc when this is provably a no-op. */
    if (Math.abs(dx) < 0.5) return rgba;
    /* OPT-103 — persistent scratch buffer; alloc only on first use or grow. */
    if (!_chromaticSrcBuf || _chromaticSrcBuf.length < rgba.length) {
      _chromaticSrcBuf = new Uint8ClampedArray(rgba.length);
    }
    _chromaticSrcBuf.set(rgba);
    const src = _chromaticSrcBuf;
    const dxi = Math.round(dx);
    const lastX = w - 1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const iDst = (row + x) * 4;
        let xr = x - dxi; if (xr < 0) xr = 0; else if (xr > lastX) xr = lastX;
        let xb = x + dxi; if (xb < 0) xb = 0; else if (xb > lastX) xb = lastX;
        rgba[iDst]     = src[(row + xr) * 4];
        rgba[iDst + 1] = src[iDst + 1];
        rgba[iDst + 2] = src[(row + xb) * 4 + 2];
      }
    }
    return rgba;
  }

  /* --- Barrel distortion (cached remap LUT) --- */
  let _barrelLut = null, _barrelLutKey = '';
  function applyBarrel(rgba, w, h, opts) {
    const strength = opts.strength == null ? 0.08 : opts.strength;
    if (!_barrelSrcBuf || _barrelSrcBuf.length < rgba.length) {
      _barrelSrcBuf = new Uint8ClampedArray(rgba.length);
    }
    _barrelSrcBuf.set(rgba);
    const src = _barrelSrcBuf;
    const key = w + 'x' + h + ':' + strength;
    if (_barrelLutKey !== key) {
      const N = w * h;
      if (!_barrelLut || _barrelLut.length < N) _barrelLut = new Int32Array(N);
      const cx = w / 2, cy = h / 2;
      const invMaxR2 = 1 / (cx * cx + cy * cy);
      for (let y = 0; y < h; y++) {
        const uy = y - cy;
        const uy2 = uy * uy;
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const ux = x - cx;
          const f = 1 + strength * (ux * ux + uy2) * invMaxR2;
          let ix = (cx + ux * f) | 0;
          let iy = (cy + uy * f) | 0;
          if (ix < 0) ix = 0; else if (ix >= w) ix = w - 1;
          if (iy < 0) iy = 0; else if (iy >= h) iy = h - 1;
          _barrelLut[row + x] = (iy * w + ix) * 4;
        }
      }
      _barrelLutKey = key;
    }
    const lut = _barrelLut;
    const N = w * h;
    for (let p = 0; p < N; p++) {
      const iSrc = lut[p];
      const iDst = p * 4;
      rgba[iDst]     = src[iSrc];
      rgba[iDst + 1] = src[iSrc + 1];
      rgba[iDst + 2] = src[iSrc + 2];
    }
    return rgba;
  }

  /* --- Vignette --- */

  function applyVignette(rgba, w, h, opts) {
    const strength = opts.strength == null ? 0.5 : opts.strength;
    if (!_vignetteDistGrid || _vignetteGridW !== w || _vignetteGridH !== h) {
      const cx = w / 2, cy = h / 2;
      const maxR = Math.hypot(cx, cy);
      _vignetteDistGrid = new Float32Array(w * h);
      _vignetteGridW = w; _vignetteGridH = h;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          _vignetteDistGrid[y * w + x] = Math.hypot(x - cx, y - cy) / maxR;
        }
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const r = _vignetteDistGrid[y * w + x];
        const darken = 1 - strength * r * r;
        const i = (y * w + x) * 4;
        rgba[i]     = rgba[i]     * darken;
        rgba[i + 1] = rgba[i + 1] * darken;
        rgba[i + 2] = rgba[i + 2] * darken;
      }
    }
    return rgba;
  }

  /* --- God rays (v2.1) --- */

  /* Simple radial-blur accumulator.  Traces `steps` samples from each
     pixel back toward `lightPos` (normalized), accumulates linear
     luminance above `threshold`, and adds the result to the pixel.
     O(W*H*steps); ~20M ops at 800x800x32 — fine for record mode. */
  let _godRaysLumBuf = null;
  function applyGodRays(rgba, w, h, opts) {
    const steps = Math.max(4, Math.min(96, opts.steps == null ? 32 : opts.steps));
    const strength = opts.strength == null ? 0.35 : opts.strength;
    const threshold = opts.threshold == null ? 0.6 : opts.threshold;
    const decay = opts.decay == null ? 0.96 : opts.decay;
    const lightPos = opts.lightPos || [0.5, 0.05];
    const lx = lightPos[0] * w;
    const ly = lightPos[1] * h;
    const tintHex = opts.color || null;
    let tintR = 1, tintG = 1, tintB = 1;
    if (tintHex && typeof tintHex === 'string') {
      const m = tintHex.match(/#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})/);
      if (m) {
        tintR = parseInt(m[1], 16) / 255;
        tintG = parseInt(m[2], 16) / 255;
        tintB = parseInt(m[3], 16) / 255;
      }
    }
    /* Precompute linear excess luma once in O(W*H) instead of 3x srgbToLinear inside the 32-step inner loop. */
    const N = w * h;
    if (!_godRaysLumBuf || _godRaysLumBuf.length < N) _godRaysLumBuf = new Float32Array(N);
    const overLum = _godRaysLumBuf;
    for (let i = 0; i < N; i++) {
      const o = i * 4;
      const lum = 0.2126 * srgbToLinear(rgba[o]) + 0.7152 * srgbToLinear(rgba[o + 1]) + 0.0722 * srgbToLinear(rgba[o + 2]);
      overLum[i] = lum > threshold ? (lum - threshold) : 0;
    }
    const invSteps = 1 / steps;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const dy = (ly - y) * invSteps;
      for (let x = 0; x < w; x++) {
        let accum = 0, weight = 1;
        const dx = (lx - x) * invSteps;
        let fx = x, fy = y;
        for (let s = 1; s <= steps; s++) {
          fx += dx; fy += dy;
          const sx = fx | 0, sy = fy | 0;
          if (sx < 0 || sx >= w || sy < 0 || sy >= h) break;
          const ov = overLum[sy * w + sx];
          if (ov > 0) accum += ov * weight;
          weight *= decay;
        }
        if (accum <= 0) continue;
        const add = accum * invSteps * strength;
        const i = (row + x) * 4;
        rgba[i]     = linearToSrgb(srgbToLinear(rgba[i])     + add * tintR);
        rgba[i + 1] = linearToSrgb(srgbToLinear(rgba[i + 1]) + add * tintG);
        rgba[i + 2] = linearToSrgb(srgbToLinear(rgba[i + 2]) + add * tintB);
      }
    }
  }

  /* --- Letterbox (v2.1) --- */

  /* Fill top and bottom bars with the letterbox colour.  Always runs
     last — any other post-process stage that depends on full canvas
     content already finished. */
  function applyLetterbox(rgba, w, h, opts) {
    const topPx = Math.max(0, Math.floor(opts.topPx || 0));
    const botPx = Math.max(0, Math.floor(opts.bottomPx || 0));
    const hex = opts.color || '#000000';
    const m = hex.match(/#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})/);
    const r = m ? parseInt(m[1], 16) : 0;
    const g = m ? parseInt(m[2], 16) : 0;
    const b = m ? parseInt(m[3], 16) : 0;
    for (let y = 0; y < Math.min(topPx, h); y++) {
      const base = y * w * 4;
      for (let x = 0; x < w; x++) {
        const i = base + x * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    for (let y = Math.max(0, h - botPx); y < h; y++) {
      const base = y * w * 4;
      for (let x = 0; x < w; x++) {
        const i = base + x * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
  }

  /* --- Apply chain --- */

  function applyChain(imgData, state, postOpts, runtime) {
    postOpts = postOpts || {};
    runtime = runtime || {};
    const w = imgData.width, h = imgData.height;
    const d = imgData.data;
    const reduced = !!runtime.prefersReducedMotion;

    if (postOpts.phosphorDecay && postOpts.phosphorDecay.enabled && !reduced) {
      /* Lazy init: state may be null if phosphorDecay was enabled after setup().
         This was a crash (Cannot read 'phosphorInit' of null) pre-Wave-0. */
      if (!state) state = makeState(w, h);
      applyPhosphorDecay(d, state, postOpts.phosphorDecay);
    }
    if (postOpts.crtBeam && postOpts.crtBeam.enabled) {
      if (!state) state = makeState(w, h);
      if (!state.crtBeam) state.crtBeam = { beamY: 0 };
      state.crtBeam = applyCrtBeam(d, w, h, state.crtBeam, postOpts.crtBeam);
    }
    if (postOpts.halation && postOpts.halation.enabled) {
      applyBloom(d, w, h, Object.assign({ threshold: 0.6, intensity: 0.3, radius: 4 }, postOpts.halation));
    }
    if (postOpts.bloom && postOpts.bloom.enabled) {
      applyBloom(d, w, h, postOpts.bloom);
    }
    if (postOpts.godRays && postOpts.godRays.enabled) {
      applyGodRays(d, w, h, postOpts.godRays);
    }
    if (postOpts.scanlines && postOpts.scanlines.enabled) {
      const phase = reduced ? 0 : (postOpts.scanlines.phase || 0);
      applyScanlines(d, w, h, Object.assign({}, postOpts.scanlines, { phase: phase }));
    }
    if (postOpts.chromaticAberration && postOpts.chromaticAberration.enabled) {
      applyChromaticAberration(d, w, h, postOpts.chromaticAberration);
    }
    if (postOpts.barrel && postOpts.barrel.enabled) {
      applyBarrel(d, w, h, postOpts.barrel);
    }
    /* Vignette + letterbox are pure mask multiplies; the host can apply
       them as canvas2D composite overlays after putImageData (avoids the
       per-pixel JS multiply when those are the only enabled stages).
       Set runtime.skipOverlays = true to skip them here. */
    if (!runtime.skipOverlays) {
      if (postOpts.vignette && postOpts.vignette.enabled) {
        applyVignette(d, w, h, postOpts.vignette);
      }
      if (postOpts.letterbox && postOpts.letterbox.enabled) {
        applyLetterbox(d, w, h, postOpts.letterbox);
      }
    }
    /* Kawaii overlay — drawn LAST so the hearts + sparkles stay on top
       of the glyph grid. Frame-aware via runtime.frameIdx so they twinkle
       smoothly. */
    if (postOpts.kawaii && postOpts.kawaii.enabled) {
      applyKawaii(d, w, h, postOpts.kawaii, runtime.frameIdx | 0);
    }
    return imgData;
  }

  /* Stage 3A — CRT-beam (Lottes / Blur Busters 2024).
     Combines a rolling-raster beam + phosphor afterglow + slot-mask color
     pattern into one pass. Designed for the "monitor mode" look — gives
     each frame a faint bright band that sweeps the screen + an aperture-
     grille tint pattern that mimics RGB stripe phosphors at sub-pixel
     scale. State carries the rolling-beam phase between frames so the
     band moves smoothly. */
  function applyCrtBeam(rgba, w, h, state, opts) {
    const intensity = opts.intensity != null ? opts.intensity : 0.45;
    const beamW = (opts.beamWidth != null ? opts.beamWidth : 0.18) * h; // half-band in px
    const speed = opts.speed != null ? opts.speed : 1.0;
    const slotMask = opts.slotMask !== false; // default on
    const slotStrength = opts.slotStrength != null ? opts.slotStrength : 0.20;

    if (!state) state = { beamY: 0 };
    state.beamY = (state.beamY + speed * h * 0.04) % (h + beamW * 4);

    const beamCenter = state.beamY - beamW * 2;
    for (let y = 0; y < h; y++) {
      // Gaussian falloff from the beam center.
      const dy = (y - beamCenter) / beamW;
      const g = Math.exp(-dy * dy);
      const yMul = 1 + g * intensity;          // bright crest
      const yPenum = 1 - Math.max(0, dy) * 0.05 * intensity; // mild trail dimming
      const rowMul = yMul * Math.max(0.6, yPenum);
      const rowOff = y * w * 4;
      for (let x = 0; x < w; x++) {
        const i = rowOff + x * 4;
        let r = d_at(rgba, i)     / 255;
        let g_ = d_at(rgba, i + 1) / 255;
        let b = d_at(rgba, i + 2) / 255;
        if (slotMask) {
          // Aperture-grille triad: each sub-column biases one channel.
          const phase = x % 3;
          const rW = phase === 0 ? 1 + slotStrength : 1 - slotStrength * 0.5;
          const gW = phase === 1 ? 1 + slotStrength : 1 - slotStrength * 0.5;
          const bW = phase === 2 ? 1 + slotStrength : 1 - slotStrength * 0.5;
          r *= rW; g_ *= gW; b *= bW;
        }
        r *= rowMul; g_ *= rowMul; b *= rowMul;
        rgba[i]     = Math.max(0, Math.min(255, r * 255 | 0));
        rgba[i + 1] = Math.max(0, Math.min(255, g_ * 255 | 0));
        rgba[i + 2] = Math.max(0, Math.min(255, b * 255 | 0));
      }
    }
    return state;
  }
  function d_at(rgba, i) { return rgba[i]; }

  /* =========================================================================
     KAWAII OVERLAY
     A postprocess stage that scatters soft pink hearts ♥ and sparkles ✦ on
     top of the rendered glyph grid. Particles are deterministic per-cell
     (hashed by position + frameIdx) so they don't strobe between frames;
     a per-particle phase makes them twinkle smoothly. Heart count, sparkle
     count, hue, and twinkle speed are all tunable.

     Implementation: each particle is a tiny pre-baked bitmap pattern blitted
     directly into the canvas RGBA buffer. No font dependency; works with
     any source image and any palette. Drawn LAST in the postprocess chain
     so vignette + crtBeam don't darken the kawaii overlay.
     ========================================================================= */
  // 8x8 heart pattern (1 = filled)
  const KAWAII_HEART = new Uint8Array([
    0,1,1,0,0,1,1,0,
    1,1,1,1,1,1,1,1,
    1,1,1,1,1,1,1,1,
    1,1,1,1,1,1,1,1,
    0,1,1,1,1,1,1,0,
    0,0,1,1,1,1,0,0,
    0,0,0,1,1,0,0,0,
    0,0,0,0,1,0,0,0,
  ]);
  // 5x5 four-point sparkle (cross with center bright spot)
  const KAWAII_SPARKLE = new Uint8Array([
    0,0,1,0,0,
    0,0,2,0,0,
    1,2,3,2,1,
    0,0,2,0,0,
    0,0,1,0,0,
  ]);
  // 3x3 small twinkle (just a plus)
  const KAWAII_TWINKLE = new Uint8Array([
    0,1,0,
    1,2,1,
    0,1,0,
  ]);

  /* Lightweight integer hash used for deterministic particle placement. */
  function _kawaiiHash(a, b) {
    let h = (a | 0) ^ Math.imul(b | 0, 0x9e3779b1);
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    h ^= h >>> 15;
    h = Math.imul(h, 0x846ca68b);
    h ^= h >>> 16;
    return h >>> 0;
  }

  /* Blit a kawaii pattern into rgba at (px, py) with given color + alpha.
     The pattern's nonzero cells get blended on top of the existing pixel. */
  function _kawaiiBlit(rgba, w, h, pattern, pw, ph, px, py, r, g, b, alpha) {
    const ox = (px - (pw >> 1)) | 0;
    const oy = (py - (ph >> 1)) | 0;
    for (let dy = 0; dy < ph; dy++) {
      const yy = oy + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = 0; dx < pw; dx++) {
        const v = pattern[dy * pw + dx];
        if (v === 0) continue;
        const xx = ox + dx;
        if (xx < 0 || xx >= w) continue;
        // intensity 1..3 → opacity boost
        const a = alpha * (v / 3);
        const i = (yy * w + xx) * 4;
        rgba[i]     = Math.min(255, rgba[i]     * (1 - a) + r * a);
        rgba[i + 1] = Math.min(255, rgba[i + 1] * (1 - a) + g * a);
        rgba[i + 2] = Math.min(255, rgba[i + 2] * (1 - a) + b * a);
      }
    }
  }

  /* v0.2 Phase 4 (F10 Tier A): the same blend drawn onto a canvas-2D
     context — one 1×1 source-over fillRect per lit pattern cell at alpha
     `alpha * v/3`, i.e. dst·(1−a) + c·a like the RGBA loop above, so a
     kawaii stack no longer forces a full-canvas getImageData. The host
     owns save/restore of fillStyle/globalAlpha. */
  function _kawaiiBlitCtx(ctx, w, h, pattern, pw, ph, px, py, r, g, b, alpha) {
    const ox = (px - (pw >> 1)) | 0;
    const oy = (py - (ph >> 1)) | 0;
    ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
    for (let dy = 0; dy < ph; dy++) {
      const yy = oy + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = 0; dx < pw; dx++) {
        const v = pattern[dy * pw + dx];
        if (v === 0) continue;
        const xx = ox + dx;
        if (xx < 0 || xx >= w) continue;
        ctx.globalAlpha = alpha * (v / 3);
        ctx.fillRect(xx, yy, 1, 1);
      }
    }
  }

  function applyKawaii(rgba, w, h, opts, frameIdx) {
    _kawaiiParticles(w, h, opts, frameIdx, function (pattern, pw, ph, px, py, r, g, b, a) {
      _kawaiiBlit(rgba, w, h, pattern, pw, ph, px, py, r, g, b, a);
    });
  }

  function applyKawaiiCtx(ctx, w, h, opts, frameIdx) {
    _kawaiiParticles(w, h, opts, frameIdx | 0, function (pattern, pw, ph, px, py, r, g, b, a) {
      _kawaiiBlitCtx(ctx, w, h, pattern, pw, ph, px, py, r, g, b, a);
    });
  }

  /* Particle placement/twinkle shared by both blits (one source of truth). */
  function _kawaiiParticles(w, h, opts, frameIdx, blit) {
    const intensity   = opts.intensity   != null ? opts.intensity   : 0.85;
    const heartCount  = opts.heartCount  != null ? opts.heartCount  : 12;
    const sparkleCount= opts.sparkleCount!= null ? opts.sparkleCount: 28;
    const twinkleCount= opts.twinkleCount!= null ? opts.twinkleCount: 60;
    const speed       = opts.speed       != null ? opts.speed       : 1.0;
    const hueR = opts.hueR != null ? opts.hueR : 255;
    const hueG = opts.hueG != null ? opts.hueG : 105;
    const hueB = opts.hueB != null ? opts.hueB : 180;

    /* Hearts — slow phase, big amplitude. Position drifts linearly so they
       glide gently across the canvas instead of jittering. */
    for (let i = 0; i < heartCount; i++) {
      const seedX = _kawaiiHash(i, 0xBEEF);
      const seedY = _kawaiiHash(i, 0xCAFE);
      // Drift slowly: position = seed + frameIdx * driftSpeed
      const dvx = ((_kawaiiHash(i, 0x1A1A) % 1000) / 1000 - 0.5) * 0.6;
      const dvy = ((_kawaiiHash(i, 0x2B2B) % 1000) / 1000 - 0.5) * 0.4;
      const px = ((seedX % w) + frameIdx * dvx + w * 1000) % w;
      const py = ((seedY % h) + frameIdx * dvy + h * 1000) % h;
      // Slow twinkle cycle, never fully off
      const phase = (frameIdx * speed * 0.06 + i * 0.5);
      const tw = Math.sin(phase) * 0.5 + 0.65;
      const a = Math.max(0, Math.min(1, intensity * tw));
      blit(KAWAII_HEART, 8, 8, px | 0, py | 0, hueR, hueG, hueB, a);
    }

    /* Sparkles — medium count, faster twinkle. Use the brighter "4-point"
       pattern; lighter pink hue. */
    const spR = Math.min(255, hueR + 25);
    const spG = Math.min(255, hueG + 60);
    const spB = Math.min(255, hueB + 40);
    for (let i = 0; i < sparkleCount; i++) {
      const seedX = _kawaiiHash(i, 0xDEAD);
      const seedY = _kawaiiHash(i, 0xFACE);
      const px = seedX % w;
      const py = seedY % h;
      const phase = (frameIdx * speed * 0.18 + i * 0.7);
      const tw = Math.sin(phase) * 0.5 + 0.5;
      const a = Math.max(0, Math.min(1, intensity * tw * 0.9));
      blit(KAWAII_SPARKLE, 5, 5, px | 0, py | 0, spR, spG, spB, a);
    }

    /* Tiny twinkles — many, fastest. White-ish, brief flashes. */
    const twR = 255, twG = 240, twB = 250;
    for (let i = 0; i < twinkleCount; i++) {
      const seedX = _kawaiiHash(i, 0xC0DE);
      const seedY = _kawaiiHash(i, 0xBABE);
      const px = seedX % w;
      const py = seedY % h;
      const phase = (frameIdx * speed * 0.32 + i * 1.1);
      const tw = Math.sin(phase) * 0.5 + 0.5;
      // Make them flicker — clamp at 0.4 floor for visibility
      const a = Math.max(0, Math.min(1, intensity * Math.pow(tw, 2.5)));
      if (a > 0.05) {
        blit(KAWAII_TWINKLE, 3, 3, px | 0, py | 0, twR, twG, twB, a);
      }
    }
  }

  /* Pre-roll: advance stateful stages N frames before recording (CR-8). */
  function prerollFrames(n, capture, state, postOpts, runtime) {
    for (let i = 0; i < n; i++) {
      const img = capture(i);
      if (!img) return;
      applyChain(img, state, postOpts, runtime);
    }
  }

  /* --- WebGL2 GPU Postprocess Chain (zero getImageData/putImageData round-trip) ---
     Executes crtBeam, halation, bloom, godRays, scanlines, chromaticAberration,
     barrel, vignette, and letterbox directly on the GPU via ping-pong FBOs.
     Falls back cleanly (returns false) if WebGL2 is unavailable or phosphorDecay
     is active. */
  let _glPost = null;
  let _glPostFailed = false;
  function _initGlPost() {
    if (_glPostFailed) return null;
    if (_glPost) return _glPost;
    if (typeof document === 'undefined') { _glPostFailed = true; return null; }
    try {
      const cv = document.createElement('canvas');
      cv.width = 2; cv.height = 2;
      const gl = cv.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
      if (!gl) { _glPostFailed = true; return null; }
      cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); _glPost = null; _glPostFailed = true; });
      const vs = `#version 300 es
        const vec2 P[3] = vec2[3](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));
        out vec2 vUV;
        void main() { gl_Position = vec4(P[gl_VertexID], 0.0, 1.0); vUV = P[gl_VertexID]*0.5 + 0.5; }`;
      const srgbHelper = `
        vec3 s2l(vec3 c) { return mix(c/12.92, pow((c+0.055)/1.055, vec3(2.4)), step(0.04045, c)); }
        vec3 l2s(vec3 c) { c = clamp(c, 0.0, 1.0); return mix(c*12.92, 1.055*pow(c, vec3(1.0/2.4))-0.055, step(0.0031308, c)); }`;
      function mkProg(fsBody) {
        const shV = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(shV, vs); gl.compileShader(shV);
        const shF = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(shF, fsBody); gl.compileShader(shF);
        if (!gl.getShaderParameter(shF, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shF));
        const p = gl.createProgram(); gl.attachShader(p, shV); gl.attachShader(p, shF); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        return p;
      }
      /* 1. Threshold extract (linear) */
      const pExtract = mkProg(`#version 300 es
        precision highp float; uniform sampler2D uTex; uniform float uThresh; in vec2 vUV; out vec4 o; ${srgbHelper}
        void main() {
          vec3 lin = s2l(texture(uTex, vUV).rgb);
          float lum = dot(lin, vec3(0.2126, 0.7152, 0.0722));
          float over = max(0.0, lum - uThresh);
          float sc = over > 0.0 ? over / max(lum, 1e-4) : 0.0;
          o = vec4(lin * sc, 1.0);
        }`);
      /* 2. Separable 1D box blur */
      const pBlur = mkProg(`#version 300 es
        precision highp float; uniform sampler2D uTex; uniform vec2 uDir; uniform int uRad; in vec2 vUV; out vec4 o;
        void main() {
          vec3 acc = vec3(0.0);
          int r = clamp(uRad, 1, 24);
          for (int i = -24; i <= 24; i++) {
            if (i < -r || i > r) continue;
            acc += texture(uTex, clamp(vUV + uDir * float(i), vec2(0.0), vec2(1.0))).rgb;
          }
          o = vec4(acc / float(r * 2 + 1), 1.0);
        }`);
      /* 3. Bloom add-back */
      const pAdd = mkProg(`#version 300 es
        precision highp float; uniform sampler2D uBase; uniform sampler2D uGlow; uniform float uInt; in vec2 vUV; out vec4 o; ${srgbHelper}
        void main() {
          vec3 base = s2l(texture(uBase, vUV).rgb);
          vec3 glow = texture(uGlow, vUV).rgb;
          o = vec4(l2s(base + glow * uInt), 1.0);
        }`);
      /* 4. CRT Beam — exact match to CPU applyCrtBeam (Gaussian crest + aperture triad) */
      const pBeam = mkProg(`#version 300 es
        precision highp float; uniform sampler2D uTex; uniform vec2 uRes;
        uniform float uBeamCenter, uBeamW, uInt, uSlot, uSlotStr; in vec2 vUV; out vec4 o;
        void main() {
          vec3 c = texture(uTex, vUV).rgb;
          float px = floor(vUV.x * uRes.x);
          float py = floor((1.0 - vUV.y) * uRes.y);
          float dy = (py - uBeamCenter) / max(uBeamW, 1.0);
          float g = exp(-dy * dy);
          float yMul = 1.0 + g * uInt;
          float yPenum = 1.0 - max(0.0, dy) * 0.05 * uInt;
          float rowMul = yMul * max(0.6, yPenum);
          if (uSlot > 0.5) {
            int ph = int(mod(px, 3.0));
            float hi = 1.0 + uSlotStr;
            float lo = 1.0 - uSlotStr * 0.5;
            if (ph == 0) c *= vec3(hi, lo, lo);
            else if (ph == 1) c *= vec3(lo, hi, lo);
            else c *= vec3(lo, lo, hi);
          }
          o = vec4(clamp(c * rowMul, 0.0, 1.0), 1.0);
        }`);
      /* 5. God rays */
      const pRays = mkProg(`#version 300 es
        precision highp float; uniform sampler2D uTex; uniform vec2 uLight;
        uniform int uSteps; uniform float uStr, uThresh, uDecay; uniform vec3 uTint; in vec2 vUV; out vec4 o; ${srgbHelper}
        void main() {
          vec3 base = s2l(texture(uTex, vUV).rgb);
          vec2 delta = (uLight - vUV) / float(uSteps);
          vec2 uv = vUV;
          float acc = 0.0, w = 1.0;
          for (int s = 1; s <= 96; s++) {
            if (s > uSteps) break;
            uv += delta;
            if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) break;
            vec3 lin = s2l(texture(uTex, uv).rgb);
            float lum = dot(lin, vec3(0.2126, 0.7152, 0.0722));
            if (lum > uThresh) acc += (lum - uThresh) * w;
            w *= uDecay;
          }
          float add = (acc / float(uSteps)) * uStr;
          o = vec4(l2s(base + add * uTint), 1.0);
        }`);
      /* 6. Final composite pass: barrel + chromatic aberration + scanlines + vignette + letterbox */
      const pFinal = mkProg(`#version 300 es
        precision highp float; uniform sampler2D uTex; uniform vec2 uRes;
        uniform float uBarrel, uChroma, uScanInt, uScanPer, uScanPhase, uVigStr, uTopPx, uBotPx;
        uniform vec3 uLbCol; in vec2 vUV; out vec4 o;
        void main() {
          vec2 uv = vUV;
          float py = floor((1.0 - uv.y) * uRes.y);
          if (uTopPx > 0.0 && py < uTopPx) { o = vec4(uLbCol, 1.0); return; }
          if (uBotPx > 0.0 && py >= uRes.y - uBotPx) { o = vec4(uLbCol, 1.0); return; }
          if (abs(uBarrel) > 1e-5) {
            vec2 u = (uv - 0.5) * uRes;
            float maxR2 = dot(uRes * 0.5, uRes * 0.5);
            float f = 1.0 + uBarrel * dot(u, u) / maxR2;
            uv = clamp((u * f) / uRes + 0.5, vec2(0.0), vec2(1.0));
          }
          vec3 c;
          if (abs(uChroma) >= 0.5) {
            float dx = round(uChroma) / uRes.x;
            c.r = texture(uTex, vec2(clamp(uv.x - dx, 0.0, 1.0), uv.y)).r;
            c.g = texture(uTex, uv).g;
            c.b = texture(uTex, vec2(clamp(uv.x + dx, 0.0, 1.0), uv.y)).b;
          } else {
            c = texture(uTex, uv).rgb;
          }
          if (abs(uScanInt) > 1e-5 && uScanPer >= 1.0) {
            float m = mod(py + uScanPhase, uScanPer);
            if (m >= 0.5 && m < uScanPer - 0.5) c *= (1.0 - uScanInt);
          }
          if (uVigStr > 1e-5) {
            vec2 d = (vUV - 0.5) * uRes;
            float r2 = dot(d, d) / dot(uRes * 0.5, uRes * 0.5);
            c *= max(0.0, 1.0 - uVigStr * r2);
          }
          o = vec4(clamp(c, 0.0, 1.0), 1.0);
        }`);
      const vao = gl.createVertexArray();
      function mkTex() {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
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
      const texA = mkTex(), texB = mkTex(), texG1 = mkTex(), texG2 = mkTex();
      _glPost = {
        cv, gl, vao, w: 0, h: 0,
        pExtract, pBlur, pAdd, pBeam, pRays, pFinal,
        texA, texB, texG1, texG2,
        fboA: mkFbo(texA), fboB: mkFbo(texB), fboG1: mkFbo(texG1), fboG2: mkFbo(texG2),
        beamY: 0,
      };
      return _glPost;
    } catch (e) {
      _glPostFailed = true;
      return null;
    }
  }
  function _parseHex01(hex) {
    const m = typeof hex === 'string' && hex.match(/#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})/);
    return m ? [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255] : [0, 0, 0];
  }
  function applyChainGL(srcCanvas, dstCtx, postOpts, runtime) {
    postOpts = postOpts || {};
    runtime = runtime || {};
    const reduced = !!runtime.prefersReducedMotion;
    /* phosphorDecay stays on CPU so its temporal float buffer matches deterministically */
    if (postOpts.phosphorDecay && postOpts.phosphorDecay.enabled && !reduced) return false;
    const g = _initGlPost();
    if (!g || g.gl.isContextLost()) return false;
    const gl = g.gl;
    const w = srcCanvas.width, h = srcCanvas.height;
    if (g.w !== w || g.h !== h) {
      g.cv.width = w; g.cv.height = h;
      const alloc = (t, fmt, type) => {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, gl.RGBA, type, null);
      };
      alloc(g.texA, gl.RGBA8, gl.UNSIGNED_BYTE);
      alloc(g.texB, gl.RGBA8, gl.UNSIGNED_BYTE);
      alloc(g.texG1, gl.RGBA8, gl.UNSIGNED_BYTE);
      alloc(g.texG2, gl.RGBA8, gl.UNSIGNED_BYTE);
      g.w = w; g.h = h;
    }
    gl.bindVertexArray(g.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.viewport(0, 0, w, h);

    /* Upload source canvas into texA (flip Y so UV (0,0) = bottom-left, UV (0,1) = top-left) */
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, g.texA);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    let curTex = g.texA, curFbo = g.fboA, nxtTex = g.texB, nxtFbo = g.fboB;
    const swap = () => { let t = curTex; curTex = nxtTex; nxtTex = t; let f = curFbo; curFbo = nxtFbo; nxtFbo = f; };

    /* 1. CRT Beam — exact same phase/Gaussian/triad math as CPU applyCrtBeam */
    if (postOpts.crtBeam && postOpts.crtBeam.enabled) {
      const bo = postOpts.crtBeam;
      const intensity = bo.intensity != null ? bo.intensity : 0.45;
      const beamW = (bo.beamWidth != null ? bo.beamWidth : 0.18) * h;
      const speed = bo.speed != null ? bo.speed : 1.0;
      const slotMask = bo.slotMask !== false;
      const slotStrength = bo.slotStrength != null ? bo.slotStrength : 0.20;
      g.beamY = (g.beamY + speed * h * 0.04) % (h + beamW * 4);
      const beamCenter = g.beamY - beamW * 2;
      gl.bindFramebuffer(gl.FRAMEBUFFER, nxtFbo);
      gl.useProgram(g.pBeam);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curTex);
      gl.uniform1i(gl.getUniformLocation(g.pBeam, 'uTex'), 0);
      gl.uniform2f(gl.getUniformLocation(g.pBeam, 'uRes'), w, h);
      gl.uniform1f(gl.getUniformLocation(g.pBeam, 'uBeamCenter'), beamCenter);
      gl.uniform1f(gl.getUniformLocation(g.pBeam, 'uBeamW'), beamW);
      gl.uniform1f(gl.getUniformLocation(g.pBeam, 'uInt'), intensity);
      gl.uniform1f(gl.getUniformLocation(g.pBeam, 'uSlot'), slotMask ? 1 : 0);
      gl.uniform1f(gl.getUniformLocation(g.pBeam, 'uSlotStr'), slotStrength);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      swap();
    }

    /* Helper: separable linear bloom / halation (matches CPU applyBloom options) */
    const runBloom = (bo, defThr, defInt, defRad) => {
      const thr = bo.threshold == null ? defThr : bo.threshold;
      const inten = bo.intensity == null ? defInt : bo.intensity;
      const rad = Math.max(1, Math.min(24, (bo.radius == null ? defRad : bo.radius) | 0));
      if (inten <= 0) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, g.fboG1);
      gl.useProgram(g.pExtract);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curTex);
      gl.uniform1i(gl.getUniformLocation(g.pExtract, 'uTex'), 0);
      gl.uniform1f(gl.getUniformLocation(g.pExtract, 'uThresh'), thr);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, g.fboG2);
      gl.useProgram(g.pBlur);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, g.texG1);
      gl.uniform1i(gl.getUniformLocation(g.pBlur, 'uTex'), 0);
      gl.uniform2f(gl.getUniformLocation(g.pBlur, 'uDir'), 1 / w, 0);
      gl.uniform1i(gl.getUniformLocation(g.pBlur, 'uRad'), rad);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, g.fboG1);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, g.texG2);
      gl.uniform2f(gl.getUniformLocation(g.pBlur, 'uDir'), 0, 1 / h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, nxtFbo);
      gl.useProgram(g.pAdd);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curTex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, g.texG1);
      gl.uniform1i(gl.getUniformLocation(g.pAdd, 'uBase'), 0);
      gl.uniform1i(gl.getUniformLocation(g.pAdd, 'uGlow'), 1);
      gl.uniform1f(gl.getUniformLocation(g.pAdd, 'uInt'), inten);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      swap();
    };
    if (postOpts.halation && postOpts.halation.enabled) runBloom(postOpts.halation, 0.6, 0.3, 4);
    if (postOpts.bloom && postOpts.bloom.enabled) runBloom(postOpts.bloom, 0.75, 0.5, 6);

    /* 3. God rays */
    if (postOpts.godRays && postOpts.godRays.enabled) {
      const gr = postOpts.godRays;
      const lp = gr.lightPos || [0.5, 0.05];
      const tint = gr.color ? _parseHex01(gr.color) : [1, 1, 1];
      gl.bindFramebuffer(gl.FRAMEBUFFER, nxtFbo);
      gl.useProgram(g.pRays);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curTex);
      gl.uniform1i(gl.getUniformLocation(g.pRays, 'uTex'), 0);
      gl.uniform2f(gl.getUniformLocation(g.pRays, 'uLight'), lp[0], 1.0 - lp[1]);
      gl.uniform1i(gl.getUniformLocation(g.pRays, 'uSteps'), Math.max(4, Math.min(96, gr.steps == null ? 32 : gr.steps)));
      gl.uniform1f(gl.getUniformLocation(g.pRays, 'uStr'), gr.strength == null ? 0.35 : gr.strength);
      gl.uniform1f(gl.getUniformLocation(g.pRays, 'uThresh'), gr.threshold == null ? 0.6 : gr.threshold);
      gl.uniform1f(gl.getUniformLocation(g.pRays, 'uDecay'), gr.decay == null ? 0.96 : gr.decay);
      gl.uniform3f(gl.getUniformLocation(g.pRays, 'uTint'), tint[0], tint[1], tint[2]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      swap();
    }

    /* 4. Final fused pass to default framebuffer: barrel + chromatic + scanlines + vignette + letterbox */
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(g.pFinal);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curTex);
    gl.uniform1i(gl.getUniformLocation(g.pFinal, 'uTex'), 0);
    gl.uniform2f(gl.getUniformLocation(g.pFinal, 'uRes'), w, h);
    const bar = (postOpts.barrel && postOpts.barrel.enabled) ? (postOpts.barrel.strength == null ? 0.08 : postOpts.barrel.strength) : 0;
    const chr = (postOpts.chromaticAberration && postOpts.chromaticAberration.enabled)
      ? Math.min(5, Math.max(-5, postOpts.chromaticAberration.offset == null ? 0.5 : postOpts.chromaticAberration.offset)) : 0;
    const sc = (postOpts.scanlines && postOpts.scanlines.enabled) ? postOpts.scanlines : null;
    const vig = (!runtime.skipOverlays && postOpts.vignette && postOpts.vignette.enabled) ? (postOpts.vignette.strength == null ? 0.5 : postOpts.vignette.strength) : 0;
    const lb = (!runtime.skipOverlays && postOpts.letterbox && postOpts.letterbox.enabled) ? postOpts.letterbox : null;
    const lbCol = lb ? _parseHex01(lb.color || '#000000') : [0, 0, 0];
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uBarrel'), bar);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uChroma'), chr);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uScanInt'), sc ? (sc.intensity == null ? 0.25 : sc.intensity) : 0);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uScanPer'), sc ? Math.max(1, sc.period | 0 || 2) : 2);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uScanPhase'), sc ? (reduced ? 0 : (sc.phase || 0)) : 0);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uVigStr'), vig);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uTopPx'), lb ? Math.max(0, Math.floor(lb.topPx || 0)) : 0);
    gl.uniform1f(gl.getUniformLocation(g.pFinal, 'uBotPx'), lb ? Math.max(0, Math.floor(lb.bottomPx || 0)) : 0);
    gl.uniform3f(gl.getUniformLocation(g.pFinal, 'uLbCol'), lbCol[0], lbCol[1], lbCol[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);

    dstCtx.drawImage(g.cv, 0, 0);
    return true;
  }

  const api = Object.freeze({
    makeState: makeState,
    applyPhosphorDecay: applyPhosphorDecay,
    applyBloom: applyBloom,
    applyScanlines: applyScanlines,
    applyChromaticAberration: applyChromaticAberration,
    applyBarrel: applyBarrel,
    applyVignette: applyVignette,
    applyGodRays: applyGodRays,
    applyLetterbox: applyLetterbox,
    applyKawaiiCtx: applyKawaiiCtx,
    applyChain: applyChain,
    applyChainGL: applyChainGL,
    prerollFrames: prerollFrames,
    boxBlurLinear: boxBlurLinear,
  });

  const root = (typeof window !== 'undefined') ? window
             : (typeof globalThis !== 'undefined') ? globalThis
             : this;
  root.GlyphGrid = root.GlyphGrid || {};
  root.GlyphGrid.crt = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
