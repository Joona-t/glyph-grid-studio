'use strict';

const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

function loadStudio(invokeImpl) {
  let zipConstructs = 0;
  const clicked = [];
  const buttons = new Map();
  const monitors = new Map();
  const inputs = new Map();
  function element(tag) {
    return {
      tagName: tag,
      style: {},
      parentNode: { removeChild() {} },
      setAttribute() {},
      appendChild() {},
      remove() {},
      click() { clicked.push(this.download || tag); },
    };
  }
  const storage = new Map();
  const window = {
    __TAURI__: {
      core: { invoke: invokeImpl },
    },
    JSZip: function JSZip() {
      zipConstructs++;
      this.file = function () {};
      this.generateAsync = function () { return Promise.resolve({ zip: true }); };
    },
    addEventListener() {},
  };
  function Binding(key) {
    this.key = key;
    this.handlers = {};
    this.element = element('binding');
    this.disabled = false;
  }
  Binding.prototype.on = function (name, fn) { this.handlers[name] = fn; return this; };
  Binding.prototype.dispose = function () {};
  Binding.prototype.fire = function (name, value) {
    if (this.handlers[name]) this.handlers[name]({ value, target: this });
  };
  function Folder() { this.children = []; this.handlers = {}; }
  Folder.prototype.addFolder = function () { const child = new Folder(); this.children.push(child); return child; };
  Folder.prototype.addInput = function (_obj, key) { const api = new Binding(key); this.children.push(api); inputs.set(key, _obj); return api; };
  Folder.prototype.addMonitor = function (_obj, key) {
    const api = new Binding(key);
    this.children.push(api);
    monitors.set(key, _obj);
    return api;
  };
  Folder.prototype.addButton = function (options) {
    const api = new Binding(options.title);
    this.children.push(api);
    buttons.set(options.title, api);
    return api;
  };
  Folder.prototype.on = function (name, fn) { this.handlers[name] = fn; return this; };
  function Pane() { Folder.call(this); }
  Pane.prototype = Object.create(Folder.prototype);
  Pane.prototype.constructor = Pane;
  Pane.prototype.refresh = function () {};
  window.Tweakpane = { Pane };
  function testTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    if (ms > 250 && timer.unref) timer.unref();
    return timer;
  }
  function testInterval(fn, ms) {
    const timer = setInterval(fn, ms);
    if (timer.unref) timer.unref();
    return timer;
  }
  const context = {
    window,
    document: {
      head: { appendChild() {} },
      body: { appendChild() {} },
      createElement: element,
      getElementById() { return null; },
      querySelector(selector) { return selector === 'canvas' ? { width: 10, height: 10 } : null; },
    },
    localStorage: {
      get length() { return storage.size; },
      key(index) { return Array.from(storage.keys())[index] || null; },
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
    },
    URL: {
      createObjectURL() { return 'blob:test'; },
      revokeObjectURL() {},
    },
    Blob,
    btoa,
    Promise,
    Date,
    JSON,
    Math,
    console,
    setTimeout: testTimeout,
    clearTimeout,
    setInterval: testInterval,
    clearInterval,
    requestAnimationFrame(fn) { fn(); },
    navigator: {},
    location: { origin: 'https://example.test', pathname: '/', search: '' },
  };
  window.URL = context.URL;
  window.document = context.document;
  vm.runInNewContext(
    fs.readFileSync(require.resolve('../src/lib/glyph-studio.js'), 'utf8'),
    context,
    { filename: 'glyph-studio.js' },
  );
  return {
    studio: window.GlyphStudio,
    clicked,
    buttons,
    monitors,
    inputs,
    window,
    zipConstructs: () => zipConstructs,
  };
}

