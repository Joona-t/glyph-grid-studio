/* glyph-studio.js — interactive parameter tuning for /glyph-grid pieces.

   Wires Tweakpane to CONFIG so every slider live-mutates the running
   render — no reload, no code edit. Adds drag-drop image upload, preset
   save/load (localStorage + JSON export/import + URL sharing), and
   a recording trigger that drives __glyphGridTest.beginRecord and
   downloads the resulting ZIP for export-gif.sh.

   Opt-in per piece: set `CONFIG.studio = { enabled: true, … }`. Pieces
   that don't set this are unaffected (the lib early-returns on init).

   Public API:
     window.GlyphStudio.init(opts)
       opts: {
         config:   the piece's CONFIG object (mutated in-place by sliders)
         imageRef: { name, set(img) } — handle to scene image so drop-image
                   can swap the source. Optional; if missing, drag-drop disabled.
         testHook: window.__glyphGridTest                  — required for record
         palettes: PALETTES                                — for the palette dropdown
         ramps:    RAMPS                                   — for the ramp dropdown
         sceneCacheKeys: ['__sourceProcessed', '__sourceDepth', …]
                   keys inside the SCENES[name] container that hold
                   cached p5.Graphics buffers. Cleared on image swap.
       }
*/

(function () {
  'use strict';

  /* ----------------------------------------------------------------
   * 1.  Tweakpane availability check + vendored-load fallback
   * ---------------------------------------------------------------- */
  function ensureTweakpane(cb) {
    /* Tweakpane 3.x ships UMD (works with <script>); 4.x is ESM-only.
       We use 3.1.10 to stay browser-script-friendly without a build
       step. API differences: v3 uses addInput, v4 uses addBinding;
       this lib uses addInput throughout. */
    if (window.Tweakpane && window.Tweakpane.Pane) { cb(window.Tweakpane.Pane); return; }
    var s = document.createElement('script');
    /* ITER-069: the vendored copy (ITER-063), never a CDN — offline boot. */
    s.src = 'vendor/tweakpane-3.1.10/tweakpane.min.js';
    s.onload = function () {
      if (window.Tweakpane && window.Tweakpane.Pane) cb(window.Tweakpane.Pane);
      else console.warn('glyph-studio: Tweakpane loaded but no Pane export found');
    };
    s.onerror = function () { console.warn('glyph-studio: vendored Tweakpane failed to load'); };
    document.head.appendChild(s);
  }

  /* ITER-069: font swaps go through the host's __glyphFontSwap so the
     idle detector (ITER-062) sees them pending and re-arms the loop when
     the face resolves; bare fonts.load is the fallback for other hosts. */
  function swapFont(config) {
    var opts = {
      sizePx: config.font.size,
      glyphSet: config.glyphSet || 'ascii',
      trustRequested: !!config.glyphSet,
    };
    if (typeof window.__glyphFontSwap === 'function') { window.__glyphFontSwap(opts); return; }
    if (window.GlyphGrid && window.GlyphGrid.fonts && window.GlyphGrid.fonts.load) {
      window.GlyphGrid.fonts.load(opts);
    }
  }

  /* ----------------------------------------------------------------
   * 2.  Preset save / load helpers
   * ---------------------------------------------------------------- */
  var PRESET_PREFIX = 'glyph-studio:';
  function presetKey(n) { return PRESET_PREFIX + n; }
  /* R7 (ITER-056): preset format version + the $id of the generated
     src/glyph-grid.schema.json.  scripts/gen-schema.js reads both from
     here, so bump PRESET_SCHEMA_VERSION when a preset key changes meaning
     and regenerate the schema (run-all A9 fails until you do). */
  var PRESET_SCHEMA_VERSION = 1;
  var PRESET_SCHEMA_ID = 'https://github.com/Joona-t/glyph-grid-studio/schema/preset/v' +
    PRESET_SCHEMA_VERSION + '.json';

  /* Rust-backed persistence mirror (BUG-006, audit 2026-06-10).
     WKWebView does NOT persist localStorage for Tauri's custom-scheme
     origin — the on-disk LocalStorage store has been empty since first
     install, so presets ("Save current") and recent-sources silently
     vanished on every relaunch.  localStorage stays the synchronous
     in-session store; every write is mirrored to
     app_config_dir()/persist.json via the kv_save command, and on
     startup kv_load_all seeds localStorage.  Panel dropdowns that read
     this data subscribe to _persistReady and rebuild once the seed
     lands (init() runs before the async load resolves). */
  var _tauriInvoke = (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke)
    ? function (cmd, args, options) { return window.__TAURI__.core.invoke(cmd, args, options); }
    : null;
  function persistMirror(key) {
    if (!_tauriInvoke) return;
    var v = localStorage.getItem(key);   // null ⇒ delete on the Rust side
    _tauriInvoke('kv_save', { key: key, value: v }).catch(function (e) {
      console.warn('glyph-studio: persist mirror failed for', key, e);
    });
  }
  var _persistReady = _tauriInvoke
    ? _tauriInvoke('kv_load_all').then(function (json) {
        var data = {};
        try { data = JSON.parse(json || '{}'); } catch (e) {}
        for (var k in data) {
          if (typeof data[k] === 'string' && localStorage.getItem(k) === null) {
            try { localStorage.setItem(k, data[k]); } catch (e) {}
          }
        }
        return true;
      }).catch(function (e) {
        console.warn('glyph-studio: kv_load_all failed', e);
        return false;
      })
    : Promise.resolve(false);

  function listPresets() {
    var out = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf(PRESET_PREFIX) === 0) out.push(k.slice(PRESET_PREFIX.length));
    }
    return out.sort();
  }
  function savePreset(name, snap) {
    if (!name) return false;
    try {
      localStorage.setItem(presetKey(name), JSON.stringify(snap));
      persistMirror(presetKey(name));   // BUG-006: survive relaunch
      return true;
    }
    catch (e) { console.warn('glyph-studio: localStorage full?', e); return false; }
  }
  function loadPreset(name) {
    var raw = localStorage.getItem(presetKey(name));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function snapshotConfig(config) {
    var keys = ['canvas', 'grid', 'font', 'ramp', 'brightnessGamma',
      'samplingStrategy', 'colorMode', 'palette', 'glyphSet',
      'selectionMode', 'dither', 'prefilter', 'postprocess',
      'depth', 'paletteMorph', 'animation', 'seed', 'studio',
      'temporalStability', 'flow',
      /* BUG-011 (v0.1.8): these are live panel inputs but were missing
         from the preset whitelist, so save → reload silently dropped them. */
      'invertSignal', 'bgThreshold', 'dispersal', 'scene',
      /* ITER-077: video decode path (camera is stripped below). */
      'video',
      /* ITER-075: keyframe tracks (CONFIG.timeline). */
      'timeline',
      /* ITER-076: kinetic typography (CONFIG.textSource). */
      'textSource'];
    /* R7: stamp the schema so editors autocomplete and `validate` knows
       which preset format it is reading. */
    var out = { $schema: PRESET_SCHEMA_ID, version: PRESET_SCHEMA_VERSION };
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (config[k] !== undefined) out[k] = JSON.parse(JSON.stringify(config[k]));
    }
    /* A preset must not switch a webcam on when someone loads it. */
    if (out.video) delete out.video.camera;
    return out;
  }
  /* F24 (ITER-057): THE config merge — objects merge key by key, every
     other value (scalar, array, null) replaces.  Shared by the GUI preset
     path, the CLI's setConfig and the batch driver's applyConfig (they were
     three mergers, two of them one level deep, so `--postprocess vignette`
     dropped vignette.strength), and mirrored by json_deep_merge in Rust. */
  function deepMerge(t, s) {
    for (var k in s) {
      if (s[k] !== null && typeof s[k] === 'object' && !Array.isArray(s[k])) {
        if (!t[k] || typeof t[k] !== 'object') t[k] = {};
        deepMerge(t[k], s[k]);
      } else { t[k] = s[k]; }
    }
    return t;
  }
  /* ITER-078 (privacy): keys that are runtime state, not config — today
     only video.camera (a webcam switch).  Stripped on every inbound path
     (applyPreset here, setConfig / the batch applyConfig in index.html;
     Rust strips it for --preset / --set / batch / MCP), belt-and-braces
     on top of the camera living outside CONFIG.  Copy-on-write: the
     caller's object is not mutated. */
  function stripRuntimeOnly(src) {
    if (!src || typeof src !== 'object' || !src.video || typeof src.video !== 'object'
        || !Object.prototype.hasOwnProperty.call(src.video, 'camera')) return src;
    var out = Object.assign({}, src);
    out.video = Object.assign({}, src.video);
    delete out.video.camera;
    return out;
  }
  function applyPreset(config, preset) {
    if (!preset || typeof preset !== 'object') return;
    preset = stripRuntimeOnly(preset);
    /* R7 (ITER-056): $schema / version are preset metadata, not CONFIG.
       Unknown top-level keys are applied as before (schema policy
       x-unknown-key-policy: warn — share URLs from other builds must keep
       loading) but surfaced, so a typo'd key is no longer silent. */
    var body = {}, unknown = [];
    for (var k in preset) {
      if (k === '$schema' || k === 'version') continue;
      if (!(k in config)) unknown.push(k);
      body[k] = preset[k];
    }
    deepMerge(config, body);
    var notes = [];
    if (unknown.length) notes.push('unknown key' + (unknown.length > 1 ? 's ' : ' ') + unknown.join(', '));
    if (typeof preset.version === 'number' && preset.version > PRESET_SCHEMA_VERSION) {
      notes.push('made by a newer preset format (v' + preset.version + ')');
    }
    if (notes.length) exportFeedback('Preset: ' + notes.join('; ') + ' — applied as-is.', true);
  }
  function exportJSON(snap, filename) {
    var blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename || 'glyph-preset.json';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }
  function importJSON(file, cb) {
    var r = new FileReader();
    r.onload = function () {
      try { cb(JSON.parse(r.result)); }
      catch (e) { console.warn('glyph-studio: invalid preset JSON', e); }
    };
    r.readAsText(file);
  }
  function _b64UrlEncode(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function _b64UrlDecode(str) {
    var b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function _pruneDisabledDefaults(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    var out = JSON.parse(JSON.stringify(snap));
    /* Strip disabled postprocess stages (keep enabled ones and non-default fields) */
    if (out.postprocess && typeof out.postprocess === 'object') {
      var pp = {};
      Object.keys(out.postprocess).forEach(function (k) {
        var st = out.postprocess[k];
        if (st && typeof st === 'object' && st.enabled) pp[k] = st;
      });
      if (Object.keys(pp).length) out.postprocess = pp;
      else delete out.postprocess;
    }
    if (out.prefilter && out.prefilter.mode === 'none') delete out.prefilter;
    if (out.dispersal && !out.dispersal.enabled) delete out.dispersal;
    if (out.depth && !out.depth.enabled) delete out.depth;
    if (out.timeline && !out.timeline.enabled && (!out.timeline.tracks || !Object.keys(out.timeline.tracks).length)) delete out.timeline;
    if (out.textSource && !out.textSource.enabled && (!out.textSource.lines || !out.textSource.lines.length)) delete out.textSource;
    if (out.salientROIs && !out.salientROIs.length) delete out.salientROIs;
    if (out.paletteMorph === null) delete out.paletteMorph;
    if (out.retroMode === null) delete out.retroMode;
    if (out.glyphSet === null) delete out.glyphSet;
    return out;
  }
  function shareURL(snap) {
    var compact = _pruneDisabledDefaults(snap);
    var json = JSON.stringify(compact);
    if (window.fflate && typeof window.fflate.deflateRawSync === 'function' && typeof TextEncoder !== 'undefined') {
      try {
        var z = window.fflate.deflateRawSync(new TextEncoder().encode(json), { level: 9 });
        return location.origin + location.pathname + '?p=z:' + _b64UrlEncode(z);
      } catch (e) {}
    }
    var enc = btoa(unescape(encodeURIComponent(json)));
    return location.origin + location.pathname + '?p=' + enc;
  }
  function presetFromURL() {
    var m = location.search.match(/[?&]p=([^&]+)/);
    if (!m) return null;
    try {
      var raw = decodeURIComponent(m[1]);
      if (raw.slice(0, 2) === 'z:' && window.fflate && typeof window.fflate.inflateRawSync === 'function' && typeof TextDecoder !== 'undefined') {
        var bytes = window.fflate.inflateRawSync(_b64UrlDecode(raw.slice(2)));
        return JSON.parse(new TextDecoder().decode(bytes));
      }
      return JSON.parse(decodeURIComponent(escape(atob(raw))));
    } catch (e) { return null; }
  }

  /* ----------------------------------------------------------------
   * 3.  Drag-drop image upload zone
   * ---------------------------------------------------------------- */
  /* applyFastLoadDefaults — called every time a NEW source image lands.
     Turns off all postprocess stages + breathing animation + dispersal so
     the first render after upload is fast and clean.  User can re-enable
     anything from the panel after the image lands.  Per ITER-019 — Joona
     wanted upload-then-tweak to feel snappy without first-frame chrome. */
  function applyFastLoadDefaults(config) {
    if (!config) return;
    if (config.postprocess) {
      Object.keys(config.postprocess).forEach(function (k) {
        var stage = config.postprocess[k];
        if (stage && typeof stage === 'object' && 'enabled' in stage) {
          stage.enabled = false;
        }
      });
    }
    if (config.studio && config.studio.breathing) {
      config.studio.breathing.gainSwing = 0;
      config.studio.breathing.jitter = 0;
    }
    if (config.dispersal) {
      config.dispersal.enabled = false;
    }
  }

  /* Source-load arbitration + lightweight guards (v0.1.9).
     p5 image decoding is asynchronous, so a slow first selection used to be
     able to overwrite a newer image after its callback finally ran. Every
     user-initiated source load now owns a monotonically increasing token and
     only the latest token may commit. The native commands may return either
     the legacy data-URL string or a metadata-bearing object. */
  var _sourceLoadGeneration = 0;
  var MAX_SOURCE_BYTES = 64 * 1024 * 1024;
  var WARN_SOURCE_BYTES = 24 * 1024 * 1024;
  var SUPPORTED_IMAGE_MIME = /^(image\/(png|jpe?g|webp|gif|bmp|tiff?|avif)|video\/(mp4|quicktime|webm))$/i;  // ITER-077: + video

  function beginSourceLoad() { return ++_sourceLoadGeneration; }
  function isCurrentSourceLoad(token) { return token === _sourceLoadGeneration; }
  function invalidateSourceLoads() { _sourceLoadGeneration++; }
  function sourcePayload(value) {
    if (typeof value === 'string') return { dataUrl: value };
    value = value || {};
    return {
      dataUrl: value.dataUrl || value.data_url || '',
      sizeBytes: value.sizeBytes || value.size_bytes || value.bytes || 0,
      mimeType: value.mimeType || value.mime_type || '',
      width: value.width || 0,
      height: value.height || 0,
      frameCount: value.frameCount || value.frame_count || 0,
    };
  }
  function formatSourceSize(bytes) {
    if (!bytes) return '';
    return bytes < 1024 * 1024
      ? Math.ceil(bytes / 1024) + ' KB'
      : (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }
  function validateSourceMeta(meta, name) {
    var label = name || 'image';
    if (meta.mimeType && !SUPPORTED_IMAGE_MIME.test(meta.mimeType)) {
      exportFeedback('Unsupported image type for ' + label + ': ' + meta.mimeType, true);
      return false;
    }
    if (meta.sizeBytes > MAX_SOURCE_BYTES) {
      exportFeedback(label + ' is ' + formatSourceSize(meta.sizeBytes) +
        '; the interactive limit is ' + formatSourceSize(MAX_SOURCE_BYTES) + '.', true);
      return false;
    }
    if (meta.sizeBytes > WARN_SOURCE_BYTES) {
      exportFeedback('Loading large image ' + label + ' (' +
        formatSourceSize(meta.sizeBytes) + ') — animated sources may take longer.');
    }
    return true;
  }
  function validateBrowserFile(file) {
    if (!file) return false;
    return validateSourceMeta({ sizeBytes: file.size || 0, mimeType: file.type || '' }, file.name);
  }
  function discardStaleImage(img) {
    /* ITER-077: a video source also owns a <video> + decode cache. */
    try { if (img && img.__ggsVideo && window.GlyphGrid && window.GlyphGrid.video) window.GlyphGrid.video.dispose(img.__ggsVideo); } catch (e) {}
    try { if (img && typeof img.remove === 'function') img.remove(); } catch (e) {}
  }
  function loadImageLatest(source, token, onSuccess, onError, onStale) {
    if (!window.loadImage || !isCurrentSourceLoad(token)) {
      if (onStale) try { onStale(); } catch (e) {}
      return;
    }
    window.loadImage(source, function (img) {
      if (!isCurrentSourceLoad(token)) {
        discardStaleImage(img);
        if (onStale) try { onStale(); } catch (e) {}
        return;
      }
      onSuccess(img);
    }, function (err) {
      if (!isCurrentSourceLoad(token)) {
        if (onStale) try { onStale(); } catch (e) {}
        return;
      }
      if (onError) onError(err);
    });
  }

  /* ITER-064 (F18): native sources skip the base64 data URL.  The header
     probe (probe_image_file) runs validateSourceMetadata on the logical
     size + frame count so an over-limit GIF is rejected before p5 decodes
     one ImageData per frame; then the webview streams the file from disk
     via the asset protocol.  Falls back to an inline data URL when
     convertFileSrc is unavailable. */
  function loadNativeImageLatest(path, imageRef, label, token, onSuccess, onError) {
    var core = window.__TAURI__.core;
    core.invoke('probe_image_file', { path: path }).then(function (probe) {
      if (!isCurrentSourceLoad(token)) return null;
      var isVideo = !!(probe && probe.kind === 'video');
      if (probe && probe.probed && imageRef && typeof imageRef.validate === 'function') {
        var checked = imageRef.validate({
          width: probe.width, height: probe.height,
          numFrames: function () { return probe.frames; },
        }, { sizeBytes: probe.sizeBytes || 0, video: isVideo });
        if (checked && !checked.ok) {
          exportFeedback((isVideo ? 'Video' : 'Image') + ' rejected: ' + label + ' — ' + checked.reason + '.', true);
          return null;
        }
      }
      /* ITER-077 (R4): a clip becomes a video FrameSource (index.html
         openVideoSource: Rust openh264 for H.264, else a hidden <video>). */
      if (isVideo) {
        if (typeof window.__ggsOpenVideo !== 'function') throw new Error('video sources need the studio page');
        exportFeedback('Opening video ' + label + '…');
        return window.__ggsOpenVideo(path, probe).then(function (g) {
          if (!isCurrentSourceLoad(token)) { discardStaleImage(g); return null; }
          onSuccess(g);
          return null;
        });
      }
      if (typeof core.convertFileSrc === 'function') return core.convertFileSrc(path);
      return core.invoke('read_image_file', { path: path, inline: true }).then(function (r) {
        return sourcePayload(r).dataUrl || null;
      });
    }).then(function (url) {
      if (url) loadImageLatest(url, token, onSuccess, onError);
    }, function (err) {
      if (!isCurrentSourceLoad(token)) return;
      if (onError) onError(err);
      else exportFeedback('Could not read ' + label + '.', true);
    });
  }

  /* p5.Graphics caches live in the DOM + pInst._elements until .remove();
     a bare delete leaked one hidden canvas per import (ITER-043). */
  function dropSceneCache(scene, key) {
    var g = scene[key];
    if (g && typeof g.remove === 'function') { try { g.remove(); } catch (e) {} }
    delete scene[key];
  }

  function setupImageDrop(imageRef, sceneCacheKeys, onSwap, config) {
    if (!imageRef) return;
    var overlay = document.createElement('div');
    overlay.style.cssText =
      'position:fixed;top:0;left:0;right:0;bottom:0;z-index:99;' +
      'pointer-events:none;background:transparent;' +
      'border:2px dashed transparent;transition:border-color 80ms;';
    document.body.appendChild(overlay);
    var dragCount = 0;
    function over(e) {
      e.preventDefault(); dragCount++;
      overlay.style.borderColor = 'rgba(255,180,80,0.85)';
      overlay.style.pointerEvents = 'auto';
    }
    function leave() {
      dragCount = Math.max(0, dragCount - 1);
      if (dragCount === 0) {
        overlay.style.borderColor = 'transparent';
        overlay.style.pointerEvents = 'none';
      }
    }
    function drop(e) {
      e.preventDefault();
      dragCount = 0;
      overlay.style.borderColor = 'transparent';
      overlay.style.pointerEvents = 'none';
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      /* ITER-078: a clip is never handed to p5 loadImage.  It needs the
         Tauri video path (probe → Rust / <video> decoder), which works
         from a file path — the native drop event gives one; a DOM File
         only does when the webview exposes `file.path`. */
      if (/^video\//.test(file.type || '') || (window.GlyphGrid && window.GlyphGrid.video && window.GlyphGrid.video.isVideoPath(file.name))) {
        if (typeof file.path === 'string' && file.path && window.__TAURI__ && window.__TAURI__.core) {
          loadFromFilePath(file.path);
        } else {
          exportFeedback('Video files cannot be dropped here: open ' + (file.name || 'the clip') +
            ' with "Pick image…" (or drop it on the app window) so it decodes as a video.', true);
        }
        return;
      }
      if (!validateBrowserFile(file)) return;
      var token = beginSourceLoad();
      var url = URL.createObjectURL(file);
      loadImageLatest(url, token, function (img) {
        if (imageRef.set(img, { sizeBytes: file.size || 0 }) === false) {
          discardStaleImage(img);
          URL.revokeObjectURL(url);
          return;
        }
        applyFastLoadDefaults(config);
        if (sceneCacheKeys && window.SCENES) {
          for (var i = 0; i < sceneCacheKeys.length; i++) {
            for (var name in window.SCENES) {
              if (window.SCENES[name][sceneCacheKeys[i]]) dropSceneCache(window.SCENES[name], sceneCacheKeys[i]);
            }
          }
        }
        if (onSwap) onSwap(img);
        URL.revokeObjectURL(url);
      }, function () {
        console.warn('glyph-studio: failed to decode dropped image');
        exportFeedback('Could not decode ' + file.name + '.', true);
        URL.revokeObjectURL(url);
      }, function () { URL.revokeObjectURL(url); });
    }
    window.addEventListener('dragenter', over);
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);

    /* Tauri 2: when `dragDropEnabled` is true on the window, the OS swallows
       the DOM drag events and we never see them. Listen to Tauri's native
       drop event as a fallback so the studio works in either config.
       The event delivers absolute file paths from Finder. */
    function clearSceneCaches() {
      if (sceneCacheKeys && window.SCENES) {
        for (var i = 0; i < sceneCacheKeys.length; i++) {
          for (var name in window.SCENES) {
            if (window.SCENES[name][sceneCacheKeys[i]]) {
              dropSceneCache(window.SCENES[name], sceneCacheKeys[i]);
            }
          }
        }
      }
    }
    function loadFromFilePath(absPath) {
      if (!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke)) {
        console.warn('glyph-studio: Tauri core unavailable, cannot read file');
        return;
      }
      var token = beginSourceLoad();
      window.__TAURI__.core.invoke('read_image_file', { path: absPath })
        .then(function (result) {
          if (!isCurrentSourceLoad(token)) return;
          var meta = sourcePayload(result);
          if (!validateSourceMeta(meta, basename(absPath))) return;
          loadNativeImageLatest(absPath, imageRef, basename(absPath), token, function (img) {
            if (imageRef.set(img, { sizeBytes: meta.sizeBytes || 0 }) === false) {
              discardStaleImage(img);
              return;
            }
            applyFastLoadDefaults(config);
            clearSceneCaches();
            if (onSwap) onSwap(img);
            try {
              if (typeof window.__glyphAddRecentSource === 'function') {
                window.__glyphAddRecentSource(absPath);
              }
              if (typeof window.__glyphMaybeSuggestInvert === 'function' && config) {
                window.__glyphMaybeSuggestInvert(img, config);
              }
            } catch (e) {}
          }, function (err) {
            console.warn('glyph-studio: image decode failed', err);
            /* ITER-078: Tauri rejects with a plain string (e.g. a video
               whose header disagrees with its SPS) — show it too. */
            try { exportFeedback('Not a readable image: ' + String(absPath).split('/').pop() + (err ? ' — ' + ((err && err.message) || err) : ''), true); } catch (e) {}
          });
        })
        .catch(function (e) {
          if (!isCurrentSourceLoad(token)) return;
          console.warn('glyph-studio: read_image_file failed:', e);
          try { exportFeedback('Could not read dropped file.', true); } catch (e2) {}
        });
    }
    if (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen) {
      var enterEvents = ['tauri://drag-enter', 'tauri://file-drop-hover', 'tauri://drag-over'];
      var leaveEvents = ['tauri://drag-leave', 'tauri://file-drop-cancelled', 'tauri://drag-cancelled'];
      var dropEvents  = ['tauri://drag-drop',  'tauri://file-drop'];
      enterEvents.forEach(function (name) {
        window.__TAURI__.event.listen(name, function () {
          overlay.style.borderColor = 'rgba(255,180,80,0.85)';
          overlay.style.pointerEvents = 'auto';
        });
      });
      leaveEvents.forEach(function (name) {
        window.__TAURI__.event.listen(name, function () {
          overlay.style.borderColor = 'transparent';
          overlay.style.pointerEvents = 'none';
        });
      });
      dropEvents.forEach(function (name) {
        window.__TAURI__.event.listen(name, function (evt) {
          overlay.style.borderColor = 'transparent';
          overlay.style.pointerEvents = 'none';
          /* v2 payload: { paths: [...], position: {x,y} }  v1: array of paths */
          var p = evt && evt.payload;
          var paths = [];
          if (p && Array.isArray(p)) paths = p;
          else if (p && Array.isArray(p.paths)) paths = p.paths;
          else if (typeof p === 'string') paths = [p];
          if (paths.length) loadFromFilePath(paths[0]);
          else console.warn('glyph-studio: drop event with no paths in payload', p);
        });
      });
    }
  }

  /* ----------------------------------------------------------------
   * 4.  Recording + snapshot
   * ---------------------------------------------------------------- */
  /* Export feedback (audit 2026-06-10): exports previously reported
     success/failure ONLY via console.log/warn — a GUI user saw nothing
     after the save dialog closed, and nothing at all on encoder errors.
     Writes both the status bar and a toast; empty msg clears the bar
     (used on user-cancelled save dialogs). */
  function exportFeedback(msg, isError) {
    try {
      var el = document.getElementById('status');
      if (el) el.textContent = msg;
    } catch (e) {}
    if (msg) {
      try { showToast((isError ? '⚠ ' : '') + msg, isError ? 6000 : 3200); } catch (e) {}
    }
    /* BUG-009: finishRecording sets __statusHold so the resumed draw
       loop doesn't clobber export feedback.  Every export settles
       through here (saved / cancelled / failed) — keep the final
       message on the bar briefly, then hand the bar back to draw(). */
    try {
      clearTimeout(window.__statusHoldTimer);
      window.__statusHoldTimer = setTimeout(function () {
        window.__statusHold = false;
      }, msg ? 3500 : 0);
    } catch (e) {}
  }

  /* Export-job coordination (v0.1.9). Jobs make capture/encode status
     explicit and reject late completions from cancelled or superseded work.
     `cancel_export` and `export-progress` are optional native capabilities;
     older builds keep working, but cancellation becomes best-effort. */
  var _exportJobSeq = 0;
  var _activeExportJob = null;
  function newExportJob(format, onStatus) {
    if (_activeExportJob && !_activeExportJob.settled) return null;
    var job = {
      id: 'export-' + Date.now().toString(36) + '-' + (++_exportJobSeq),
      format: format,
      phase: 'preparing',
      cancelled: false,
      settled: false,
      onStatus: onStatus,
      unlisten: [],
      restore: null,
    };
    _activeExportJob = job;
    setExportPhase(job, 'preparing', 0, 0);
    attachNativeExportProgress(job);
    return job;
  }
  function isActiveExportJob(job) {
    return !!job && _activeExportJob === job && !job.cancelled && !job.settled;
  }
  function setExportPhase(job, phase, completed, total) {
    if (!job || (_activeExportJob !== job && !job.settled)) return;
    job.phase = phase;
    if (job.onStatus) job.onStatus(phase, completed || 0, total || 0, job);
  }
  function cleanupExportJob(job) {
    if (!job) return;
    job.settled = true;
    if (job.restore) { try { job.restore(); } catch (e) {} job.restore = null; }
    for (var i = 0; i < job.unlisten.length; i++) {
      try { job.unlisten[i](); } catch (e) {}
    }
    job.unlisten.length = 0;
    if (_activeExportJob === job) _activeExportJob = null;
    if (job.onStatus) job.onStatus(job.phase || (job.cancelled ? 'cancelled' : 'done'), 0, 0, job);
  }
  function attachNativeExportProgress(job) {
    var eventApi = window.__TAURI__ && window.__TAURI__.event;
    if (!(eventApi && eventApi.listen)) return;
    ['export-progress', 'glyph-export-progress'].forEach(function (eventName) {
      eventApi.listen(eventName, function (evt) {
        var p = evt && evt.payload ? evt.payload : {};
        var id = p.jobId || p.job_id;
        if (id !== job.id || !isActiveExportJob(job)) return;
        setExportPhase(job, p.phase || 'encoding', p.completed || 0, p.total || 0);
      }).then(function (unlisten) {
        if (isActiveExportJob(job)) job.unlisten.push(unlisten);
        else try { unlisten(); } catch (e) {}
      }).catch(function () {});
    });
  }
  function cancelActiveExport(testHook) {
    var job = _activeExportJob;
    if (!job || job.settled) return false;
    var phaseAtCancel = job.phase;
    job.cancelled = true;
    setExportPhase(job, 'cancelling', 0, 0);
    var captureCancelled = false;
    if (testHook && typeof testHook.cancelRecord === 'function') {
      try { captureCancelled = testHook.cancelRecord(job.id) === true; } catch (e) {}
    }
    function finishCancelled() {
      if (job.settled) return;
      job.phase = 'cancelled';
      exportFeedback('Export cancelled.');
      cleanupExportJob(job);
    }
    function finishWrite() {
      if (job.settled) return;
      job.phase = 'finishing current write';
      exportFeedback('Cancellation arrived too late — finishing current write.');
      /* Keep the job stale so a late native completion cannot claim a new
         success in the UI, but release the control for a later export. */
      cleanupExportJob(job);
    }
    if (!_tauriInvoke) {
      finishCancelled();
      return true;
    }
    _tauriInvoke('cancel_export', { jobId: job.id }).then(function (nativeCancelled) {
      if (job.settled) return;
      if (nativeCancelled || captureCancelled || phaseAtCancel === 'choose destination') {
        finishCancelled();
      } else if (phaseAtCancel === 'initializing export') {
        /* begin_export_capture is still in flight. Its completion handler
           performs a second cancel immediately, then settles this job. */
        job.phase = 'cancelling initialization';
        if (job.onStatus) job.onStatus(job.phase, 0, 0, job);
      } else {
        finishWrite();
      }
    }).catch(function () {
      /* Older native builds cannot acknowledge cancellation. A stopped JS
         capture is definitive; an encoder/write may already be committed. */
      if (captureCancelled || phaseAtCancel === 'choose destination') finishCancelled();
      else if (phaseAtCancel === 'initializing export') {
        job.phase = 'cancelling initialization';
        if (job.onStatus) job.onStatus(job.phase, 0, 0, job);
      }
      else finishWrite();
    });
    return true;
  }

  function getCapturedFrames(testHook, helpers) {
    if (helpers) {
      if (typeof helpers.getFrames === 'function') return helpers.getFrames() || [];
      if (helpers.framesB64) return helpers.framesB64;
    }
    var rs = testHook && testHook.getRecState ? testHook.getRecState() : null;
    return rs && rs.framesB64 ? rs.framesB64 : [];
  }
  function lazyFallbackZip(blob, helpers, frames) {
    if (blob) return Promise.resolve(blob); // compatibility with old recorder
    if (helpers && typeof helpers.getFallbackZip === 'function') {
      return Promise.resolve().then(function () { return helpers.getFallbackZip(); });
    }
    if (!(window.JSZip && frames && frames.length)) {
      return Promise.reject(new Error('raw frames are unavailable'));
    }
    /* Deliberately instantiate/populate JSZip only after native failure. */
    var zip = new window.JSZip();
    for (var i = 0; i < frames.length; i++) {
      zip.file('frame_' + String(i + 1).padStart(4, '0') + '.png', frames[i], { base64: true });
    }
    return zip.generateAsync({ type: 'blob' });
  }
  function saveFallbackZip(blob, helpers, frames, format, job, reason) {
    setExportPhase(job, 'building fallback ZIP', 0, frames.length);
    return lazyFallbackZip(blob, helpers, frames).then(function (zipBlob) {
      if (job && !isActiveExportJob(job)) return;
      saveBlobBrowser(zipBlob, 'glyph-frames_' + stamp() + '.zip');
      setExportPhase(job, 'fallback ZIP saved', frames.length, frames.length);
      exportFeedback(format.toUpperCase() + ' encode failed: ' + reason +
        ' — raw frames saved as ZIP instead', true);
      if (job) cleanupExportJob(job);
    }).catch(function (zipError) {
      if (job && !isActiveExportJob(job)) return;
      if (job) setExportPhase(job, 'failed', 0, frames.length);
      exportFeedback(format.toUpperCase() + ' encode failed: ' + reason +
        '; fallback ZIP failed: ' + zipError, true);
      if (job) cleanupExportJob(job);
    });
  }
  function monitorCapture(testHook, total, onProgress, job) {
    var lastIdx = -1;
    var timer = setInterval(function () {
      if (job && !isActiveExportJob(job)) { clearInterval(timer); return; }
      var rs = testHook.getRecState();
      if (!rs) { clearInterval(timer); return; }
      /* Pipelined capture (ITER-041) advances frameIdx up to 3 frames ahead
         of finished frames; report completed frames so progress never
         runs backwards against onProgress. */
      var cur = rs._completed != null ? rs._completed : rs.frameIdx;
      if (cur !== lastIdx) {
        lastIdx = cur;
        if (onProgress) onProgress(lastIdx, total);
        if (job) setExportPhase(job, 'capturing', lastIdx, total);
      }
      if (rs.done) clearInterval(timer);
    }, 100);
  }
  function nativeCommandUnavailable(error) {
    return /unknown command|command .* not found|not registered|does not exist/i.test(String(error));
  }
  /* ITER-040: staged frames cross IPC as a raw binary body (no data-URL
     build, no base64 JSON string, no Rust-side decode). Older binaries
     without push_export_frame_raw fall back to the base64 command once and
     stay there for the session. */
  var _rawFramePush = true;
  function bytesToBase64(bytes) {
    var parts = [];
    for (var i = 0; i < bytes.length; i += 0x8000) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
    }
    return btoa(parts.join(''));
  }
  function pushStagedFrame(job, frame) {
    function pushB64(b64) {
      return _tauriInvoke('push_export_frame', { jobId: job.id, index: frame.index, b64: b64 });
    }
    if (frame.rgba && frame.width > 0 && frame.height > 0) {
      var rgbaBytes = (frame.rgba instanceof Uint8Array)
        ? frame.rgba
        : new Uint8Array(frame.rgba.buffer, frame.rgba.byteOffset, frame.rgba.byteLength);
      if (_rawFramePush) {
        return _tauriInvoke('push_export_frame_raw', rgbaBytes, {
          headers: {
            'x-job-id': String(job.id),
            'x-index': String(frame.index),
            'x-format': 'rgba',
            'x-width': String(frame.width),
            'x-height': String(frame.height),
          },
        }).catch(function (e) {
          if (!nativeCommandUnavailable(e)) throw e;
          _rawFramePush = false;
          var cv = document.createElement('canvas');
          cv.width = frame.width; cv.height = frame.height;
          var ctx = cv.getContext('2d');
          var img = ctx.createImageData(frame.width, frame.height);
          img.data.set(rgbaBytes);
          ctx.putImageData(img, 0, 0);
          return pushB64(cv.toDataURL('image/png').split(',')[1]);
        });
      }
      var cvFb = document.createElement('canvas');
      cvFb.width = frame.width; cvFb.height = frame.height;
      var ctxFb = cvFb.getContext('2d');
      var imgFb = ctxFb.createImageData(frame.width, frame.height);
      imgFb.data.set(rgbaBytes);
      ctxFb.putImageData(imgFb, 0, 0);
      return pushB64(cvFb.toDataURL('image/png').split(',')[1]);
    }
    if (!frame.blob || typeof frame.blob.arrayBuffer !== 'function') return pushB64(frame.b64);
    return frame.blob.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      if (!_rawFramePush) return pushB64(bytesToBase64(bytes));
      return _tauriInvoke('push_export_frame_raw', bytes, {
        headers: { 'x-job-id': String(job.id), 'x-index': String(frame.index) },
      }).catch(function (e) {
        if (!nativeCommandUnavailable(e)) throw e;
        _rawFramePush = false;
        return pushB64(bytesToBase64(bytes));
      });
    });
  }
  function cancelNativeJob(job) {
    if (!_tauriInvoke || !job) return;
    _tauriInvoke('cancel_export', { jobId: job.id }).catch(function () {});
  }

  /* Native path retains PNG strings only until encode settles and skips ZIP
     creation. Browser path preserves the historical ZIP download. */
  function recordGIF(testHook, total, onProgress, onDone, delayMs, capWidth, border, targetMaxBytes, job, destinationPath, staged) {
    if (!testHook) return;
    var inTauri = !!_tauriInvoke;
    var frameTotal = total || 24;
    testHook.beginRecord({
      total: frameTotal,
      jobId: job && job.id,
      collectFrames: inTauri && !staged,
      collectZip: !inTauri,
      rawFrames: !!(staged && inTauri && _rawFramePush),
      onFrame: staged ? function (frame) { return pushStagedFrame(job, frame); } : null,
      onProgress: function (completed, count) {
        if (onProgress) onProgress(completed, count);
        if (job) setExportPhase(job, 'capturing', completed, count);
      },
      onError: function (error) {
        if (job && !isActiveExportJob(job)) return;
        if (job) setExportPhase(job, 'failed', 0, frameTotal);
        if (staged) cancelNativeJob(job);
        exportFeedback('GIF capture failed: ' + error, true);
        if (job) cleanupExportJob(job);
      },
      onFinish: function (blob, helpers) {
        if (onDone) onDone(blob);
        if (job && !isActiveExportJob(job)) return;
        var frames = getCapturedFrames(testHook, helpers);
        if (!inTauri) {
          lazyFallbackZip(blob, helpers, frames).then(function (zipBlob) {
            if (job && !isActiveExportJob(job)) return;
            saveBlobBrowser(zipBlob, 'glyph-frames_' + stamp() + '.zip');
            if (job) setExportPhase(job, 'ZIP downloaded', frameTotal, frameTotal);
            if (job) cleanupExportJob(job);
          }).catch(function (e) { exportFeedback('ZIP export failed: ' + e, true); if (job) cleanupExportJob(job); });
          return;
        }
        if (!staged && !frames.length) {
          saveFallbackZip(blob, helpers, frames, 'gif', job, 'no frames were collected');
          return;
        }
        var fps = (window.__glyphGridTest && window.__glyphGridTest.getConfig &&
          window.__glyphGridTest.getConfig().animation &&
          window.__glyphGridTest.getConfig().animation.fps) || 24;
        var dly = delayMs || Math.round(1000 / fps);
        setExportPhase(job, 'encoding GIF', 0, staged ? frameTotal : frames.length);
        _tauriInvoke(staged ? 'finish_gif_export' :
          (destinationPath ? 'save_gif_to_path' : 'save_gif_real'), {
          jobId: job && job.id,
          frames: staged ? undefined : frames.map(function (b64) { return { b64: b64 }; }),
          delayMs: dly,
          path: destinationPath || undefined,
          capWidth: (typeof capWidth === 'number' && capWidth > 0) ? capWidth : null,
          border: (border && border.enabled) ? border : null,
          targetMaxBytes: (typeof targetMaxBytes === 'number' && targetMaxBytes > 0) ? targetMaxBytes : null,
        }).then(function (path) {
          if (job && !isActiveExportJob(job)) return;
          if (path) console.log('glyph-studio: saved GIF to', path);
          if (job) setExportPhase(job, 'saved', frameTotal, frameTotal);
          exportFeedback(path ? 'Saved GIF → ' + path : '');
          if (job) cleanupExportJob(job);
        }).catch(function (e) {
          if (job && !isActiveExportJob(job)) return;
          if (String(e) === 'cancelled') { exportFeedback(''); if (job) cleanupExportJob(job); return; }
          if (staged) {
            cancelNativeJob(job);
            if (job) setExportPhase(job, 'failed', 0, frameTotal);
            exportFeedback('GIF export failed after staged capture: ' + e +
              '. No fallback ZIP was retained. For a 15 MB target, shorten the duration or choose smaller output settings, then retry.', true);
            if (job) cleanupExportJob(job);
            return;
          }
          console.warn('save_gif_real failed:', e, '— lazily building fallback ZIP');
          var reason = String(e);
          if (targetMaxBytes > 0) {
            reason += '. The 15 MB target was not met; shorten the duration or choose smaller output settings';
          }
          saveFallbackZip(blob, helpers, frames, 'gif', job, reason);
        });
      },
    });
    monitorCapture(testHook, frameTotal, onProgress, job);
  }

  function recordMP4(testHook, total, onProgress, onDone, fps, capWidth, border, job, destinationPath, staged, mp4Quality) {
    if (!testHook) return;
    var inTauri = !!_tauriInvoke;
    var frameTotal = total || 24;
    testHook.beginRecord({
      total: frameTotal,
      jobId: job && job.id,
      collectFrames: inTauri && !staged,
      collectZip: !inTauri,
      rawFrames: !!(staged && inTauri && _rawFramePush),
      onFrame: staged ? function (frame) { return pushStagedFrame(job, frame); } : null,
      onProgress: function (completed, count) {
        if (onProgress) onProgress(completed, count);
        if (job) setExportPhase(job, 'capturing', completed, count);
      },
      onError: function (error) {
        if (job && !isActiveExportJob(job)) return;
        if (job) setExportPhase(job, 'failed', 0, frameTotal);
        if (staged) cancelNativeJob(job);
        exportFeedback('MP4 capture failed: ' + error, true);
        if (job) cleanupExportJob(job);
      },
      onFinish: function (blob, helpers) {
        if (onDone) onDone(blob);
        if (job && !isActiveExportJob(job)) return;
        var frames = getCapturedFrames(testHook, helpers);
        if (!inTauri) {
          lazyFallbackZip(blob, helpers, frames).then(function (zipBlob) {
            if (job && !isActiveExportJob(job)) return;
            saveBlobBrowser(zipBlob, 'glyph-frames_' + stamp() + '.zip');
            if (job) setExportPhase(job, 'ZIP downloaded', frameTotal, frameTotal);
            if (job) cleanupExportJob(job);
          }).catch(function (e) { exportFeedback('ZIP export failed: ' + e, true); if (job) cleanupExportJob(job); });
          return;
        }
        if (!staged && !frames.length) {
          saveFallbackZip(blob, helpers, frames, 'mp4', job, 'no frames were collected');
          return;
        }
        var resolvedFps = (typeof fps === 'number' && fps > 0)
          ? Math.round(fps)
          : ((window.__glyphGridTest && window.__glyphGridTest.getConfig &&
              window.__glyphGridTest.getConfig().animation &&
              window.__glyphGridTest.getConfig().animation.fps) || 30);
        setExportPhase(job, 'encoding MP4', 0, staged ? frameTotal : frames.length);
        _tauriInvoke(staged ? 'finish_mp4_export' :
          (destinationPath ? 'save_mp4_to_path' : 'save_mp4_real'), {
          jobId: job && job.id,
          frames: staged ? undefined : frames.map(function (b64) { return { b64: b64 }; }),
          fps: resolvedFps,
          path: destinationPath || undefined,
          capWidth: (typeof capWidth === 'number' && capWidth > 0) ? capWidth : null,
          border: (border && border.enabled) ? border : null,
          // ITER-070: the panel's rate-control pick; Rust defaults to upload.
          mp4Quality: mp4Quality === 'archive' ? 'archive' : 'upload',
        }).then(function (path) {
          if (job && !isActiveExportJob(job)) return;
          if (path) console.log('glyph-studio: saved MP4 to', path);
          if (job) setExportPhase(job, 'saved', frameTotal, frameTotal);
          exportFeedback(path ? 'Saved MP4 → ' + path : '');
          if (job) cleanupExportJob(job);
        }).catch(function (e) {
          if (job && !isActiveExportJob(job)) return;
          if (String(e) === 'cancelled') { exportFeedback(''); if (job) cleanupExportJob(job); return; }
          if (staged) {
            cancelNativeJob(job);
            if (job) setExportPhase(job, 'failed', 0, frameTotal);
            exportFeedback('MP4 export failed after staged capture: ' + e +
              '. No fallback ZIP was retained; please retry.', true);
            if (job) cleanupExportJob(job);
            return;
          }
          console.warn('save_mp4_real failed:', e, '— lazily building fallback ZIP');
          saveFallbackZip(blob, helpers, frames, 'mp4', job, e);
        });
      },
    });
    monitorCapture(testHook, frameTotal, onProgress, job);
  }
  function stamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }
  function saveBlobBrowser(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }
  /* True when an image is loaded.  Bridges to index.html's module-scoped
     `sourceImg` (this studio module can't see it directly).  Defaults to
     true when the hook is absent (browser/test contexts) so we never block
     a legitimate export. */
  function hasSource() {
    return typeof window.__glyphHasSource === 'function'
      ? window.__glyphHasSource() : true;
  }

  function snapshotPNG(canvas) {
    if (!canvas) canvas = document.querySelector('canvas.p5Canvas') || document.querySelector('canvas');
    if (!canvas) return;
    if (!hasSource()) { exportFeedback('Load an image before exporting.', true); return; }
    var inTauri = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
    var saveDataUrl = function (url) {
      if (inTauri) {
        window.__TAURI__.core.invoke('save_png', { dataUrl: url })
          .then(function (p) { if (p) console.log('glyph-studio: saved PNG to', p); })
          .catch(function (e) { if (e !== 'cancelled') console.warn('save_png:', e); });
        return;
      }
      var a = document.createElement('a');
      a.href = url;
      a.download = 'glyph-frame_' + stamp() + '.png';
      document.body.appendChild(a); a.click(); a.remove();
    };
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(function (blob) {
        if (!blob) { saveDataUrl(canvas.toDataURL('image/png')); return; }
        if (!inTauri) {
          saveBlobBrowser(blob, 'glyph-frame_' + stamp() + '.png');
          return;
        }
        var r = new FileReader();
        r.onload = function () { saveDataUrl(r.result); };
        r.onerror = function () { saveDataUrl(canvas.toDataURL('image/png')); };
        r.readAsDataURL(blob);
      }, 'image/png');
      return;
    }
    saveDataUrl(canvas.toDataURL('image/png'));
  }

  function snapshotWebP(canvas, quality) {
    if (!canvas) canvas = document.querySelector('canvas.p5Canvas') || document.querySelector('canvas');
    if (!canvas) return;
    if (!hasSource()) { exportFeedback('Load an image before exporting.', true); return; }
    var q = (typeof quality === 'number' && quality > 0 && quality <= 1) ? quality : 0.90;
    var inTauri = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
    if (typeof canvas.toBlob !== 'function') { snapshotPNG(canvas); return; }
    canvas.toBlob(function (blob) {
      if (!blob || blob.type !== 'image/webp') { snapshotPNG(canvas); return; }
      var filename = 'glyph-frame_' + stamp() + '.webp';
      if (!inTauri) { saveBlobBrowser(blob, filename); return; }
      blob.arrayBuffer().then(function (buf) {
        return window.__TAURI__.core.invoke('save_blob', {
          bytesB64: bytesToBase64(new Uint8Array(buf)),
          suggestedName: filename,
          extension: 'webp',
        });
      }).then(function (p) {
        if (p) { console.log('glyph-studio: saved WebP to', p); exportFeedback('Saved WebP → ' + p); }
      }).catch(function (e) {
        if (e !== 'cancelled') console.warn('save_webp:', e);
      });
    }, 'image/webp', q);
  }

  /* Native preset save/load (Tauri only) — falls back to browser flow when not in Tauri. */
  function savePresetNative(snap) {
    if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
      window.__TAURI__.core.invoke('save_preset_json', { json: JSON.stringify(snap, null, 2) })
        .then(function (p) { if (p) console.log('glyph-studio: saved preset to', p); })
        .catch(function (e) { if (e !== 'cancelled') console.warn('save_preset:', e); });
      return true;
    }
    return false;
  }
  function loadPresetNative(applyCb) {
    if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
      window.__TAURI__.core.invoke('load_preset_json')
        .then(function (txt) {
          try { applyCb(JSON.parse(txt)); }
          catch (e) { console.warn('glyph-studio: invalid preset JSON', e); }
        })
        .catch(function (e) { if (e !== 'cancelled') console.warn('load_preset:', e); });
      return true;
    }
    return false;
  }
  function pickImageNative(loadIntoP5, imageRef) {
    if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
      var token = beginSourceLoad();
      /* Use the path-aware variant so we can record the load in
         localStorage's recent-sources list.  Fall back to plain
         `pick_image` if the new command isn't registered (older builds). */
      window.__TAURI__.core.invoke('pick_image_with_path')
        .then(function (result) {
          if (!isCurrentSourceLoad(token)) return;
          var meta = sourcePayload(result);
          if (result && result.path && validateSourceMeta(meta, basename(result.path))) {
            loadNativeImageLatest(result.path, imageRef, basename(result.path), token, function (img) {
              if (loadIntoP5(img, meta) !== false) {
                try { addRecentSource(result.path); } catch (e) {}
              }
            }, function (err) {
              exportFeedback('Could not decode ' + basename(result && result.path) + ((err && err.message) ? ' — ' + err.message : '.'), true);
            });
          }
        })
        .catch(function (e) {
          if (!isCurrentSourceLoad(token)) return;
          if (e === 'cancelled') return;
          /* Older build — try the legacy pick_image.  No path tracking. */
          window.__TAURI__.core.invoke('pick_image')
            .then(function (result) {
              if (!isCurrentSourceLoad(token)) return;
              var meta = sourcePayload(result);
              if (meta.dataUrl && validateSourceMeta(meta, 'selected image')) {
                loadImageLatest(meta.dataUrl, token, function (img) { loadIntoP5(img, meta); });
              }
            })
            .catch(function (e2) { if (e2 !== 'cancelled') console.warn('pick_image:', e2); });
        });
      return true;
    }
    return false;
  }

  /* Recent-sources persistence: last 5 image paths the user opened.
     Stored in localStorage as JSON `[{path, name, ts}, ...]`.  Updated
     by both the file picker and the drag-drop hook (see loadFromFilePath
     in setupImageDrop).  Display name = basename(path). */
  var RECENT_KEY = 'glyphgrid:recentSources';
  function basename(p) {
    if (!p) return '';
    var s = String(p).split(/[/\\]/);
    return s[s.length - 1] || s[s.length - 2] || p;
  }
  function getRecentSources() {
    try {
      var raw = localStorage.getItem(RECENT_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }
  /* Set by the Recent dropdown builder in init(); lets addRecentSource
     refresh the visible options in-session (Tweakpane v3 bakes list
     options at addInput time — without this, a freshly-loaded image
     never appears until relaunch). */
  var _refreshRecentDropdown = null;
  function addRecentSource(path) {
    if (!path) return;
    var list = getRecentSources();
    list = list.filter(function (r) { return r.path !== path; });
    list.unshift({ path: path, name: basename(path), ts: Date.now() });
    list = list.slice(0, 5);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch (e) {}
    persistMirror(RECENT_KEY);          // BUG-006: survive relaunch
    if (_refreshRecentDropdown) { try { _refreshRecentDropdown(); } catch (e) {} }
  }
  /* Expose to setupImageDrop so the drag-drop path also tracks recents. */
  window.__glyphAddRecentSource = addRecentSource;

  /* Toast notification — small banner near the top of the window for
     non-blocking suggestions (e.g. "try invertSignal").  Click to
     dismiss; auto-fades after `ttlMs`.  Cream-on-charcoal palette to
     match the app aesthetic. */
  function showToast(msg, ttlMs) {
    var existing = document.getElementById('glyph-toast');
    if (existing) existing.parentNode.removeChild(existing);
    var t = document.createElement('div');
    t.id = 'glyph-toast';
    t.textContent = msg;
    t.style.cssText =
      'position:fixed; top:14px; left:50%; transform:translateX(-50%); ' +
      'background:rgba(20,18,16,0.93); color:#E8DDC8; ' +
      'padding:10px 18px; border-radius:6px; ' +
      'font:12px ui-monospace, "SF Mono", Menlo, monospace; ' +
      'z-index:9999; box-shadow:0 2px 10px rgba(0,0,0,0.35); ' +
      'cursor:pointer; opacity:0; transition:opacity 0.3s ease; ' +
      'max-width:520px; line-height:1.5;';
    t.title = 'click to dismiss';
    t.onclick = function () {
      if (t.parentNode) t.parentNode.removeChild(t);
    };
    document.body.appendChild(t);
    requestAnimationFrame(function () { t.style.opacity = '1'; });
    setTimeout(function () {
      t.style.opacity = '0';
      setTimeout(function () {
        if (t.parentNode) t.parentNode.removeChild(t);
      }, 300);
    }, ttlMs || 9000);
  }
  window.__glyphToast = showToast;

  /* Auto-suggest helper — when a freshly-loaded image is mostly bright
     (mean luminance > 60%) AND invertSignal is currently OFF, surface a
     toast suggesting the sketch-mode setting.  No auto-apply — the user
     might want the "filter" look intentionally.  Sampled every 16th pixel
     for speed (~1 ms on a 1024×574 frame). */
  /* 64x64 probe: the mean only needs a thumbnail.  img.loadPixels() read
     back the full-res source and pinned w*h*4 bytes on img.pixels for the
     session (≈384 MB for a 12000x8000 import) — ITER-043. */
  var _invertProbe = null;
  function maybeSuggestInvert(img, configRef) {
    var srcCanvas = img && (img.canvas || img.elt);
    if (!srcCanvas) return;
    if (!configRef || configRef.invertSignal) return;
    try {
      if (!_invertProbe) {
        _invertProbe = document.createElement('canvas');
        _invertProbe.width = 64;
        _invertProbe.height = 64;
      }
      var pctx = _invertProbe.getContext('2d', { willReadFrequently: true });
      pctx.clearRect(0, 0, 64, 64);
      pctx.drawImage(srcCanvas, 0, 0, 64, 64);
      var pixels = pctx.getImageData(0, 0, 64, 64).data;
      var sum = 0, n = 0;
      for (var i = 0; i < pixels.length; i += 4) {
        sum += 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
        n++;
      }
      if (n === 0) return;
      var meanPct = Math.round(sum / n / 255 * 100);
      if (meanPct > 60) {
        showToast(
          '💡 Bright source detected (' + meanPct + '% mean luminance). ' +
          'Try toggling `invert signal` in Mapping for the sketch / ink-on-paper look.',
          10000
        );
      }
    } catch (e) {
      /* drawImage/getImageData may fail mid-load; harmless. */
    }
  }
  window.__glyphMaybeSuggestInvert = maybeSuggestInvert;

  /* Still-image animation presets. These intentionally mutate only the
     existing renderer config: temporal dither, breathing, dispersal,
     mapping, palette, and export timing. */
  function ensureStillAnimDefaults(config) {
    if (!config.animation) config.animation = { fps: 30, duration: 6, loop: true };
    if (!config.dither) config.dither = {};
    if (!config.studio) config.studio = {};
    if (!config.studio.breathing) {
      config.studio.breathing = {
        emaAlpha: 0.35,
        gainSwing: 0.30,
        jitter: 0.05,
        pulseHz: 0.7,
      };
    }
    if (!config.dispersal) {
      config.dispersal = {
        enabled: false,
        startT: 0.5,
        endT: 0.95,
        intensity: 0.4,
        upwardBias: 0.7,
        swayAmount: 0.5,
        rippleAmt: 0.2,
      };
    }
    if (!config.postprocess) config.postprocess = {};
    if (!config.postprocess.vignette) config.postprocess.vignette = { enabled: false, strength: 0.55 };
    if (!config.postprocess.bloom) config.postprocess.bloom = { enabled: false, radius: 2.5, strength: 0.95 };
    if (!config.postprocess.halation) config.postprocess.halation = { enabled: false, strength: 0.70 };
  }

  function applyStillAnimationPreset(config, flavor) {
    ensureStillAnimDefaults(config);
    config.compat = 'v2';
    config.renderer = config.renderer || 'webgl';
    config.scene = 'studio';
    config.animation.loop = true;
    config.dither.mode = 'temporal';
    config.dither.asSourcePrefilter = true;
    config.selectionMode = 'brightness';

    if (flavor === 'subtle') {
      config.animation.duration = 5.0;
      config.animation.fps = 30;
      config.ramp = 'gradient';
      config.palette = 'cream-paper';
      config.colorMode = 'monochrome';
      config.glyphSet = null;
      config.brightnessGamma = 0.62;
      config.studio.breathing.emaAlpha = 0.30;
      config.studio.breathing.gainSwing = 0.16;
      config.studio.breathing.jitter = 0.025;
      config.studio.breathing.pulseHz = 0.55;
      config.dispersal.enabled = false;
      config.postprocess.vignette.enabled = true;
      config.postprocess.vignette.strength = 0.45;
      config.postprocess.bloom.enabled = false;
      config.postprocess.halation.enabled = false;
    } else if (flavor === 'living') {
      config.animation.duration = 6.0;
      config.animation.fps = 30;
      config.ramp = 'gradientNoSpace';
      config.palette = 'cyber-phosphor';
      config.colorMode = 'gradient';
      config.glyphSet = 'asciiDense';
      config.brightnessGamma = 0.70;
      config.studio.breathing.emaAlpha = 0.42;
      config.studio.breathing.gainSwing = 0.34;
      config.studio.breathing.jitter = 0.08;
      config.studio.breathing.pulseHz = 0.85;
      config.dispersal.enabled = false;
      config.postprocess.vignette.enabled = true;
      config.postprocess.vignette.strength = 0.58;
      config.postprocess.bloom.enabled = true;
      config.postprocess.bloom.radius = 1.4;
      config.postprocess.bloom.strength = 0.35;
      config.postprocess.halation.enabled = false;
    } else if (flavor === 'stardust') {
      config.animation.duration = 7.0;
      config.animation.fps = 30;
      config.ramp = 'gradient';
      config.palette = 'silver-charcoal';
      config.colorMode = 'gradient';
      config.glyphSet = null;
      config.brightnessGamma = 0.58;
      config.studio.breathing.emaAlpha = 0.34;
      config.studio.breathing.gainSwing = 0.26;
      config.studio.breathing.jitter = 0.04;
      config.studio.breathing.pulseHz = 0.65;
      config.dispersal.enabled = true;
      config.dispersal.startT = 0.66;
      config.dispersal.endT = 0.96;
      config.dispersal.intensity = 0.72;
      config.dispersal.upwardBias = 0.72;
      config.dispersal.swayAmount = 0.75;
      config.dispersal.rippleAmt = 0.22;
      config.postprocess.vignette.enabled = true;
      config.postprocess.vignette.strength = 0.62;
      config.postprocess.bloom.enabled = true;
      config.postprocess.bloom.radius = 1.8;
      config.postprocess.bloom.strength = 0.40;
      config.postprocess.halation.enabled = true;
      config.postprocess.halation.strength = 0.28;
    } else {
      config.animation.duration = 6.0;
      config.animation.fps = 30;
      config.ramp = 'gradient';
      config.palette = 'bone-charcoal';
      config.colorMode = 'monochrome';
      config.glyphSet = null;
      config.brightnessGamma = 0.52;
      config.invertSignal = true;
      config.bgThreshold = 0;
      config.studio.breathing.emaAlpha = 0.38;
      config.studio.breathing.gainSwing = 0.24;
      config.studio.breathing.jitter = 0.045;
      config.studio.breathing.pulseHz = 0.72;
      config.dispersal.enabled = false;
      config.postprocess.vignette.enabled = true;
      config.postprocess.vignette.strength = 0.50;
      config.postprocess.bloom.enabled = false;
      config.postprocess.halation.enabled = false;
    }
  }

  function clearSceneCaches(sceneCacheKeys) {
    if (sceneCacheKeys && window.SCENES) {
      for (var i = 0; i < sceneCacheKeys.length; i++) {
        for (var name in window.SCENES) {
          if (window.SCENES[name][sceneCacheKeys[i]]) dropSceneCache(window.SCENES[name], sceneCacheKeys[i]);
        }
      }
    }
  }


  /* ----------------------------------------------------------------
   * 5.  Build Tweakpane panel
   * ---------------------------------------------------------------- */
  function buildPane(Pane, opts) {
    var config = opts.config;
    var pane = new Pane({ title: opts.title || 'glyph-studio', container: opts.container });

    /* Structural settings are expensive because they invalidate grid-sized
       buffers, glyph atlases, or the render substrate. Bind those controls to
       staging objects and commit the latest group once after a short quiet
       period. Mapping/color controls remain directly bound and responsive. */
    var STRUCTURAL_DEBOUNCE_MS = 90;
    var structuralStates = [];
    var structuralPending = [];
    var structuralTimer = null;
    var inPaneRefresh = false;
    var nativePaneRefresh = pane.refresh.bind(pane);
    /* Apply staged values and hand the redraw to the host.  The commit is
       already coalesced (trailing debounce for sliders, single event for
       dropdowns), so tell __markChange to skip its own structural resume
       timer — otherwise discrete picks waited 125 + 100 ms (ITER-043). */
    function commitStructural(pending) {
      var scheduledByHost = false;
      for (var i = 0; i < pending.length; i++) {
        var item = pending[i];
        var next = item.toTarget ? item.toTarget(item.pending) : item.pending;
        item.target[item.key] = next;
        if (item.onCommit) item.onCommit(next);
        if (window.__markChange) {
          scheduledByHost = true;
          window.__markChange(item.label || item.key, { coalesced: true });
        }
      }
      if (!scheduledByHost) {
        try { if (typeof window.loop === 'function') window.loop(); else if (typeof loop === 'function') loop(); } catch (e) {}
      }
    }
    function scheduleStructuralCommit(state, value) {
      state.pending = value;
      if (structuralPending.indexOf(state) < 0) structuralPending.push(state);
      clearTimeout(structuralTimer);
      structuralTimer = setTimeout(function () {
        var pending = structuralPending.slice();
        structuralPending.length = 0;
        structuralTimer = null;
        commitStructural(pending);
      }, STRUCTURAL_DEBOUNCE_MS);
    }
    /* Dropdowns fire exactly one change per pick — nothing to coalesce, so
       commit immediately (flushing any pending slider values with it). */
    function commitStructuralNow(state, value) {
      state.pending = value;
      if (structuralPending.indexOf(state) < 0) structuralPending.push(state);
      clearTimeout(structuralTimer);
      structuralTimer = null;
      var pending = structuralPending.slice();
      structuralPending.length = 0;
      commitStructural(pending);
    }
    function addStructuralInput(folder, target, key, params, options) {
      options = options || {};
      var state = {
        target: target,
        key: key,
        label: options.label || key,
        onCommit: options.onCommit,
        toTarget: options.toTarget,
        fromTarget: options.fromTarget,
        pending: null,
        staging: {},
      };
      state.staging[key] = state.fromTarget ? state.fromTarget(target[key]) : target[key];
      structuralStates.push(state);
      var binding = folder.addInput(state.staging, key, params || {});
      state.binding = binding;
      var discrete = !!(params && params.options);
      binding.on('change', function (e) {
        if (inPaneRefresh) return;
        if (discrete) commitStructuralNow(state, e.value);
        else scheduleStructuralCommit(state, e.value);
      });
      return binding;
    }
    function syncStructuralInputs() {
      for (var i = 0; i < structuralStates.length; i++) {
        var state = structuralStates[i];
        state.staging[state.key] = state.fromTarget
          ? state.fromTarget(state.target[state.key])
          : state.target[state.key];
      }
    }
    pane.refresh = function () {
      clearTimeout(structuralTimer);
      structuralTimer = null;
      structuralPending.length = 0;
      syncStructuralInputs();
      inPaneRefresh = true;
      try {
        return nativePaneRefresh();
      } finally {
        inPaneRefresh = false;
      }
    };

    /* Tooltip helper — sets a native-browser `title` on the binding's
       row element so hover-text appears for confusing settings.  Tweakpane
       3.1 doesn't expose a `description` option; the row element is
       reachable via the BindingApi's `.element` accessor.  No-op if the
       binding API shape differs. */
    function tip(binding, text) {
      try {
        if (binding && text && binding.element) binding.element.setAttribute('title', text);
      } catch (e) {}
      return binding;
    }

    /* Phase 0 perf instrumentation — attach a single pane-level change
       listener that records every binding mutation for switch-latency
       tracking.  Tweakpane fires this for every addInput in any folder. */
    var nonRenderBindings = [];
    if (window.__markChange) {
      try {
        pane.on('change', function (ev) {
          if (inPaneRefresh) return;
          var target = ev && ev.target;
          for (var i = 0; i < structuralStates.length; i++) {
            if (structuralStates[i].binding === target) return;
          }
          for (var j = 0; j < nonRenderBindings.length; j++) {
            if (nonRenderBindings[j] === target) return;
          }
          var key = (ev && (ev.presetKey || (target && (target.key || target.label)))) || 'param';
          window.__markChange(key);
        });
      } catch (e) { /* old Tweakpane build may not expose pane.on */ }
    }

    /* Help — opens USER-GUIDE.md in the user's default markdown / text app
       via tauri-plugin-shell.  Sits at the top of the panel for
       discoverability.  No-op outside Tauri (browser preview). */
    if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
      pane.addButton({ title: '? User Guide' }).on('click', function () {
        window.__TAURI__.core.invoke('open_user_guide').catch(function (e) {
          console.warn('open_user_guide failed:', e);
        });
      });
    }

    var fImg = pane.addFolder({ title: 'Image' });
    fImg.addButton({ title: 'drag & drop an image anywhere' });
    /* Native picker — Tauri only. Falls back to a hidden <input type=file>
       when running in plain browser. */
    fImg.addButton({ title: 'Pick image…' }).on('click', function () {
      var swap = function (img, sourceMeta) {
        if (opts.imageRef && opts.imageRef.set && opts.imageRef.set(img, {
          sizeBytes: (sourceMeta && sourceMeta.sizeBytes) || 0,
        }) === false) {
          discardStaleImage(img);
          return false;
        }
        applyFastLoadDefaults(config);
        if (opts.sceneCacheKeys && window.SCENES) {
          clearSceneCaches(opts.sceneCacheKeys);
        }
        /* Refresh slider displays after imageRef.set's auto-tune of
           CONFIG.animation.duration (animated-source uploads). */
        if (opts.__refreshPane) opts.__refreshPane();
        try {
          if (typeof window.__glyphMaybeSuggestInvert === 'function') {
            window.__glyphMaybeSuggestInvert(img, config);
          }
        } catch (e) {}
        return true;
      };
      if (pickImageNative(swap, opts.imageRef)) return;
      var inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'image/*';
      inp.onchange = function () {
        if (inp.files && inp.files[0] && validateBrowserFile(inp.files[0])) {
          var token = beginSourceLoad();
          var u = URL.createObjectURL(inp.files[0]);
          loadImageLatest(u, token, function (img) {
            swap(img, { sizeBytes: inp.files[0].size || 0 });
            URL.revokeObjectURL(u);
          }, function () {
            exportFeedback('Could not decode ' + inp.files[0].name + '.', true);
            URL.revokeObjectURL(u);
          }, function () { URL.revokeObjectURL(u); });
        }
      };
      inp.click();
    });
    /* Clear image — wipe sourceImg + scene caches and revert to the
       "Drop an image to start" placeholder.  draw() at index.html:1041
       early-returns when sourceImg is null and re-renders the placeholder.
       Disabled while a recording is in progress so we don't kill an
       in-flight export. */
    fImg.addButton({ title: 'Clear image' }).on('click', function () {
      var rs = opts.testHook && opts.testHook.getRecState && opts.testHook.getRecState();
      if (rs && !rs.done) return;
      invalidateSourceLoads();
      if (opts.imageRef && opts.imageRef.set) opts.imageRef.set(null);
      if (opts.sceneCacheKeys && window.SCENES) {
        clearSceneCaches(opts.sceneCacheKeys);
      }
    });

    var fStill = pane.addFolder({ title: 'Animate Still' });
    /* One-click "pick a still photo → animated glyph loop". Generic
       picker (audit 2026-06-10: the draft hardcoded a personal
       /Users/... path, which also tripped gate A1); path-aware variant
       feeds the Recent list + BUG-006 persistence like every other
       load route. */
    fStill.addButton({ title: 'Pick image + animate…' }).on('click', function () {
      if (!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke)) {
        if (window.__glyphToast) window.__glyphToast('Image picking needs the desktop app.', 5000);
        return;
      }
      var token = beginSourceLoad();
      window.__TAURI__.core.invoke('pick_image_with_path')
        .then(function (result) {
          if (!isCurrentSourceLoad(token)) return;
          var meta = sourcePayload(result);
          if (!(result && result.path) || !validateSourceMeta(meta, basename(result.path))) return;
          loadNativeImageLatest(result.path, opts.imageRef, basename(result.path), token, function (img) {
            if (opts.imageRef && opts.imageRef.set && opts.imageRef.set(img, {
              sizeBytes: meta.sizeBytes || 0,
            }) === false) {
              discardStaleImage(img);
              return;
            }
            clearSceneCaches(opts.sceneCacheKeys);
            try { addRecentSource(result.path); } catch (e) {}
            applyStillAnimationPreset(config, 'portrait');
            if (opts.__refreshPane) opts.__refreshPane();
            if (window.__glyphToast) {
              window.__glyphToast('Loaded ' + basename(result.path) + ' with Portrait ASCII motion — try the other presets below.', 4500);
            }
            try { loop(); } catch (e) {}
          });
        })
        .catch(function (e) {
          if (!isCurrentSourceLoad(token)) return;
          if (e !== 'cancelled') console.warn('glyph-studio: pick+animate failed:', e);
        });
    });
    fStill.addButton({ title: 'Subtle shimmer' }).on('click', function () {
      applyStillAnimationPreset(config, 'subtle');
      if (opts.__refreshPane) opts.__refreshPane();
      try { loop(); } catch (e) {}
    });
    fStill.addButton({ title: 'Living glyphs' }).on('click', function () {
      applyStillAnimationPreset(config, 'living');
      if (opts.__refreshPane) opts.__refreshPane();
      try { loop(); } catch (e) {}
    });
    fStill.addButton({ title: 'Stardust outro' }).on('click', function () {
      applyStillAnimationPreset(config, 'stardust');
      if (opts.__refreshPane) opts.__refreshPane();
      try { loop(); } catch (e) {}
    });
    fStill.addButton({ title: 'Portrait ASCII' }).on('click', function () {
      applyStillAnimationPreset(config, 'portrait');
      if (opts.__refreshPane) opts.__refreshPane();
      try { loop(); } catch (e) {}
    });

    /* Recent sources dropdown — last 5 image paths persisted via the
       Rust kv store (BUG-006) with localStorage as the in-session cache.
       Tweakpane v3 bakes list options at addInput time, so the input is
       disposed + re-added in place whenever the list changes: after each
       image load (via _refreshRecentDropdown ← addRecentSource) and once
       _persistReady seeds localStorage from disk.  Browser preview:
       shows nothing. */
    var inTauriForRecent = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
    if (inTauriForRecent) {
      var recentBox = { sel: '' };
      function rebuildRecentOptions() {
        var list = getRecentSources();
        var opt = { '(none)': '' };
        for (var i = 0; i < list.length; i++) opt[list[i].name] = list[i].path;
        return opt;
      }
      var _recentBinding = null;
      function onRecentChange(e) {
        if (!e.value) return;
        var token = beginSourceLoad();
        window.__TAURI__.core.invoke('read_image_file', { path: e.value })
          .then(function (result) {
            if (!isCurrentSourceLoad(token)) return;
            var meta = sourcePayload(result);
            if (!validateSourceMeta(meta, basename(e.value))) return;
            loadNativeImageLatest(e.value, opts.imageRef, basename(e.value), token, function (img) {
              if (opts.imageRef && opts.imageRef.set && opts.imageRef.set(img, {
                sizeBytes: meta.sizeBytes || 0,
              }) === false) {
                discardStaleImage(img);
                return;
              }
              applyFastLoadDefaults(config);
              if (opts.sceneCacheKeys && window.SCENES) {
                clearSceneCaches(opts.sceneCacheKeys);
              }
              try { addRecentSource(e.value); } catch (_) {}
              try {
                if (typeof window.__glyphMaybeSuggestInvert === 'function') {
                  window.__glyphMaybeSuggestInvert(img, config);
                }
              } catch (_) {}
              if (opts.__refreshPane) opts.__refreshPane();
            });
          })
          .catch(function (err) {
            if (!isCurrentSourceLoad(token)) return;
            console.warn('Recent sources: load failed for', e.value, err);
          });
        recentBox.sel = '';
      }
      function buildRecentInput() {
        var index;
        if (_recentBinding) {
          index = fImg.children.indexOf(_recentBinding);
          _recentBinding.dispose();
        }
        var params = { label: 'Recent', options: rebuildRecentOptions() };
        if (typeof index === 'number' && index >= 0) params.index = index;
        recentBox.sel = '';
        _recentBinding = fImg.addInput(recentBox, 'sel', params);
        tip(_recentBinding, 'Last 5 images you opened. Pick one to re-load.');
        _recentBinding.on('change', onRecentChange);
      }
      buildRecentInput();
      _refreshRecentDropdown = buildRecentInput;
      _persistReady.then(function (seeded) { if (seeded) buildRecentInput(); });
    }

    var fGrid = pane.addFolder({ title: 'Grid' });
    if (!config.grid) config.grid = { cols: 240, rows: 120 };
    tip(addStructuralInput(fGrid, config.grid, 'cols', { min: 60, max: 400, step: 5 }),
        'Glyph columns. More = finer detail, smaller cells, slower render. cols × rows = total cell count.');
    tip(addStructuralInput(fGrid, config.grid, 'rows', { min: 40, max: 300, step: 5 }),
        'Glyph rows. Pair with cols. Default 240×120 ≈ 28,800 cells.');
    if (!config.font) config.font = { family: 'monospace', size: 8 };
    tip(addStructuralInput(fGrid, config.font, 'size', { min: 3, max: 14, step: 1 }, {
      onCommit: function () {
        swapFont(config);
      },
    }),
        'Glyph pixel size. Tune until characters bleed into neighbours and the grid pattern dissolves.');
    /* Sutskever Stage 1 — render substrate. cpu = proven canvas-2D
       sprite path. webgl = instanced-quad GPU path (opt-in; v1 covers
       the monochrome/no-postproc signature path, auto-falls back to cpu
       on GL failure). Bound to config so the panel's onChange fires
       __markChange('renderer') → switch-latency captured by the bench. */
    if (config.renderer === undefined) config.renderer = 'webgl';
    tip(addStructuralInput(fGrid, config, 'renderer', { options: { cpu: 'cpu', webgl: 'webgl' } }),
        'Render substrate. webgl uses one instanced GPU draw for the whole grid (massive dense-grid win); v1 is gated to the monochrome no-postproc path and auto-falls back to cpu if WebGL is unavailable.');

    var fMap = pane.addFolder({ title: 'Mapping' });
    if (opts.ramps) {
      var rampOpts = {};
      Object.keys(opts.ramps).forEach(function (k) { rampOpts[k] = k; });
      tip(fMap.addInput(config, 'ramp', { options: rampOpts }),
          'Character set ordered by visual density. `gradient` is default. Try `blockShaded` for solid texture.');
    }
    tip(fMap.addInput(config, 'brightnessGamma', { min: 0.2, max: 2.5, step: 0.05 }),
        'Curve applied to source brightness. <0.5 = high-contrast stipple. >1.0 = lifts mid-tones, more cream.');
    if (config.invertSignal === undefined) config.invertSignal = false;
    tip(fMap.addInput(config, 'invertSignal', { label: 'invert signal' }),
        'Flip bright↔dark. ON = dark source becomes drawn ink, bright becomes cream paper. Use for white-bg sources.');

    if (config.bgThreshold === undefined) config.bgThreshold = 0;
    tip(fMap.addInput(config, 'bgThreshold', { min: 0, max: 1, step: 0.05, label: 'bg threshold' }),
        'Source pixels brighter than this are forced to palette bg (cream). Carves negative space. 0 = off.');
    tip(addStructuralInput(fMap, config, 'samplingStrategy', {
      options: { average: 'average', nearest: 'nearest', 'edge-weighted': 'edge-weighted' },
    }), 'How each cell reads source pixels. `average` for photos, `nearest` for sprite art, `edge-weighted` preserves thin lines.');

    if (!config.prefilter) config.prefilter = { mode: 'none' };
    var fPreprocess = pane.addFolder({ title: 'Source preprocessing', expanded: false });
    tip(addStructuralInput(fPreprocess, config.prefilter, 'mode', {
      options: { none: 'none', 'XDoG edges': 'xdog' },
    }, {
      label: 'prefilter',
      onCommit: function () { clearSceneCaches(opts.sceneCacheKeys); },
    }), 'Source-wide preprocessing is expensive. Changes wait 125 ms so dragging other structural controls does not queue redundant full-image work.');

    /* Dither folder — Stage 2B exposes the new STBN mode alongside the
       existing modes. STBN gives smoother substrate breathing than the
       hash-based `temporal` mode without flicker. */
    if (config.dither) {
      var fDth = pane.addFolder({ title: 'Dither', expanded: false });
      tip(fDth.addInput(config.dither, 'mode', {
        options: {
          none: 'none',
          bayer4: 'bayer4',
          bayer8: 'bayer8',
          blueNoise: 'blueNoise',
          temporal: 'temporal',
          'stbn (smooth temporal blue noise)': 'stbn',
          floydSteinberg: 'floydSteinberg',
          atkinson: 'atkinson',
          jarvisJudiceNinke: 'jarvisJudiceNinke',
        },
      }), 'Quantization noise pattern. `temporal` (default) animates the grid each frame. Only applies in brightness selection mode.');
      if (typeof config.dither.levels === 'number') {
        tip(fDth.addInput(config.dither, 'levels', { min: 2, max: 32, step: 1 }),
            'Number of brightness bands. Lower = chunkier, higher = more glyph variety.');
      }
      if (typeof config.dither.asSourcePrefilter === 'boolean') {
        tip(fDth.addInput(config.dither, 'asSourcePrefilter'),
            'Run dither over the source image before cell signal computation. Only applies for `temporal` mode.');
      }
    }

    var fCol = pane.addFolder({ title: 'Color' });
    if (opts.palettes) {
      var palOpts = {};
      Object.keys(opts.palettes).forEach(function (k) { palOpts[k] = k; });
      tip(fCol.addInput(config, 'palette', { options: palOpts }),
          'Background colour + ink stops. `cream-paper` is the signature look. Pairs with `monochrome` colorMode.');
    }
    tip(fCol.addInput(config, 'colorMode', {
      options: { preserve: 'preserve', monochrome: 'monochrome', duotone: 'duotone', gradient: 'gradient' },
    }), 'How palette maps to cells. `monochrome` = single ink with alpha. `gradient` = OKLab interp across all stops.');

    var fSel = pane.addFolder({ title: 'Selection (advanced)', expanded: false });
    tip(addStructuralInput(fSel, config, 'selectionMode', {
      options: {
        brightness: 'brightness', shape: 'shape',
        'shape-edge-aware': 'shape-edge-aware', 'edge-directional': 'edge-directional',
        'flow (ETF)': 'flow',
      },
    }), 'How glyphs are picked per cell. `brightness` = fast ramp lookup. `shape-edge-aware` = best aesthetic, ~4× slower. `flow` = strokes follow the image contours (structure-tensor ETF).');
    /* Flow (ETF) tuning — v0.1.6. */
    if (!config.flow) config.flow = { coherence: 0.30, energy: 0.06, smoothing: 2 };
    tip(fSel.addInput(config.flow, 'coherence', { min: 0, max: 0.9, step: 0.05, label: 'flow coherence' }),
        'How directionally consistent a neighbourhood must be before its cells become flow strokes. Lower = more hatching, higher = strokes only on clean edges.');
    tip(fSel.addInput(config.flow, 'smoothing', { min: 0, max: 6, step: 1, label: 'flow smoothing' }),
        'Structure-tensor smoothing passes. More = longer, calmer strokes that bridge texture noise.');
    var _gsBinding = addStructuralInput(fSel, config, 'glyphSet', {
      label: 'glyphSet',
      options: {
        none: 'null', ascii: 'ascii', asciiDense: 'asciiDense',
        blockElements: 'blockElements', braille: 'braille',
        sextant: 'sextant', octant: 'octant',
      },
    }, {
      fromTarget: function (value) { return value || 'null'; },
      toTarget: function (value) { return value === 'null' ? null : value; },
      onCommit: function () {
        swapFont(config);
      },
    });
    tip(_gsBinding, 'Atlas used by shape modes. `octant` (Unicode 16) gives the densest texture; `ascii` is widely compatible.');

    if (config.studio && config.studio.breathing) {
      var fBr = pane.addFolder({ title: 'Breathing' });
      tip(fBr.addInput(config.studio.breathing, 'emaAlpha', { min: 0, max: 1, step: 0.01 }),
          'EMA smoothing factor. 0 = flicker, 1 = frozen. 0.35 = relaxed breathing.');
      tip(fBr.addInput(config.studio.breathing, 'gainSwing', { min: 0, max: 0.6, step: 0.01, label: 'gain swing' }),
          'Per-frame brightness pulse magnitude. 0 = no pulse, 0.5 = strong heartbeat.');
      tip(fBr.addInput(config.studio.breathing, 'jitter', { min: 0, max: 0.2, step: 0.005 }),
          'Per-cell random offset each frame. Higher = more "live" texture.');
      tip(fBr.addInput(config.studio.breathing, 'pulseHz', { min: 0.1, max: 3, step: 0.05 }),
          'Gain swing rate in Hz. 0.7 = once per 1.4s. Slow = meditative, fast = nervous.');
    }

    /* Dispersal — stardust effect.  Each inked cell drifts off in a seeded
       random direction (upward-biased) and fades out across a tunable
       startT → endT window.  Cream-paper bg is naturally exempt (cells
       with space-glyphs render nothing anyway).  Read at draw-time per
       index.html ITER-018. */
    if (!config.dispersal) {
      config.dispersal = {
        enabled: false, startT: 0.5, endT: 0.95,
        intensity: 0.4, upwardBias: 0.7, swayAmount: 0.5, rippleAmt: 0.2,
      };
    }
    var fDis = pane.addFolder({ title: 'Dispersal', expanded: false });
    tip(fDis.addInput(config.dispersal, 'enabled'),
        'Stardust drift effect. Inked cells fly off and fade between startT and endT (fractions of animation duration). End state: blank cream paper.');
    tip(fDis.addInput(config.dispersal, 'startT', { min: 0, max: 1, step: 0.01, label: 'start T' }),
        'When the drift begins, as a fraction of animation.duration. 0 = from frame 0, 0.5 = halfway through.');
    tip(fDis.addInput(config.dispersal, 'endT', { min: 0, max: 1, step: 0.01, label: 'end T' }),
        'When fully dispersed (alpha = 0). Set ≤ 1.0 so the last frames are blank cream.');
    tip(fDis.addInput(config.dispersal, 'intensity', { min: 0, max: 2, step: 0.05 }),
        'Max drift distance as a fraction of canvas height. 0.4 ≈ 40% of canvas. Higher = particles fly further off-screen.');
    tip(fDis.addInput(config.dispersal, 'upwardBias', { min: 0, max: 1, step: 0.05, label: 'upward bias' }),
        '0 = random direction, 1 = straight up. 0.7 reads as "lifting away".');
    tip(fDis.addInput(config.dispersal, 'swayAmount', { min: 0, max: 2, step: 0.05, label: 'sway' }),
        'Horizontal sine wobble during drift. Subtle organic feel; 0 disables.');
    tip(fDis.addInput(config.dispersal, 'rippleAmt', { min: 0, max: 0.5, step: 0.01, label: 'ripple' }),
        'Per-cell start-time jitter. 0 = all cells start dispersing at startT. 0.3 = 30% of cells start later, creating a ripple.');

    if (config.postprocess) {
      /* Stage 3A: ensure crtBeam config block exists so the slider appears
         even if the scene didn't pre-declare it. */
      if (!config.postprocess.crtBeam) {
        config.postprocess.crtBeam = {
          enabled: false, intensity: 0.45, beamWidth: 0.18,
          speed: 1.0, slotMask: true, slotStrength: 0.20,
        };
      }
      /* Kawaii overlay — soft pink hearts + sparkles. Default off so the
         studio doesn't surprise users; enable per-piece via slider. */
      if (!config.postprocess.kawaii) {
        config.postprocess.kawaii = {
          enabled: false, intensity: 0.85,
          heartCount: 12, sparkleCount: 28, twinkleCount: 60,
          speed: 1.0,
          hueR: 255, hueG: 105, hueB: 180,
        };
      }
      var fPP = pane.addFolder({ title: 'Postprocess', expanded: false });
      ['vignette', 'bloom', 'halation', 'scanlines', 'chromaticAberration', 'phosphorDecay', 'depthFog', 'crtBeam', 'kawaii'].forEach(function (key) {
        if (!config.postprocess[key]) return;
        var sub = fPP.addFolder({ title: key, expanded: false });
        var P = config.postprocess[key];
        if ('enabled' in P) sub.addInput(P, 'enabled');
        if ('strength' in P) sub.addInput(P, 'strength', { min: 0, max: 1.5, step: 0.05 });
        if ('intensity' in P) sub.addInput(P, 'intensity', { min: 0, max: 1.5, step: 0.05 });
        if ('radius' in P) sub.addInput(P, 'radius', { min: 0.5, max: 8, step: 0.5 });
        if ('amount' in P) sub.addInput(P, 'amount', { min: 0, max: 5, step: 0.1 });
        if ('decay' in P) sub.addInput(P, 'decay', { min: 0, max: 1, step: 0.01 });
        if ('period' in P) sub.addInput(P, 'period', { min: 1, max: 8, step: 1 });
        if ('beamWidth' in P) sub.addInput(P, 'beamWidth', { min: 0.05, max: 0.6, step: 0.01 });
        if ('speed' in P) sub.addInput(P, 'speed', { min: 0.1, max: 4, step: 0.05 });
        if ('slotMask' in P) sub.addInput(P, 'slotMask');
        if ('slotStrength' in P) sub.addInput(P, 'slotStrength', { min: 0, max: 0.6, step: 0.01 });
        // Kawaii-specific sliders
        if ('heartCount' in P) sub.addInput(P, 'heartCount', { min: 0, max: 60, step: 1 });
        if ('sparkleCount' in P) sub.addInput(P, 'sparkleCount', { min: 0, max: 120, step: 1 });
        if ('twinkleCount' in P) sub.addInput(P, 'twinkleCount', { min: 0, max: 200, step: 1 });
        if ('hueR' in P) sub.addInput(P, 'hueR', { min: 0, max: 255, step: 1, label: 'hue R' });
        if ('hueG' in P) sub.addInput(P, 'hueG', { min: 0, max: 255, step: 1, label: 'hue G' });
        if ('hueB' in P) sub.addInput(P, 'hueB', { min: 0, max: 255, step: 1, label: 'hue B' });
      });
    }

    var fAnim = pane.addFolder({ title: 'Animation', expanded: false });
    if (!config.animation) config.animation = { fps: 30, duration: 6, loop: true };
    /* Slider cap raised from 20 → 60 s so animated-source uploads with
       longer loops (10+ s anime GIFs) don't get visually clamped.
       Programmatic duration values beyond the slider max still work.
       Step lowered from 0.5 → 0.1 so animated-GIF auto-tune can preserve
       sub-half-second loops without rounding (e.g. kaneki.gif 2.70 s
       was getting snapped to 2.50 s by Tweakpane's step constraint
       during pane.refresh, costing 6 frames of source motion). */
    fAnim.addInput(config.animation, 'duration', { min: 0.5, max: 60, step: 0.1 });
    fAnim.addInput(config.animation, 'fps', { min: 12, max: 60, step: 6 });
    fAnim.addInput(config.animation, 'loop');
    /* Temporal glyph stability (v0.1.6) — per-cell Schmitt trigger on
       the ramp index. Damps character shimmer in animated renders while
       keeping the continuous alpha breathing. */
    if (!config.temporalStability) config.temporalStability = { enabled: false, strength: 0.75 };
    tip(fAnim.addInput(config.temporalStability, 'enabled', { label: 'stabilize glyphs' }),
        'Anti-flicker: a cell only swaps characters when its brightness clearly crosses into another bucket. Kills shimmer in animated exports; breathing alpha is unaffected.');
    tip(fAnim.addInput(config.temporalStability, 'strength', { min: 0, max: 2, step: 0.05 }),
        'Hysteresis width. Higher = steadier glyphs, slower to react to real changes.');

    /* Timeline (ITER-075, R2) — keyframe tracks on CONFIG paths, evaluated
       per frame into a shadow config (index.html draw()), so the sliders
       above keep showing base values.  Tracks come from presets, the CLI
       (`--timeline`), batch manifests and MCP; v1 UI is enable + a u scrub
       that pauses the loop, no canvas timeline yet. */
    if (!config.timeline) config.timeline = { enabled: false, tracks: {} };
    if (!config.timeline.tracks) config.timeline.tracks = {};
    var fTl = pane.addFolder({ title: 'Timeline', expanded: false });
    tip(fTl.addInput(config.timeline, 'enabled'),
        'Play the keyframe tracks loaded from a preset or the CLI. Off = the panel values render as-is.');
    var tlState = {
      u: 0,
      get tracks() {
        var t = config.timeline.tracks || {};
        var ks = Object.keys(t);
        return ks.length ? ks.map(function (k) {
          return k + ' (' + ((t[k] && t[k].length) || 0) + ')';
        }).join(', ') : 'none';
      },
    };
    var tlTrackMon = fTl.addMonitor(tlState, 'tracks', { label: 'tracks', interval: 0 });
    var tlScrub = fTl.addInput(tlState, 'u', { min: 0, max: 1, step: 0.001, label: 'scrub u' });
    nonRenderBindings.push(tlScrub);
    var tlScrubRaf = 0;
    var tlScrubVal = 0;
    tlScrub.on('change', function (e) {
      if (inPaneRefresh) return;
      tlScrubVal = e.value;
      if (!tlScrubRaf && typeof requestAnimationFrame === 'function') {
        tlScrubRaf = requestAnimationFrame(function () {
          tlScrubRaf = 0;
          if (window.__timelineScrub) window.__timelineScrub(tlScrubVal);
        });
      } else if (typeof requestAnimationFrame !== 'function') {
        if (window.__timelineScrub) window.__timelineScrub(tlScrubVal);
      }
    });
    if (fTl.on) fTl.on('fold', function (e) { if (e && e.expanded && tlTrackMon && tlTrackMon.refresh) tlTrackMon.refresh(); });
    tip(tlScrub, 'Preview the timeline at this loop position (0 = start, 1 = end). Pauses playback until Resume.');
    fTl.addButton({ title: 'Resume loop' }).on('click', function () {
      if (window.__timelineScrub) window.__timelineScrub(null);
    });

    /* Text (ITER-076, R3) — kinetic typography as the source.  The raster
       is built in index.html (syncTextSource / the 'text' FrameSource);
       this folder edits CONFIG.textSource.  The textarea edits line 1 (rows
       split on newlines); Import SRT/LRC replaces the lines with timed cues.
       Font list: the bundled faces + the system fonts that are really there
       (document.fonts.check, then a width test against two generic
       fallbacks — check() alone answers true for a family it has no face
       for). */
    var TXT = window.GlyphGrid && window.GlyphGrid.text;
    if (TXT && config.textSource) {
      var ts = config.textSource;
      if (!Array.isArray(ts.lines)) ts.lines = [];
      var kickText = function () { if (inPaneRefresh) return; if (window.__textSourceKick) window.__textSourceKick(); };
      var fText = pane.addFolder({ title: 'Text', expanded: false });
      fText.on('change', kickText);
      tip(fText.addInput(ts, 'enabled', { label: 'text source' }),
          'Render the text below as the source (instead of, or composited onto, the image).');
      var area = document.createElement('textarea');
      area.rows = 3;
      area.placeholder = 'Type a title… (new line = new row)';
      area.setAttribute('aria-label', 'Text source, line 1');
      area.style.cssText = 'box-sizing:border-box;width:calc(100% - 8px);margin:4px;resize:vertical;'
        + 'font:12px ui-monospace,Menlo,monospace;background:var(--tp-input-background-color,#222);'
        + 'color:var(--tp-input-foreground-color,#ddd);border:1px solid rgba(127,127,127,.45);border-radius:2px;';
      area.value = (ts.lines[0] && ts.lines[0].text) || '';
      area.addEventListener('input', function () {
        if (!ts.lines.length) ts.lines.push({ text: '', start: 0 });
        ts.lines[0].text = area.value;
        if (area.value && !ts.enabled) { ts.enabled = true; pane.refresh(); }
        kickText();
      });
      var fTextBody = fText.element && fText.element.querySelector('.tp-fldv_c');
      if (fTextBody) fTextBody.appendChild(area);
      var txtState = {
        get cues() { return ts.lines.length + (ts.lines.length === 1 ? ' line' : ' lines'); },
      };
      var txtCuesMon = fText.addMonitor(txtState, 'cues', { label: 'lines', interval: 0 });
      if (fText.on) fText.on('fold', function (e) { if (e && e.expanded && txtCuesMon && txtCuesMon.refresh) txtCuesMon.refresh(); });
      var fontOpts = {};
      var _fontProbeCtx = null;
      var fontAvailable = function (f) {
        try {
          if (document.fonts && !document.fonts.check('12px "' + f + '"')) return false;
          if (!_fontProbeCtx) _fontProbeCtx = document.createElement('canvas').getContext('2d');
          if (!_fontProbeCtx) return false;
          _fontProbeCtx.font = '24px "' + f + '", monospace';
          var a = _fontProbeCtx.measureText('mmmmmmmmmmlli1WQ').width;
          _fontProbeCtx.font = '24px "' + f + '", serif';
          return a === _fontProbeCtx.measureText('mmmmmmmmmmlli1WQ').width;
        } catch (e) { return false; }
      };
      TXT.BUNDLED_FONTS.forEach(function (f) { fontOpts[f + ' (bundled)'] = f; });
      TXT.SYSTEM_FONTS.forEach(function (f) { if (fontAvailable(f)) fontOpts[f] = f; });
      if (ts.font && Object.keys(fontOpts).map(function (k) { return fontOpts[k]; }).indexOf(ts.font) < 0) fontOpts[ts.font] = ts.font;
      tip(fText.addInput(ts, 'font', { options: fontOpts }),
          'Bundled faces render the same on every machine; system fonts depend on what is installed.');
      tip(fText.addInput(ts, 'size', { min: 8, max: 400, step: 1 }),
          'Font size in px at the text canvas height (' + ts.h + ' px). The status bar warns when stems get thinner than one glyph cell.');
      fText.addInput(ts, 'weight', { options: { regular: 400, bold: 700, black: 900 } });
      fText.addInput(ts, 'align', { options: { left: 'left', center: 'center', right: 'right' } });
      fText.addInput(ts, 'x', { min: 0, max: 1, step: 0.01 });
      fText.addInput(ts, 'y', { min: 0, max: 1, step: 0.01 });
      var animOpts = {};
      TXT.ANIMS.forEach(function (a) { animOpts[a] = a; });
      tip(fText.addInput(ts, 'anim', { options: animOpts }),
          'How each line enters (and leaves, when it has an end time): typewriter, rise, fade, scale.');
      fText.addInput(ts, 'easeIn', { min: 0, max: 5, step: 0.05, label: 'in (s)' });
      fText.addInput(ts, 'easeOut', { min: 0, max: 5, step: 0.05, label: 'out (s)' });
      fText.addInput(ts, 'fg', { label: 'text colour' });
      fText.addInput(ts, 'bg', { label: 'background' });
      var blendOpts = {};
      TXT.BLENDS.forEach(function (b) { blendOpts[b] = b; });
      tip(fText.addInput(ts, 'blend', { options: blendOpts }),
          'With an image loaded: replace = text only; multiply darkens the image with the letters; screen lightens; mask shows the image only inside the letters.');
      fText.addButton({ title: 'Import SRT/LRC…' }).on('click', function () {
        var inp = document.createElement('input');
        inp.type = 'file'; inp.accept = '.srt,.lrc,text/plain';
        inp.onchange = function () {
          var f = inp.files && inp.files[0];
          if (!f) return;
          f.text().then(function (body) {
            var n = window.__textSourceImport(body, f.name, { replace: true });
            area.value = (ts.lines[0] && ts.lines[0].text) || '';
            if (opts.__refreshPane) opts.__refreshPane(); else pane.refresh();
            exportFeedback('Imported ' + n + ' cues from ' + f.name + '; loop set to the last cue.', false);
          }).catch(function (e) {
            exportFeedback('Could not import ' + f.name + ': ' + ((e && e.message) || e), true);
          });
        };
        inp.click();
      });
      fText.addButton({ title: 'Clear lines' }).on('click', function () {
        ts.lines = [];
        area.value = '';
        kickText();
      });
    }

    /* Video (ITER-077, R4).  Clips load like images (Pick image… or
       drag-drop an mp4 / mov / m4v / webm).  decode picks the decoder for
       the NEXT clip opened; camera swaps the webcam in as the source while
       it is on (experimental — needs the macOS camera permission).
       ITER-078: camera binds the runtime-only opts.cameraState, never
       config — a loaded preset cannot flip it. */
    if (window.GlyphGrid && window.GlyphGrid.video && config.video) {
      var fVideo = pane.addFolder({ title: 'Video', expanded: false });
      var kickCam = function () { if (window.__videoCameraKick) window.__videoCameraKick(); };
      var vOpts = {};
      window.GlyphGrid.video.DECODERS.forEach(function (d) { vOpts[d] = d; });
      tip(fVideo.addInput(config.video, 'decode', { options: vOpts }),
          'auto: H.264 MP4/MOV decode frame-exactly in Rust (openh264); other codecs (HEVC, WebM) use the WebView. native: Rust only. webview: always the WebView seek path. Applies to the next clip you open.');
      if (opts.cameraState) {
        tip(fVideo.addInput(opts.cameraState, 'camera', { label: 'camera (beta)' }).on('change', kickCam),
            'Use the webcam as the source (GUI only, experimental). Turning it off restores the previous source. Live camera exports are not frame-reproducible. Never saved in presets.');
      }
      tip(fVideo.addInput(config.video, 'mirror').on('change', kickCam),
          'Mirror the camera image horizontally (selfie view).');
    }

    /* Perf — Phase 0 instrumentation. Live rolling averages of per-stage
       frame time + last switch latency. Click "Report (console)" to
       dump full averages to dev console. Click "Clear" to reset the
       ring buffer. */
    if (window.__perfReport) {
      var fPerf = pane.addFolder({ title: 'Perf', expanded: false });
      var perfState = { total: 0, fps: 0, scene: 0, lum: 0, downsample: 0, ema: 0, dither: 0, grid: 0, select: 0, draw: 0, postproc: 0, lastSwitch: '—' };
      var perfMons = [
        fPerf.addMonitor(perfState, 'total', { label: 'total ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'fps', { label: 'fps', interval: 0 }),
        fPerf.addMonitor(perfState, 'scene', { label: 'scene ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'lum', { label: 'lum ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'downsample', { label: 'downsample ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'ema', { label: 'ema ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'dither', { label: 'dither ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'grid', { label: 'grid ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'select', { label: '  select ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'draw', { label: '  draw ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'postproc', { label: 'postproc ms', interval: 0 }),
        fPerf.addMonitor(perfState, 'lastSwitch', { label: 'last switch', interval: 0 }),
      ];
      fPerf.addButton({ title: 'Report (console)' }).on('click', function () { window.__perfReport(); });
      fPerf.addButton({ title: 'Clear' }).on('click', function () { window.__perfClear(); });

      /* Only poll perf stats while the Perf folder is actually expanded (zero idle wakeups). */
      var perfTimer = null;
      function tickPerf() {
        if (document.hidden) return;
        var ring = window.__perfRing && window.__perfRing();
        if (!ring || !ring.length) return;
        var sum = { total: 0, scene: 0, _lum: 0, _downsample: 0, _ema: 0, _dither: 0, grid: 0, _select: 0, _draw: 0, postprocess: 0 };
        for (var i = 0; i < ring.length; i++) {
          sum.total += ring[i].total;
          sum.scene += ring[i].stages.scene || 0;
          sum._lum += ring[i].stages._lum || 0;
          sum._downsample += ring[i].stages._downsample || 0;
          sum._ema += ring[i].stages._ema || 0;
          sum._dither += ring[i].stages._dither || 0;
          sum.grid += ring[i].stages.grid || 0;
          sum._select += ring[i].stages._select || 0;
          sum._draw += ring[i].stages._draw || 0;
          sum.postprocess += ring[i].stages.postprocess || 0;
        }
        var n = ring.length;
        perfState.total = +(sum.total / n).toFixed(1);
        perfState.fps = perfState.total > 0 ? +(1000 / perfState.total).toFixed(1) : 0;
        perfState.scene = +(sum.scene / n).toFixed(1);
        perfState.lum = +(sum._lum / n).toFixed(1);
        perfState.downsample = +(sum._downsample / n).toFixed(1);
        perfState.ema = +(sum._ema / n).toFixed(1);
        perfState.dither = +(sum._dither / n).toFixed(1);
        perfState.grid = +(sum.grid / n).toFixed(1);
        perfState.select = +(sum._select / n).toFixed(1);
        perfState.draw = +(sum._draw / n).toFixed(1);
        perfState.postproc = +(sum.postprocess / n).toFixed(1);
        for (var k = 0; k < perfMons.length; k++) {
          if (perfMons[k] && typeof perfMons[k].refresh === 'function') perfMons[k].refresh();
        }
      }
      if (fPerf.on) {
        fPerf.on('fold', function (e) {
          if (e && e.expanded) {
            tickPerf();
            if (!perfTimer) perfTimer = setInterval(tickPerf, 500);
          } else if (perfTimer) {
            clearInterval(perfTimer);
            perfTimer = null;
          }
        });
      }
    }

    /* Presets */
    var fPre = pane.addFolder({ title: 'Presets' });
    var presetState = { name: '' };
    nonRenderBindings.push(fPre.addInput(presetState, 'name', { label: 'Save as' }));
    fPre.addButton({ title: 'Save current' }).on('click', function () {
      if (!presetState.name) return;
      savePreset(presetState.name, snapshotConfig(config));
      console.log('glyph-studio: saved preset', presetState.name);
      try { showToast('Preset saved: ' + presetState.name, 2600); } catch (e) {}
      buildLoadInput();   // make the new preset selectable immediately
    });
    /* Load dropdown — same dispose+re-add pattern as the Recent input
       (Tweakpane v3 bakes options at addInput time; BUG-006 seeds
       presets from disk asynchronously after init). */
    var slot = { sel: '' };
    function rebuildLoad() {
      var pres = listPresets();
      var o = { '— select —': '' };
      pres.forEach(function (n) { o[n] = n; });
      return o;
    }
    var _loadBinding = null;
    function buildLoadInput() {
      var index;
      if (_loadBinding) {
        index = fPre.children.indexOf(_loadBinding);
        _loadBinding.dispose();
      }
      var params = { label: 'Load', options: rebuildLoad() };
      if (typeof index === 'number' && index >= 0) params.index = index;
      slot.sel = '';
      _loadBinding = fPre.addInput(slot, 'sel', params);
      _loadBinding.on('change', function (e) {
        if (!e.value) return;
        var p = loadPreset(e.value);
        if (p) { applyPreset(config, p); pane.refresh(); }
      });
    }
    buildLoadInput();
    _persistReady.then(function (seeded) { if (seeded) buildLoadInput(); });
    fPre.addButton({ title: 'Export JSON' }).on('click', function () {
      var snap = snapshotConfig(config);
      if (savePresetNative(snap)) return;
      exportJSON(snap, (presetState.name || 'glyph-preset') + '.json');
    });
    fPre.addButton({ title: 'Import JSON' }).on('click', function () {
      if (loadPresetNative(function (p) { applyPreset(config, p); pane.refresh(); })) return;
      var inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'application/json,.json';
      inp.onchange = function () {
        if (inp.files && inp.files[0]) importJSON(inp.files[0], function (p) {
          applyPreset(config, p); pane.refresh();
        });
      };
      inp.click();
    });
    fPre.addButton({ title: 'Copy share URL' }).on('click', function () {
      var url = shareURL(snapshotConfig(config));
      if (navigator.clipboard) navigator.clipboard.writeText(url);
      else prompt('Share URL', url);
    });

    var fExp = pane.addFolder({ title: 'Export' });
    var exportJobUi = { phase: 'idle', progress: '—' };
    var expPhaseMon = fExp.addMonitor(exportJobUi, 'phase', { label: 'status', interval: 0 });
    var expProgMon = fExp.addMonitor(exportJobUi, 'progress', { label: 'progress', interval: 0 });
    var btnCancelExport = fExp.addButton({ title: 'Cancel export' });
    btnCancelExport.disabled = true;
    function updateExportJobUi(phase, completed, total, job) {
      exportJobUi.phase = phase || 'idle';
      exportJobUi.progress = total > 0
        ? completed + ' / ' + total + ' (' + Math.round(completed / total * 100) + '%)'
        : '—';
      btnCancelExport.disabled = !job || job.settled || phase === 'saved' ||
        phase === 'cancelled' || phase === 'failed' || phase === 'ZIP downloaded' ||
        phase === 'fallback ZIP saved';
      if (expPhaseMon && typeof expPhaseMon.refresh === 'function') expPhaseMon.refresh();
      if (expProgMon && typeof expProgMon.refresh === 'function') expProgMon.refresh();
    }
    btnCancelExport.on('click', function () {
      cancelActiveExport(opts.testHook);
    });
    fExp.addButton({ title: 'Snapshot PNG' }).on('click', function () {
      snapshotPNG(document.querySelector('canvas.p5Canvas') || document.querySelector('canvas'));
    });
    var btnWebp = fExp.addButton({ title: 'Snapshot WebP (compact)' });
    tip(btnWebp, 'High-quality WebP snapshot (~60–85% smaller than PNG at quality 90). Falls back to PNG if unsupported.');
    btnWebp.on('click', function () {
      snapshotWebP(document.querySelector('canvas.p5Canvas') || document.querySelector('canvas'), 0.90);
    });
    /* ── Vector + plain-text export (v0.1.6, SOTA feature 2) ─────────
       The grid IS typeset characters — export it in its native forms:
       SVG (infinite-resolution vector for print/posters/plotters) and
       plain text.  Every selection mode: the hook reads the GlyphFrame IR
       the drawers fill (ITER-073); null only before a frame is painted. */
    function xmlEsc(ch) {
      if (ch === '&') return '&amp;';
      if (ch === '<') return '&lt;';
      if (ch === '>') return '&gt;';
      return ch;
    }
    function _rgbToShortHex(s) {
      if (!s) return '#000';
      if (s[0] === '#') {
        if (s.length === 7 && s[1] === s[2] && s[3] === s[4] && s[5] === s[6]) {
          return '#' + s[1] + s[3] + s[5];
        }
        return s;
      }
      var m = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
      if (!m) return s;
      var h = function (v) { return (+v < 16 ? '0' : '') + (+v).toString(16); };
      var r = h(m[1]), g = h(m[2]), b = h(m[3]);
      if (r[0] === r[1] && g[0] === g[1] && b[0] === b[1]) return '#' + r[0] + g[0] + b[0];
      return '#' + r + g + b;
    }
    function buildSvg(snap) {
      var fs = Math.max(snap.cellH, snap.cellW * 0.9).toFixed(2);
      var byRow = [];
      for (var i = 0; i < snap.cells.length; i++) {
        var cell = snap.cells[i];
        var arr = byRow[cell.row];
        if (!arr) { arr = []; byRow[cell.row] = arr; }
        arr.push(cell);
      }
      /* Build compact CSS class palette for (fill, opacity) pairs (80-91% smaller SVG). */
      var styleMap = Object.create(null);
      var styleDefs = [];
      function classFor(fillStr, op) {
        var hex = _rgbToShortHex(fillStr);
        /* 20 visually indistinguishable opacity steps (5% increments) let adjacent
           same-shade glyphs merge into compact <tspan> runs (~75-85% smaller SVG). */
        var oq = (op == null || op >= 0.975) ? '' : String(Math.round(op * 20) / 20);
        var key = hex + '|' + oq;
        var cls = styleMap[key];
        if (!cls) {
          cls = 'c' + styleDefs.length;
          styleMap[key] = cls;
          styleDefs.push('.' + cls + '{fill:' + hex + (oq ? ';fill-opacity:' + oq : '') + '}');
        }
        return cls;
      }
      var bodyParts = [];
      for (var r = 0; r < byRow.length; r++) {
        var rowCells = byRow[r];
        if (!rowCells || !rowCells.length) continue;
        rowCells.sort(function (a, b) { return a.col - b.col; });
        var y = ((r + 0.5) * snap.cellH + snap.cellH * 0.35).toFixed(1);
        /* Group contiguous cells that share exact class into single <tspan> runs
           when col increments by 1, preserving exact cell-center x on gaps. */
        var rowOut = '<text y="' + y + '">';
        var k = 0;
        while (k < rowCells.length) {
          var start = rowCells[k];
          var cls = classFor(start.f, start.o);
          var x0 = ((start.col + 0.5) * snap.cellW).toFixed(1);
          var run = xmlEsc(start.c);
          var prevCol = start.col;
          k++;
          while (k < rowCells.length) {
            var nxt = rowCells[k];
            if (nxt.col !== prevCol + 1) break;
            if (classFor(nxt.f, nxt.o) !== cls) break;
            run += xmlEsc(nxt.c);
            prevCol = nxt.col;
            k++;
          }
          if (run.length === 1 || run === '&amp;' || run === '&lt;' || run === '&gt;') {
            rowOut += '<tspan x="' + x0 + '" class="' + cls + '">' + run + '</tspan>';
          } else {
            /* Exact cell-grid placement for multi-char run via textLength on monospace advance */
            var len = (prevCol - start.col + 1) * snap.cellW;
            var xMid = ((start.col + (prevCol - start.col + 1) * 0.5) * snap.cellW).toFixed(1);
            rowOut += '<tspan x="' + xMid + '" textLength="' + len.toFixed(1) + '" class="' + cls + '">' + run + '</tspan>';
          }
        }
        rowOut += '</text>';
        bodyParts.push(rowOut);
      }
      var bgHex = _rgbToShortHex(snap.bg);
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + snap.w + ' ' + snap.h + '">' +
        '<style>g{font-family:' + snap.fontFamily + ',Menlo,monospace;font-size:' + fs + 'px;text-anchor:middle}' +
        styleDefs.join('') + '</style>' +
        '<rect width="100%" height="100%" fill="' + bgHex + '"/>' +
        '<g>' + bodyParts.join('') + '</g></svg>';
    }
    function buildTxt(snap) {
      var grid = [];
      for (var r = 0; r < snap.rows; r++) grid.push(new Array(snap.cols).fill(' '));
      for (var i = 0; i < snap.cells.length; i++) {
        var cell = snap.cells[i];
        grid[cell.row][cell.col] = cell.c;
      }
      var lines = [];
      for (var r2 = 0; r2 < snap.rows; r2++) {
        lines.push(grid[r2].join('').replace(/\s+$/, ''));
      }
      return lines.join('\n') + '\n';
    }
    function exportGridAs(kind) {
      var snap = opts.testHook && opts.testHook.captureGridSnapshot
        ? opts.testHook.captureGridSnapshot() : null;
      if (!snap) {
        exportFeedback('Vector/text export needs a loaded image and a rendered frame.', true);
        return;
      }
      var name = 'glyph-grid_' + snap.palette + '_' + snap.cols + 'x' + snap.rows;
      var payloadBytes, mime;
      if (kind === 'svgz') {
        var svgBytes = new TextEncoder().encode(buildSvg(snap));
        payloadBytes = (window.fflate && typeof window.fflate.gzipSync === 'function')
          ? window.fflate.gzipSync(svgBytes, { level: 9 }) : svgBytes;
        mime = 'image/svg+xml';
      } else {
        var body = kind === 'svg' ? buildSvg(snap) : buildTxt(snap);
        payloadBytes = new TextEncoder().encode(body);
        mime = kind === 'svg' ? 'image/svg+xml' : 'text/plain';
      }
      if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
        var b64 = bytesToBase64(payloadBytes);
        window.__TAURI__.core.invoke('save_blob', {
          bytesB64: b64, suggestedName: name + '.' + kind, extension: kind,
        }).then(function (path) {
          if (path) exportFeedback('Saved ' + kind.toUpperCase() + ' → ' + path);
        }).catch(function (e) {
          /* ITER-078: a cancelled dialog still settles through
             exportFeedback so the status-bar hold is released (as GIF). */
          if (String(e) === 'cancelled') exportFeedback('');
          else exportFeedback(kind.toUpperCase() + ' export failed: ' + e, true);
        });
      } else {
        saveBlobBrowser(new Blob([payloadBytes], { type: mime }), name + '.' + kind);
      }
    }
    var btnSvg = fExp.addButton({ title: 'Export SVG (vector)' });
    tip(btnSvg, 'Infinite-resolution vector export — every glyph is real text. Perfect for print, posters, laser engraving. Works in every selection mode.');
    btnSvg.on('click', function () { exportGridAs('svg'); });
    var btnSvgz = fExp.addButton({ title: 'Export SVGZ (compressed)' });
    tip(btnSvgz, 'Gzip-compressed SVG vector (~98% smaller than raw SVG). Opens in browsers, Inkscape, and Illustrator.');
    btnSvgz.on('click', function () { exportGridAs('svgz'); });
    var btnTxt = fExp.addButton({ title: 'Export TXT (plain text)' });
    tip(btnTxt, 'The grid as actual text — paste into a terminal, README, or anywhere monospace lives. Works in every selection mode.');
    btnTxt.on('click', function () { exportGridAs('txt'); });
    /* ── Terminal-native export (ITER-074, research R2) ──────────────
       ANSI = the live frame as 24-bit colour escapes (`cat` it).  .cast and
       HTML record the export plan's frames (Animation › duration x fps) as
       GlyphFrame IR copies — no pixels — and build an asciinema v2 file or a
       single-file HTML player (bundled font inlined, reduced-motion aware).
       Same writers as the CLI `--format ansi|cast|html`. */
    function saveTextExport(kind, body, base) {
      var ext = kind === 'ansi' ? 'ans' : kind;
      var name = base + '.' + ext;
      if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
        var b64 = bytesToBase64(new TextEncoder().encode(body));
        return window.__TAURI__.core.invoke('save_blob', {
          bytesB64: b64, suggestedName: name, extension: ext,
        }).then(function (path) {
          if (path) exportFeedback('Saved ' + kind.toUpperCase() + ' → ' + path);
        }).catch(function (e) {
          /* ITER-078: a cancelled dialog still settles through
             exportFeedback so the status-bar hold is released (as GIF). */
          if (String(e) === 'cancelled') exportFeedback('');
          else exportFeedback(kind.toUpperCase() + ' export failed: ' + e, true);
        });
      }
      saveBlobBrowser(new Blob([body], { type: kind === 'html' ? 'text/html' : 'text/plain' }), name);
      return Promise.resolve();
    }
    function textCompatNote(kind) {
      var issues = (window.GlyphGrid && GlyphGrid.compat)
        ? GlyphGrid.compat.validate(config, { format: kind }) : [];
      for (var i = 0; i < issues.length; i++) {
        if (issues[i].code === 'CR-8') return ' — ' + issues[i].message;
      }
      return '';
    }
    function exportTextFormat(kind) {
      var hook = opts.testHook;
      var TEXT = window.GlyphGrid && GlyphGrid.textExport;
      if (!hook || !TEXT || !hook.captureTextSnapshot) {
        exportFeedback('Text export is unavailable; reload the application and try again.', true);
        return;
      }
      if (!hasSource()) { exportFeedback('Load an image before exporting.', true); return; }
      var base = 'glyph-grid_' + config.palette + '_' + config.grid.cols + 'x' + config.grid.rows;
      var note = textCompatNote(kind);
      if (kind === 'ansi') {
        var snap = hook.captureTextSnapshot();
        if (!snap) { exportFeedback('ANSI export needs a rendered frame.', true); return; }
        saveTextExport(kind, TEXT.build('ansi', [snap]), base).then(function () {
          if (note) exportFeedback('Saved ANSI' + note, true);
        });
        return;
      }
      if (hook.getRecState && hook.getRecState()) {
        exportFeedback('Another export is running. Cancel it before starting a new one.', true);
        return;
      }
      var p = exportPlan();
      if (p.frames > 600) {
        exportFeedback('Export plan is too large (' + p.frames + ' frames). Shorten the duration or lower FPS.', true);
        return;
      }
      var snaps = [];
      var savedFps = config.animation.fps;
      config.animation.fps = p.effFps;    // same clean-loop rule as GIF export
      function restore() { config.animation.fps = savedFps; try { pane.refresh(); } catch (e) {} }
      try {
        hook.beginRecord({
          total: p.frames,
          collectFrames: false, collectZip: false,
          rawFrames: true, captureIr: true, irOnly: true,
          onFrame: function (frame) { snaps[frame.index] = frame.ir; },
          onError: function (error) { restore(); exportFeedback(kind.toUpperCase() + ' capture failed: ' + error, true); },
          onFinish: function () {
            restore();
            (kind === 'html' && hook.getInlineFontBase64 ? hook.getInlineFontBase64() : Promise.resolve(null))
              .then(function (fontBase64) {
                var body = TEXT.build(kind, snaps, { fps: p.effFps, fontBase64: fontBase64, title: base });
                return saveTextExport(kind, body, base);
              }).then(function () {
                if (note) exportFeedback('Saved ' + kind.toUpperCase() + note, true);
              }).catch(function (e) { exportFeedback(kind.toUpperCase() + ' export failed: ' + e, true); });
          },
        });
      } catch (e) {
        restore();
        exportFeedback('Could not start ' + kind.toUpperCase() + ' export: ' + e, true);
      }
    }
    var btnAnsi = fExp.addButton({ title: 'Export ANSI (terminal)' });
    tip(btnAnsi, 'The current frame as 24-bit colour terminal text — `cat` it in any truecolor terminal. Octant/sextant sets need a terminal font that has them.');
    btnAnsi.on('click', function () { exportTextFormat('ansi'); });
    var btnCast = fExp.addButton({ title: 'Export .cast (asciinema)' });
    tip(btnCast, 'The animation as an asciinema v2 recording — plays in any terminal (`asciinema play`) or on asciinema.org. Uses the export duration and fps.');
    btnCast.on('click', function () { exportTextFormat('cast'); });
    var btnHtml = fExp.addButton({ title: 'Export HTML (single file)' });
    tip(btnHtml, 'A self-contained web page: every cell is a real character, the font is inlined, Play/Step controls; no autoplay under reduced motion.');
    btnHtml.on('click', function () { exportTextFormat('html'); });
    /* Compute the frame count + per-frame delay we'll actually pass to
       the GIF encoder.  The GIF format stores delays in centiseconds
       (10 ms units), so e.g. 30 fps wants 33.33 ms but the encoder
       rounds to 30 ms.  Effective fps = 1000 / delayMs, NOT nominal
       fps — for total output duration to match the user's chosen
       duration we must derive frame count from effective fps. */
    function exportPlan() {
      var fps = (config.animation && config.animation.fps) || 30;
      var dur = (config.animation && config.animation.duration) || 6;
      var delayMs = Math.max(20, Math.round(1000 / fps / 10) * 10);
      var effFps = 1000 / delayMs;
      var n = Math.max(2, Math.round(dur * effFps));
      return { frames: n, delayMs: delayMs, dur: n * delayMs / 1000, fps: fps, effFps: effFps };
    }

    /* Live readout: frames + EXACT output duration + estimated file size
       (GIF and MP4) before clicking Export.  Size estimate uses bytes-per-
       pixel heuristic seeded from kaneki measurements:
         GIF: 0.18 B/px (cream-paper monochrome) / 0.30 (multi-colour)
         MP4: 0.075 B/px (mono) / 0.10 (multi-colour)
       Heavy postproc (bloom + halation) adds ~30% entropy.
       Twitter limits: GIF 15 MB, MP4 ~512 MB.  The ✗ tag flags GIF > 15. */
    var expState = { frames: 0, length: '—', estGif: '—', estMp4: '—' };
    var expMons = [
      fExp.addMonitor(expState, 'frames', { label: 'frames', interval: 0 }),
      fExp.addMonitor(expState, 'length', { label: 'length', interval: 0 }),
      fExp.addMonitor(expState, 'estGif', { label: 'est. gif', interval: 0 }),
      fExp.addMonitor(expState, 'estMp4', { label: 'est. mp4', interval: 0 }),
    ];
    function _estimateBytes(p, capW, gif) {
      var canv = document.querySelector('canvas.p5Canvas') || document.querySelector('canvas');
      var srcW = (canv && canv.width)  || 1024;
      var srcH = (canv && canv.height) || 504;
      var w = (capW > 0 && capW < srcW) ? capW : srcW;
      var h = (capW > 0 && capW < srcW) ? Math.round(capW * srcH / srcW) : srcH;
      var px = p.frames * w * h;
      var isMono = (config.colorMode === 'monochrome');
      var pp = config.postprocess || {};
      var heavyPP = !!((pp.bloom && pp.bloom.enabled) || (pp.halation && pp.halation.enabled));
      var bpp = gif ? (isMono ? 0.14 : 0.24) : (isMono ? 0.045 : 0.065);
      if (heavyPP) bpp *= 1.3;
      return px * bpp;
    }
    function _formatMB(bytes) {
      var mb = bytes / 1024 / 1024;
      return (mb < 1) ? (Math.round(bytes / 1024) + ' KB') : (mb.toFixed(1) + ' MB');
    }
    function refreshExportEstimate() {
      var p = exportPlan();
      var capW = (sizeOpts && sizeOpts.capWidth) || 0;
      expState.frames = p.frames;
      expState.length = p.dur.toFixed(2) + 's (' + p.delayMs + 'ms/frame)';
      var gifB = _estimateBytes(p, capW, true);
      var mp4B = _estimateBytes(p, capW, false);
      expState.estGif = _formatMB(gifB) + (gifB > 15 * 1024 * 1024 ? ' ✗ Twitter' : '');
      expState.estMp4 = _formatMB(mp4B);
      for (var k = 0; k < expMons.length; k++) {
        if (expMons[k] && typeof expMons[k].refresh === 'function') expMons[k].refresh();
      }
    }
    /* Refresh estimates on config/size changes + fold-open, zero idle timer churn. */
    if (pane.on) pane.on('change', function () { if (!inPaneRefresh) refreshExportEstimate(); });
    if (fExp.on) fExp.on('fold', function (e) { if (e && e.expanded) refreshExportEstimate(); });
    setTimeout(refreshExportEstimate, 0);

    /* Output size dropdown — caps width before encoding for smaller files.
       Twitter's GIF post limit is 15 MB on web/iOS (5 MB on Android); a
       1024×683 glyph render of an animated source can exceed 30 MB at
       full size.  720 px wide ≈ 50% of the pixel count → ≈ 50% smaller
       file with no perceptible difference at typical Twitter mobile
       display widths.  480 px is for very long loops or smaller targets.
       0 = no cap (full quality, original render dimensions). */
    var sizeOpts = { capWidth: 0 };
    var sizeBind = fExp.addInput(sizeOpts, 'capWidth', {
      label: 'output size',
      options: { 'full (no cap)': 0, '720px (Twitter)': 720, '480px (small)': 480 },
    });
    nonRenderBindings.push(sizeBind);
    tip(sizeBind, 'Cap output width before encoding. Smaller = smaller file, no quality loss for mobile viewing.');
    /* ITER-070: MP4 rate control (ITER-050).  `upload` = ~5 Mbps bitrate
       target (a few MB per loop); `archive` = fixed QP, near-lossless,
       ~30-60 Mbps.  Same two values as the CLI --mp4-quality flag. */
    sizeOpts.mp4Quality = 'upload';
    var mp4qBind = fExp.addInput(sizeOpts, 'mp4Quality', {
      label: 'mp4 quality',
      options: { 'upload (small)': 'upload', 'archive (near-lossless)': 'archive' },
    });
    nonRenderBindings.push(mp4qBind);
    tip(mp4qBind, 'MP4 only. Upload keeps files small for social posts; archive keeps near-lossless detail at a much larger size.');

    /* Bordered export — palette-aware matte added to the encoded frame.
       Frames out at (w + 2*borderWidth) × (h + 2*borderWidth), rounded to
       even for yuv420p compatibility.  v0.1.1 ships `solid` only; deckle /
       passepartout / inner-line styles are queued for v0.1.2 (TODO.md). */
    var borderOpts = { enabled: false, width: 32, color: 'auto' };
    var fBorder = fExp.addFolder({ title: 'Border', expanded: false });
    tip(fBorder.addInput(borderOpts, 'enabled'),
        'Add a palette-aware matte band around the encoded frame (passepartout look).');
    tip(fBorder.addInput(borderOpts, 'width', { min: 0, max: 128, step: 4 }),
        'Border thickness in pixels. Same on all 4 sides. Rounded to even for video compatibility.');
    tip(fBorder.addInput(borderOpts, 'color', {
      options: { 'palette bg (auto)': 'auto', 'cream': '#E8DDC8', 'charcoal': '#0E0805', 'white': '#FFFFFF', 'black': '#000000' },
    }), 'Matte colour. `auto` picks the current palette\'s bg colour for a seamless print-on-paper feel.');

    var inTauri = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
    /* Export GIF — derives frame count from effective fps so the output
       duration matches the user's Animation › duration setting (within
       the GIF format's 10 ms quantization).  Encoder is gifski (shared
       palette across frames + error-diffusion dithering at quality 100,
       lossless for our limited-palette glyph art).  Optional cap-width
       resize is applied by gifski itself before quantisation.

       Loop-clean fix: override CONFIG.animation.fps to the effective
       fps (1000 / delayMs) for the duration of the recording.  Without
       this override, the studio's animation timeline advances at the
       slider fps (e.g. 30) but the output GIF plays at the cs-quantised
       rate (e.g. 33.33 if delay rounds to 30 ms).  The mismatch makes
       the last few captured frames overshoot the source loop, then the
       output GIF wraps and replays the same source frames it just
       showed — that's the stutter.  Forcing the studio to render at
       the same effective rate the GIF will play at means each captured
       frame represents exactly one delayMs of animation time, and the
       last captured frame lands precisely at duration - delayMs. */
    /* Resolve border colour: 'auto' uses the current palette bg.  Returns
       a fully-resolved BorderConfig or null when disabled. */
    function resolveBorder() {
      if (!borderOpts.enabled || !borderOpts.width) return null;
      var color = borderOpts.color;
      if (color === 'auto' && opts.palettes && config.palette) {
        var pal = opts.palettes[config.palette];
        if (pal && pal.bg) color = pal.bg;
      }
      if (!color || color === 'auto') color = '#E8DDC8';
      var ink = '#0E0805';
      if (opts.palettes && config.palette) {
        var p2 = opts.palettes[config.palette];
        if (p2 && p2.inks && p2.inks[0]) ink = p2.inks[0];
      }
      return {
        enabled: true,
        width: Math.round(borderOpts.width),
        style: 'solid',
        bgColor: color,
        inkColor: ink,
      };
    }

    /* Helper — encapsulates the fps-override + recordGIF / recordMP4 dance.
       Usage:
         exportRun('gif',  720, 15*1024*1024)  — Twitter-fit GIF (adaptive shrink)
         exportRun('gif',  null) — uses sizeOpts.capWidth (manual)
         exportRun('mp4',  720)  — mobile-fit MP4
       `capOverride === null` means "honour the panel dropdown".
       `capOverride > 0` means "force this exact capWidth, ignore dropdown".
       `targetMaxBytes` (ITER-026): when > 0, the Rust encoder retries at a
       width predicted from the first pass (plus at most one correction,
       floor 360 px; ITER-051) until output ≤ N. Used by the Twitter-fit
       button to target 15 MB; Rust returns an error when even the
       narrowest attempt cannot meet that target. */
    function exportRun(format, capOverride, targetMaxBytes) {
      /* BUG-010 (v0.1.8): block GIF/MP4 export before any image is loaded.
         draw() early-returns in the empty state, so the recorder would
         capture zero frames and never finish — the app appears frozen. */
      if (!hasSource()) { exportFeedback('Load an image before exporting.', true); return; }
      var p = exportPlan();
      if (!opts.testHook || typeof opts.testHook.beginRecord !== 'function') {
        exportFeedback('Recorder is unavailable; reload the application and try again.', true);
        return;
      }
      var budgetBorder = resolveBorder();
      if (p.frames > 600) {
        exportFeedback('Export plan is too large (' + p.frames + ' frames; limit 600). Shorten the duration or lower FPS.', true);
        return;
      }
      var job = newExportJob(format, updateExportJobUi);
      if (!job) {
        exportFeedback('Another export is running. Cancel it before starting a new one.', true);
        return;
      }
      var capW = (capOverride !== null && capOverride !== undefined)
        ? capOverride
        : (sizeOpts.capWidth || 0);
      var border = budgetBorder;
      function startCapture(destinationPath, staged) {
        if (!isActiveExportJob(job)) return;
        var savedFps = config.animation.fps;
        config.animation.fps = p.effFps;
        var restored = false;
        function restoreFps() {
          if (restored) return;
          restored = true;
          config.animation.fps = savedFps;
          try { pane.refresh(); } catch (e) {}
        }
        job.restore = restoreFps;
        var onProgress = function () {};
        var onDone = function () {
          restoreFps();
          job.restore = null;
          console.log('glyph-studio: recording finished, fps restored to ' + savedFps);
        };
        try {
          if (format === 'mp4') {
            var encFps = Math.round(p.effFps);
            console.log('glyph-studio: recording MP4', p.frames, 'frames @', encFps, 'fps =', p.dur.toFixed(2), 's' + (capW > 0 ? ' (capped at ' + capW + 'px wide)' : '') + '; studio fps ' + savedFps + ' → ' + p.effFps.toFixed(2));
            recordMP4(opts.testHook, p.frames, onProgress, onDone, encFps,
              capW > 0 ? capW : null, border, job, destinationPath, staged, sizeOpts.mp4Quality);
          } else {
            var fitNote = (targetMaxBytes > 0)
              ? ' (twitter-fit ' + (targetMaxBytes / 1024 / 1024).toFixed(0) + ' MB target; auto-shrinks if needed)'
              : '';
            console.log('glyph-studio: recording', p.frames, 'frames at', p.delayMs, 'ms/frame =', p.dur.toFixed(2), 's' + (capW > 0 ? ' (capped at ' + capW + 'px wide)' : '') + fitNote + '; studio fps ' + savedFps + ' → ' + p.effFps.toFixed(2) + ' for clean loop');
            recordGIF(opts.testHook, p.frames, onProgress, onDone, p.delayMs,
              capW > 0 ? capW : null, border, targetMaxBytes, job, destinationPath, staged);
          }
        } catch (e) {
          if (staged) cancelNativeJob(job);
          setExportPhase(job, 'failed', 0, p.frames);
          exportFeedback('Could not start export: ' + e, true);
          cleanupExportJob(job);
        }
      }

      function prepareCapture(destinationPath) {
        if (!inTauri || !destinationPath) { startCapture(destinationPath, false); return; }
        setExportPhase(job, 'initializing export', 0, p.frames);
        var gifStream = format === 'gif' ? {
          path: destinationPath,
          delayMs: p.delayMs,
          capWidth: capW > 0 ? capW : null,
          border: (border && border.enabled) ? border : null,
          targetMaxBytes: (typeof targetMaxBytes === 'number' && targetMaxBytes > 0) ? targetMaxBytes : null,
        } : null;
        _tauriInvoke('begin_export_capture', {
          jobId: job.id,
          total: p.frames,
          gifStream: gifStream,
        }).then(function () {
          if (isActiveExportJob(job)) {
            startCapture(destinationPath, true);
            return;
          }
          /* Cancellation can race a native initialization that was already
             dispatched. Ensure the just-created staged capture is removed
             instead of silently leaking it in Rust's job map. */
          _tauriInvoke('cancel_export', { jobId: job.id }).then(function (nativeCancelled) {
            if (!job.settled) {
              job.phase = nativeCancelled ? 'cancelled' : 'finishing current write';
              exportFeedback(nativeCancelled
                ? 'Export cancelled.'
                : 'Cancellation cleanup could not be confirmed — finishing current write.');
              cleanupExportJob(job);
            }
          }).catch(function () {
            if (!job.settled) {
              job.phase = 'finishing current write';
              exportFeedback('Cancellation cleanup could not be confirmed.');
              cleanupExportJob(job);
            }
          });
        }).catch(function (e) {
          if (!isActiveExportJob(job)) {
            if (!job.settled) {
              job.phase = 'cancelled';
              cleanupExportJob(job);
            }
            return;
          }
          if (nativeCommandUnavailable(e)) {
            console.warn('staged export unavailable; using bounded legacy IPC:', e);
            startCapture(destinationPath, false);
            return;
          }
          setExportPhase(job, 'failed', 0, p.frames);
          exportFeedback('Could not initialize export: ' + e, true);
          cleanupExportJob(job);
        });
      }

      if (inTauri) {
        /* Choose the destination before capture so cancelling the dialog costs
           no frame rendering or encoder work. Older native builds do not have
           this command; in that case save_*_real remains the compatibility
           path and opens its dialog after capture. */
        setExportPhase(job, 'choose destination', 0, 0);
        _tauriInvoke('choose_export_path', {
          format: format,
          suggestedName: 'glyph-loop.' + format,
        }).then(function (path) {
          if (!isActiveExportJob(job)) return;
          if (!path) {
            setExportPhase(job, 'cancelled', 0, 0);
            job.cancelled = true;
            cleanupExportJob(job);
            exportFeedback('');
            return;
          }
          prepareCapture(path);
        }).catch(function (e) {
          if (!isActiveExportJob(job)) return;
          if (String(e) === 'cancelled') {
            setExportPhase(job, 'cancelled', 0, 0);
            job.cancelled = true;
            cleanupExportJob(job);
            exportFeedback('');
            return;
          }
          if (nativeCommandUnavailable(e)) {
            console.warn('choose_export_path unavailable; using legacy save flow:', e);
            startCapture(null, false);
            return;
          }
          setExportPhase(job, 'failed', 0, p.frames);
          exportFeedback('Could not choose export destination: ' + e, true);
          cleanupExportJob(job);
        });
      } else {
        startCapture(null, false);
      }
    }

    fExp.addButton({ title: inTauri ? 'Export GIF' : 'Export GIF (ZIP fallback)' }).on('click', function () {
      exportRun('gif', null);
    });
    /* Export GIF (Twitter-fit) — starts at 720px regardless of dropdown.
       Solves the recurring "my GIF is over 15 MB" pain (default density +
       90+ frames at full canvas reliably blows past Twitter's GIF ceiling).
       At 720 wide the kaneki/toji-class loops land 8–13 MB.  See
       BUGS_AND_ITERATIONS.md ITER-017 for context. */
    var btnGifTw = fExp.addButton({ title: 'Export GIF (Twitter-fit)' });
    tip(btnGifTw, 'Targets 15 MB. Starts at 720 px and auto-shrinks (600 → 540 → 480 → 420 → 360). If even the smallest result remains over target, export fails and prompts you to shorten the loop or choose smaller settings. ITER-026.');
    btnGifTw.on('click', function () { exportRun('gif', 720, 15 * 1024 * 1024); });

    /* Export MP4 — for Instagram (Reels / Stories / feed posts strip
       uploaded GIFs).  Same fps-override discipline as Export GIF for
       a clean loop wrap.  Uses effFps as the encoded fps so the studio
       frame timing matches the MP4's playback timestamps exactly. */
    fExp.addButton({ title: inTauri ? 'Export MP4' : 'Export MP4 (ZIP fallback)' }).on('click', function () {
      exportRun('mp4', null);
    });
    /* Export MP4 (mobile-fit) — caps to 720px.  IG / Twitter mobile
       playback width is 360–440 px so 720 is more than enough; smaller
       file uploads faster, identical viewer experience. */
    var btnMp4Mob = fExp.addButton({ title: 'Export MP4 (mobile-fit)' });
    tip(btnMp4Mob, 'Auto-caps to 720px wide. Optimal for Instagram / Twitter mobile playback — smaller file, faster upload, no visible quality loss at typical phone viewing widths.');
    btnMp4Mob.on('click', function () { exportRun('mp4', 720); });

    var urlPre = presetFromURL();
    if (urlPre) { applyPreset(config, urlPre); pane.refresh(); }

    return pane;
  }

  /* ----------------------------------------------------------------
   * 6.  Public init
   * ---------------------------------------------------------------- */
  function init(opts) {
    if (!opts || !opts.config) return null;
    if (!opts.config.studio || !opts.config.studio.enabled) return null;
    var apiOut = { pane: null, refresh: function () {} };
    ensureTweakpane(function (Pane) {
      var pane = buildPane(Pane, opts);
      apiOut.pane = pane;
      apiOut.refresh = function () { pane.refresh(); };
      /* When a new image lands (drag-drop OR pick-image button OR Tauri
         file-drop), the imageRef.set callback in index.html may auto-tune
         CONFIG.animation.duration to match an animated GIF's loop length.
         Tweakpane v3 does NOT auto-refresh displayed values when bound
         object properties mutate externally — pane.refresh() is required.
         Pass a refresh callback to setupImageDrop and the Pick-image
         button so the slider catches up after every image swap. */
      var refreshOnSwap = function () { try { pane.refresh(); } catch (e) {} };
      if (opts.imageRef) {
        setupImageDrop(opts.imageRef, opts.sceneCacheKeys, refreshOnSwap, opts.config);
      }
      /* Expose to buildPane's pick-image handler via opts so the synchronous
         path (Pick image button) refreshes too. */
      opts.__refreshPane = refreshOnSwap;
    });
    return apiOut;
  }

  window.GlyphStudio = Object.freeze({
    init: init,
    snapshotConfig: snapshotConfig,
    applyPreset: applyPreset,
    deepMerge: deepMerge,
    stripRuntimeOnly: stripRuntimeOnly,
    presetSchemaId: PRESET_SCHEMA_ID,
    presetSchemaVersion: PRESET_SCHEMA_VERSION,
    listPresets: listPresets,
    savePreset: savePreset,
    loadPreset: loadPreset,
    exportJSON: exportJSON,
    importJSON: importJSON,
    shareURL: shareURL,
    presetFromURL: presetFromURL,
    snapshotPNG: snapshotPNG,
    snapshotWebP: snapshotWebP,
    recordGIF: recordGIF,
  });
})();