function recorder(frames, helpers) {
  let options;
  return {
    hook: {
      beginRecord(value) {
        options = value;
        value.onFinish(null, helpers || { getFrames: () => frames });
      },
      getRecState() { return null; },
      getConfig() { return { animation: { fps: 24 } }; },
    },
    options: () => options,
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function nativeSuccessSkipsZip() {
  const calls = [];
  const env = loadStudio((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'save_gif_real') return Promise.resolve('/tmp/out.gif');
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let fallbackCalls = 0;
  const rec = recorder(['aaa', 'bbb'], {
    getFrames: () => ['aaa', 'bbb'],
    getFallbackZip() { fallbackCalls++; return Promise.resolve({ zip: true }); },
  });

  env.studio.recordGIF(rec.hook, 2, null, null, 40, null, null, null);
  await settle();

  assert.strictEqual(rec.options().collectFrames, true);
  assert.strictEqual(rec.options().collectZip, false);
  assert.strictEqual(fallbackCalls, 0, 'fallback ZIP must stay lazy on native success');
  assert.strictEqual(env.zipConstructs(), 0, 'JSZip must not be instantiated on native success');
  const save = calls.find((call) => call.cmd === 'save_gif_real');
  assert(save, 'native GIF encoder should be invoked');
  assert.deepStrictEqual(Array.from(save.args.frames, (frame) => frame.b64), ['aaa', 'bbb']);
}

async function nativeFailureBuildsFallbackOnce() {
  const env = loadStudio((cmd) => {
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'save_gif_real') return Promise.reject('encoder unavailable');
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let fallbackCalls = 0;
  const rec = recorder(['aaa'], {
    getFrames: () => ['aaa'],
    getFallbackZip() { fallbackCalls++; return Promise.resolve({ zip: true }); },
  });

  env.studio.recordGIF(rec.hook, 1, null, null, 40, null, null, null);
  await settle();

  assert.strictEqual(fallbackCalls, 1, 'native failure should build exactly one fallback ZIP');
  assert.strictEqual(env.clicked.length, 1, 'fallback ZIP should be downloaded');
}

async function stagedUiFlowStreamsWithoutRetainingFrames() {
  const calls = [];
  const env = loadStudio((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'choose_export_path') return Promise.resolve('/tmp/staged.gif');
    if (cmd === 'begin_export_capture') return Promise.resolve();
    if (cmd === 'push_export_frame') return Promise.resolve();
    if (cmd === 'finish_gif_export') return Promise.resolve('/tmp/staged.gif');
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let recState = null;
  let beginOptions = null;
  const hook = {
    beginRecord(options) {
      beginOptions = options;
      recState = { frameIdx: 0, done: false };
      Promise.resolve().then(async () => {
        for (let index = 0; index < 2; index++) {
          await options.onFrame({ jobId: options.jobId, index, b64: 'frame-' + index, total: 2 });
          recState.frameIdx++;
          if (options.onProgress) options.onProgress(recState.frameIdx, 2, options.jobId);
        }
        recState.done = true;
        options.onFinish(null, { getFrames: () => [] });
        recState = null;
      });
    },
    cancelRecord() { recState = null; return true; },
    getRecState() { return recState; },
    getConfig() { return { animation: { fps: 25 } }; },
  };
  env.window.__glyphGridTest = hook;
  env.studio.init({
    config: {
      studio: { enabled: true },
      animation: { fps: 25, duration: 0.08, loop: true },
      grid: { cols: 80, rows: 40 },
      font: { family: 'monospace', size: 8 },
      ramp: 'gradient',
      brightnessGamma: 1,
      samplingStrategy: 'average',
      colorMode: 'monochrome',
      palette: 'cream-paper',
      selectionMode: 'brightness',
      glyphSet: null,
    },
    testHook: hook,
  });
  const exportButton = env.buttons.get('Export GIF');
  assert(exportButton, 'Export GIF button should exist in native UI');
  exportButton.fire('click');
  await settle();
  await settle();

  assert.strictEqual(beginOptions.collectFrames, false);
  assert.strictEqual(beginOptions.collectZip, false);
  assert.strictEqual(typeof beginOptions.onFrame, 'function');
  assert.strictEqual(calls.filter((call) => call.cmd === 'push_export_frame').length, 2);
  assert(calls.some((call) => call.cmd === 'finish_gif_export'));
  assert(!calls.some((call) => call.cmd === 'save_gif_to_path'));
  assert.strictEqual(env.zipConstructs(), 0);
}

async function cancelButtonStopsCorrelatedCaptureAndNativeJob() {
  const calls = [];
  const env = loadStudio((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'choose_export_path') return Promise.resolve('/tmp/cancel.gif');
    if (cmd === 'begin_export_capture') return Promise.resolve();
    if (cmd === 'cancel_export') return Promise.resolve(true);
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let beginOptions;
  let cancelledJob;
  const hook = {
    beginRecord(options) { beginOptions = options; },
    cancelRecord(jobId) { cancelledJob = jobId; return true; },
    getRecState() { return beginOptions ? { frameIdx: 0, done: false } : null; },
    getConfig() { return { animation: { fps: 25 } }; },
  };
  env.window.__glyphGridTest = hook;
  env.studio.init({
    config: {
      studio: { enabled: true }, animation: { fps: 25, duration: 0.08, loop: true },
      grid: { cols: 80, rows: 40 }, font: { family: 'monospace', size: 8 },
      ramp: 'gradient', brightnessGamma: 1, samplingStrategy: 'average',
      colorMode: 'monochrome', palette: 'cream-paper', selectionMode: 'brightness', glyphSet: null,
    },
    testHook: hook,
  });
  env.buttons.get('Export GIF').fire('click');
  await settle();
  assert(beginOptions, 'capture should start after destination and native staging succeed');
  env.buttons.get('Cancel export').fire('click');
  await settle();

  assert.strictEqual(cancelledJob, beginOptions.jobId);
  const nativeCancel = calls.find((call) => call.cmd === 'cancel_export');
  assert(nativeCancel, 'Cancel export should signal the native job');
  assert.strictEqual(nativeCancel.args.jobId, beginOptions.jobId);
}

async function cancelBeforeBeginCleansLateNativeCapture() {
  const calls = [];
  let resolveBegin;
  const beginPending = new Promise((resolve) => { resolveBegin = resolve; });
  let cancelCount = 0;
  const env = loadStudio((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'choose_export_path') return Promise.resolve('/tmp/race.gif');
    if (cmd === 'begin_export_capture') return beginPending;
    if (cmd === 'cancel_export') return Promise.resolve(++cancelCount > 1);
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let beganRecording = false;
  const hook = {
    beginRecord() { beganRecording = true; },
    cancelRecord() { return false; },
    getRecState() { return null; },
    getConfig() { return { animation: { fps: 25 } }; },
  };
  env.window.__glyphGridTest = hook;
  env.studio.init({
    config: {
      studio: { enabled: true }, animation: { fps: 25, duration: 0.08, loop: true },
      grid: { cols: 80, rows: 40 }, font: { family: 'monospace', size: 8 },
      ramp: 'gradient', brightnessGamma: 1, samplingStrategy: 'average',
      colorMode: 'monochrome', palette: 'cream-paper', selectionMode: 'brightness', glyphSet: null,
    },
    testHook: hook,
  });
  env.buttons.get('Export GIF').fire('click');
  await settle();
  assert(calls.some((call) => call.cmd === 'begin_export_capture'));
  env.buttons.get('Cancel export').fire('click');
  await settle();
  assert.strictEqual(cancelCount, 1, 'first cancel may race before native staging exists');
  resolveBegin();
  await settle();
  await settle();

  assert.strictEqual(cancelCount, 2, 'late begin completion must trigger immediate cleanup cancel');
  assert.strictEqual(beganRecording, false, 'cancelled initialization must never start frame capture');
}

async function cancelledSaveDialogSettlesVisiblePhase() {
  for (const cancelMode of ['empty', 'rejected']) {
    const env = loadStudio((cmd) => {
      if (cmd === 'kv_load_all') return Promise.resolve('{}');
      if (cmd === 'choose_export_path') {
        return cancelMode === 'empty' ? Promise.resolve(null) : Promise.reject('cancelled');
      }
      return Promise.reject(new Error('unexpected command ' + cmd));
    });
    const hook = {
      beginRecord() { throw new Error('capture must not start after save-dialog cancellation'); },
      getRecState() { return null; },
      getConfig() { return { animation: { fps: 25 } }; },
    };
    env.window.__glyphGridTest = hook;
    env.studio.init({
      config: {
        studio: { enabled: true }, animation: { fps: 25, duration: 0.08, loop: true },
        grid: { cols: 80, rows: 40 }, font: { family: 'monospace', size: 8 },
        ramp: 'gradient', brightnessGamma: 1, samplingStrategy: 'average',
        colorMode: 'monochrome', palette: 'cream-paper', selectionMode: 'brightness', glyphSet: null,
      },
      testHook: hook,
    });
    env.buttons.get('Export GIF').fire('click');
    await settle();
    assert.strictEqual(env.monitors.get('phase').phase, 'cancelled',
      'save-dialog cancellation must not leave the export monitor at choose destination');
    assert.strictEqual(env.buttons.get('Cancel export').disabled, true);
  }
}

async function stagedFramesPushRawBytesWithBase64Fallback(rawAvailable) {
  const calls = [];
  const payloads = [Buffer.from('png-frame-0'), Buffer.from('png-frame-1')];
  const env = loadStudio((cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'choose_export_path') return Promise.resolve('/tmp/raw.mp4');
    if (cmd === 'begin_export_capture') return Promise.resolve();
    if (cmd === 'push_export_frame_raw') {
      return rawAvailable ? Promise.resolve() : Promise.reject('Command push_export_frame_raw not found');
    }
    if (cmd === 'push_export_frame') return Promise.resolve();
    if (cmd === 'finish_mp4_export' || cmd === 'finish_gif_export') return Promise.resolve('/tmp/raw.out');
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let recState = null;
  const hook = {
    beginRecord(options) {
      recState = { frameIdx: 0, done: false };
      Promise.resolve().then(async () => {
        for (let index = 0; index < 2; index++) {
          await options.onFrame({ jobId: options.jobId, index, blob: new Blob([payloads[index]]), b64: null, total: 2 });
          recState.frameIdx++;
        }
        recState.done = true;
        options.onFinish(null, { getFrames: () => [] });
        recState = null;
      });
    },
    cancelRecord() { recState = null; return true; },
    getRecState() { return recState; },
    getConfig() { return { animation: { fps: 25 } }; },
  };
  env.window.__glyphGridTest = hook;
  env.studio.init({
    config: {
      studio: { enabled: true },
      animation: { fps: 25, duration: 0.08, loop: true },
      grid: { cols: 80, rows: 40 },
      font: { family: 'monospace', size: 8 },
      ramp: 'gradient',
      brightnessGamma: 1,
      samplingStrategy: 'average',
      colorMode: 'monochrome',
      palette: 'cream-paper',
      selectionMode: 'brightness',
      glyphSet: null,
    },
    testHook: hook,
  });
  env.buttons.get('Export GIF').fire('click');
  for (let i = 0; i < 6; i++) await settle();

  const raw = calls.filter((call) => call.cmd === 'push_export_frame_raw');
  const b64 = calls.filter((call) => call.cmd === 'push_export_frame');
  if (rawAvailable) {
    assert.strictEqual(raw.length, 2, 'every staged frame should use the raw command');
    assert.strictEqual(b64.length, 0);
    raw.forEach((call, index) => {
      assert.deepStrictEqual(Buffer.from(call.args), payloads[index]);
      assert.strictEqual(call.options.headers['x-index'], String(index));
      assert(call.options.headers['x-job-id']);
    });
  } else {
    assert.strictEqual(raw.length, 1, 'raw command should be probed once, then abandoned');
    assert.strictEqual(b64.length, 2, 'both frames should fall back to base64');
    b64.forEach((call, index) => {
      assert.strictEqual(call.args.b64, payloads[index].toString('base64'));
      assert.strictEqual(call.args.index, index);
    });
  }
}

// ITER-070: the export panel's mp4Quality select (default upload) must
// reach the staged MP4 finish call; before it the GUI always sent nothing
// and Rust silently encoded every GUI MP4 in upload mode.
async function mp4QualitySelectReachesFinish() {
  for (const pick of [null, 'archive', 'upload']) {
    const calls = [];
    const env = loadStudio((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'kv_load_all') return Promise.resolve('{}');
      if (cmd === 'choose_export_path') return Promise.resolve('/tmp/q.mp4');
      if (cmd === 'begin_export_capture') return Promise.resolve();
      if (cmd === 'push_export_frame_raw' || cmd === 'push_export_frame') return Promise.resolve();
      if (cmd === 'finish_mp4_export') return Promise.resolve('/tmp/q.mp4');
      return Promise.reject(new Error('unexpected command ' + cmd));
    });
    let recState = null;
    const hook = {
      beginRecord(options) {
        recState = { frameIdx: 0, done: false };
        Promise.resolve().then(() => {
          recState.done = true;
          options.onFinish(null, { getFrames: () => [] });
          recState = null;
        });
      },
      cancelRecord() { recState = null; return true; },
      getRecState() { return recState; },
      getConfig() { return { animation: { fps: 25 } }; },
    };
    env.window.__glyphGridTest = hook;
    env.studio.init({
      config: {
        studio: { enabled: true }, animation: { fps: 25, duration: 0.08, loop: true },
        grid: { cols: 80, rows: 40 }, font: { family: 'monospace', size: 8 },
        ramp: 'gradient', brightnessGamma: 1, samplingStrategy: 'average',
        colorMode: 'monochrome', palette: 'cream-paper', selectionMode: 'brightness', glyphSet: null,
      },
      testHook: hook,
    });
    const opts = env.inputs.get('mp4Quality');
    assert(opts, 'export panel must expose an mp4Quality select');
    assert.strictEqual(opts.mp4Quality, 'upload', 'mp4Quality defaults to upload');
    if (pick) opts.mp4Quality = pick;
    env.buttons.get('Export MP4').fire('click');
    for (let i = 0; i < 6; i++) await settle();
    const finish = calls.filter((call) => call.cmd === 'finish_mp4_export');
    assert.strictEqual(finish.length, 1, 'staged MP4 export must call finish_mp4_export once');
    assert.strictEqual(finish[0].args.mp4Quality, pick || 'upload');
  }
}

function twitterFitCopyDoesNotPromiseSuccess() {
  const source = fs.readFileSync(require.resolve('../src/lib/glyph-studio.js'), 'utf8');
  assert(!/GUARANTEES output|GUARANTEE < 15 MB/.test(source));
  assert(source.includes('Targets 15 MB'));
  assert(source.includes('The 15 MB target was not met'));
}

/* R7 (ITER-056): exported presets carry $schema + version; applying one
   strips that metadata and surfaces unknown keys instead of silently
   writing them into CONFIG. */
function presetSchemaStampAndUnknownKeys() {
  const { studio } = loadStudio(() => Promise.resolve());
  const config = { palette: 'cream-paper', postprocess: { vignette: { enabled: true, strength: 0.55 } } };
  const snap = studio.snapshotConfig(config);
  assert.strictEqual(snap.$schema, studio.presetSchemaId);
  assert.strictEqual(snap.version, studio.presetSchemaVersion);
  assert(/\/schema\/preset\/v\d+\.json$/.test(snap.$schema));
  const schema = JSON.parse(fs.readFileSync(require.resolve('../src/glyph-grid.schema.json'), 'utf8'));
  assert.strictEqual(schema.$id, studio.presetSchemaId, 'regenerate src/glyph-grid.schema.json');

  studio.applyPreset(config, { $schema: snap.$schema, version: 1, palette: 'spice',
    postprocess: { vignette: { enabled: false } }, palete: 'typo' });
  assert.strictEqual(config.palette, 'spice');
  assert.strictEqual(config.postprocess.vignette.strength, 0.55, 'nested params survive');
  assert.strictEqual(config.postprocess.vignette.enabled, false);
  assert(!('$schema' in config) && !('version' in config), 'preset metadata is not CONFIG');
  assert.strictEqual(config.palete, 'typo', 'unknown keys still apply (warn policy)');
}

/* ITER-057 (F24): the merge the CLI, batch and GUI now share. */
function sharedDeepMerge() {
  const { studio } = loadStudio(() => Promise.resolve());
  const cfg = { grid: { cols: 240, rows: 120 }, glyphSet: null, inks: [1, 2],
    postprocess: { vignette: { enabled: true, strength: 0.55 } } };
  const out = studio.deepMerge(cfg, { grid: { cols: 80 }, inks: [3], glyphSet: 'octant',
    postprocess: { vignette: { enabled: false }, bloom: { enabled: true } } });
  assert.strictEqual(out, cfg, 'merges in place');
  assert.strictEqual(JSON.stringify(cfg.grid), JSON.stringify({ cols: 80, rows: 120 }));
  assert.strictEqual(JSON.stringify(cfg.postprocess.vignette), JSON.stringify({ enabled: false, strength: 0.55 }));
  assert.strictEqual(JSON.stringify(cfg.postprocess.bloom), JSON.stringify({ enabled: true }));
  assert.strictEqual(JSON.stringify(cfg.inks), JSON.stringify([3]));
  assert.strictEqual(cfg.glyphSet, 'octant');
  studio.deepMerge(cfg, { glyphSet: null });
  assert.strictEqual(cfg.glyphSet, null);
}

/* ITER-078 (privacy): the camera is runtime-only.  An imported preset,
   share URL, batch config or setConfig carrying video.camera:true never
   reaches CONFIG nor the GUI toggle, so the kick never calls
   getUserMedia; the GUI toggle (opts.cameraState) is the only switch. */
function cameraIsRuntimeOnly() {
  const env = loadStudio(() => Promise.resolve('{}'));
  let gum = 0;
  const cameraState = { camera: false };
  env.window.GlyphGrid = { video: { DECODERS: ['auto', 'native', 'webview'] } };
  /* index.html's __videoCameraKick reads CAMERA.camera only (contract in
     glyph-video-source.test.js); this stub has the same gate. */
  env.window.__videoCameraKick = function () { if (cameraState.camera) gum++; };
  const config = {
    studio: { enabled: true }, animation: { fps: 25, duration: 1, loop: true },
    grid: { cols: 80, rows: 40 }, font: { family: 'monospace', size: 8 },
    ramp: 'gradient', brightnessGamma: 1, samplingStrategy: 'average',
    colorMode: 'monochrome', palette: 'cream-paper', selectionMode: 'brightness', glyphSet: null,
    video: { decode: 'auto', mirror: true },
  };
  env.studio.init({ config, cameraState, testHook: { getRecState() { return null; } } });
  assert.strictEqual(env.inputs.get('camera'), cameraState, 'the camera toggle binds the runtime state, not CONFIG.video');
  const preset = { video: { camera: true, decode: 'webview', mirror: false } };
  env.studio.applyPreset(config, preset);
  assert.strictEqual(preset.video.camera, true, 'the caller\'s preset object is not mutated');
  assert(!('camera' in config.video), 'applyPreset strips video.camera');
  assert.strictEqual(config.video.decode, 'webview', 'the rest of video still applies');
  assert.strictEqual(cameraState.camera, false);
  const setCfg = env.studio.stripRuntimeOnly({ video: { camera: true }, palette: 'spice' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(setCfg)), { video: {}, palette: 'spice' });
  assert.strictEqual(env.studio.stripRuntimeOnly(null), null);
  assert(!('camera' in (env.studio.snapshotConfig(Object.assign({}, config, { video: { camera: true } })).video)));
  env.window.__videoCameraKick();
  assert.strictEqual(gum, 0, 'a preset with video.camera:true never reaches getUserMedia');
  cameraState.camera = true;  // the user flips the GUI toggle
  env.window.__videoCameraKick();
  assert.strictEqual(gum, 1);
}

async function stagedGuiGifRequestsRawRgbaAndGifStream() {
  const calls = [];
  const rgba0 = new Uint8ClampedArray(4 * 2 * 2).fill(0x55);
  const env = loadStudio((cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (cmd === 'kv_load_all') return Promise.resolve('{}');
    if (cmd === 'choose_export_path') return Promise.resolve('/tmp/stream.gif');
    if (cmd === 'begin_export_capture') return Promise.resolve();
    if (cmd === 'push_export_frame_raw') return Promise.resolve();
    if (cmd === 'finish_gif_export') return Promise.resolve('/tmp/stream.gif');
    return Promise.reject(new Error('unexpected command ' + cmd));
  });
  let beginOpts = null;
  let recState = null;
  const hook = {
    beginRecord(options) {
      beginOpts = options;
      recState = { frameIdx: 0, done: false };
      Promise.resolve().then(async () => {
        await options.onFrame({ jobId: options.jobId, index: 0, blob: null, b64: null, rgba: rgba0, width: 2, height: 2, total: 1 });
        recState.frameIdx = 1;
        recState.done = true;
        options.onFinish(null, { getFrames: () => [] });
        recState = null;
      });
    },
    cancelRecord() { recState = null; return true; },
    getRecState() { return recState; },
    getConfig() { return { animation: { fps: 25 } }; },
  };
  env.window.__glyphGridTest = hook;
  env.studio.init({
    config: {
      studio: { enabled: true }, animation: { fps: 25, duration: 0.04, loop: true },
      grid: { cols: 80, rows: 40 }, font: { family: 'monospace', size: 8 },
      ramp: 'gradient', brightnessGamma: 1, samplingStrategy: 'average',
      colorMode: 'monochrome', palette: 'cream-paper', selectionMode: 'brightness', glyphSet: null,
    },
    testHook: hook,
  });
  env.buttons.get('Export GIF').fire('click');
  for (let i = 0; i < 6; i++) await settle();

  const beginCall = calls.find((c) => c.cmd === 'begin_export_capture');
  assert(beginCall && beginCall.args.gifStream, 'GUI GIF export must open streaming gifski in begin_export_capture');
  assert.strictEqual(beginCall.args.gifStream.path, '/tmp/stream.gif');
  assert.strictEqual(beginOpts.rawFrames, true, 'GUI staged capture must request raw RGBA frames');
  const rawCalls = calls.filter((c) => c.cmd === 'push_export_frame_raw');
  assert.strictEqual(rawCalls.length, 1);
  assert.strictEqual(rawCalls[0].options.headers['x-format'], 'rgba');
  assert.strictEqual(rawCalls[0].options.headers['x-width'], '2');
  assert.strictEqual(rawCalls[0].options.headers['x-height'], '2');
  assert.strictEqual(rawCalls[0].args.byteLength, 16);
}

(async function run() {
  presetSchemaStampAndUnknownKeys();
  sharedDeepMerge();
  cameraIsRuntimeOnly();
  await nativeSuccessSkipsZip();
  await nativeFailureBuildsFallbackOnce();
  await stagedUiFlowStreamsWithoutRetainingFrames();
  await stagedGuiGifRequestsRawRgbaAndGifStream();
  await cancelButtonStopsCorrelatedCaptureAndNativeJob();
  await cancelBeforeBeginCleansLateNativeCapture();
  await cancelledSaveDialogSettlesVisiblePhase();
  await stagedFramesPushRawBytesWithBase64Fallback(true);
  await stagedFramesPushRawBytesWithBase64Fallback(false);
  await mp4QualitySelectReachesFinish();
  twitterFitCopyDoesNotPromiseSuccess();
  console.log('glyph-studio export tests: ok');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
