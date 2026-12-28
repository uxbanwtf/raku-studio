const newer = require('./newer.js');
if (newer.takeOver()) return; // the installed app has been updated: that version runs instead
const { app, BrowserWindow, Menu, ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

// ---------- version (single source of truth: package.json) ----------
// single source of truth: package.json (packaged with the app so it always matches the release)
let APP_VERSION = '1.0.0';
try { APP_VERSION = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')).version || APP_VERSION; } catch (_) {}

// ---------- VST2 native engine (optional — the app works without it) ----------
// Loaded once; if it's missing or fails to load we degrade gracefully and the
// mixer just shows plugins as unavailable.
let vstNative = null;
let vstNativeError = '';
try {
  // raku_engine.node is the current one; numbered ones are left over from older versions
  const dir = path.join(__dirname, '..', 'native');
  const newest = fs.readdirSync(dir).filter((f) => /^raku_engine.*\.node$/.test(f))
    .map((f) => ({ f, n: +(f.match(/(\d+)\.node$/)?.[1] || 0), t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => (b.f === 'raku_engine.node') - (a.f === 'raku_engine.node') || b.n - a.n || b.t - a.t)[0];
  vstNative = require(path.join(dir, newest ? newest.f : 'raku_engine.node'));
} catch (err) {
  vstNativeError = err.message;
}

// ---------- realtime audio engine (optional, same native module) ----------
// Runs the WASAPI render thread + transport in Rust; JS mirrors state over
// IPC (graph JSON + clip PCM) and reads position/meters back via this push.
let rtEngine = null;
let rtEngineError = '';
let micOn = false, recording = false;
try {
  if (vstNative && vstNative.RakuEngine) rtEngine = new vstNative.RakuEngine();
} catch (err) {
  rtEngineError = err.message;
}
if (rtEngine) {
  let tick = 0, scopeOn = false, meterTick = 0;
  let meterTarget = false; // renderer opts in when mixer/EQ scope strips are visible
  ipcMain.on('rt:setMeterTarget', (_e, on) => { meterTarget = !!on; });
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      for (let n = rtEngine.takeSpaces?.() || 0; n > 0; n--) win.webContents.send('app:space'); // Space, pressed in a plugin's window
      const playing = rtEngine.isPlaying(), previewing = rtEngine.isPreviewing();
      busy = playing || previewing || micOn || recording || scopeOn;
      // completely idle and nobody needs meters: heartbeat only, ~1s
      if (!busy && !meterTarget) { if (tick++ % 64) return; }
      // idle but meters wanted: keep the existing 64 ms rate
      else if (tick++ % 16 && !busy) return;
      // nothing can show meters or scope while the app is in the background:
      // skip the per-tick capture work entirely then (song playing while
      // you're in another window is the common case)
      const showing = !!BrowserWindow.getFocusedWindow();
      meterTick++;
      const msg = { alive: rtEngine.isAlive(), playing, previewing, beat: rtEngine.currentBeat(), ended: rtEngine.pollEnded() };
      const wantMeters = meterTarget && showing;
      if ((meterTick % 2 === 0) && wantMeters) msg.meters = rtEngine.getMeters();
      if (micOn && wantMeters) msg.mic = rtEngine.micLevel();
      if (recording && wantMeters) msg.peaks = rtEngine.recordPeaks();
      const scope = (meterTarget && showing) ? rtEngine.scope() : [];
      const heard = scope.some((v) => v > 1e-4 || v < -1e-4);
      if (heard || scopeOn) msg.scope = heard ? scope : null;
      scopeOn = heard;
      win.webContents.send('rt:status', msg);
      if (tick % 4 === 0 || !busy) reportClosedEditors();
    } catch (e) { /* engine died — renderer falls back to WebAudio */ }
  }, 16);
}

ipcMain.handle('rt:status', async () => {
  if (!rtEngine) return { ok: false, error: rtEngineError || 'realtime engine unavailable' };
  let alive = false;
  try { alive = rtEngine.isAlive(); } catch (e) { alive = false; }
  return { ok: true, alive };
});
ipcMain.on('rt:setGraph', (_e, json) => { try { if (rtEngine) rtEngine.setGraphJson(String(json)); } catch (e) {} });
ipcMain.on('rt:setBuffer', (_e, { id, data }) => { try { if (rtEngine) rtEngine.setBuffer(String(id), data); } catch (e) {} });
ipcMain.on('rt:play', (_e, beat, countIn) => { try { if (rtEngine) rtEngine.play(Number(beat) || 0, Number(countIn) || 0); } catch (e) {} });
ipcMain.on('rt:stop', () => { try { if (rtEngine) rtEngine.stop(); } catch (e) {} });
ipcMain.on('rt:seek', (_e, beat) => { try { if (rtEngine) rtEngine.seek(Number(beat) || 0); } catch (e) {} });
ipcMain.on('rt:setBpm', (_e, b) => { try { if (rtEngine) rtEngine.setBpm(Number(b) || 120); } catch (e) {} });
ipcMain.on('rt:setLoop', (_e, { on, start, len }) => { try { if (rtEngine) rtEngine.setLoop(!!on, Number(start) || 0, Number(len) || 0); } catch (e) {} });
ipcMain.on('rt:setMasterVolume', (_e, v) => { try { if (rtEngine) rtEngine.setMasterVolume(Number(v) || 0); } catch (e) {} });
ipcMain.on('rt:setMetronome', (_e, on) => { try { if (rtEngine) rtEngine.setMetronome(!!on); } catch (e) {} });

// ---------- audio control: devices, microphone, library preview ----------
const engineDo = (fn) => (_e, arg) => { try { if (rtEngine) fn(arg); } catch (e) {} };
ipcMain.on('rt:audioSet', engineDo((cfg) => rtEngine.setAudio(JSON.stringify(cfg || {}))));
ipcMain.on('rt:audioPanel', engineDo(() => rtEngine.audioPanel()));
ipcMain.on('rt:mic', engineDo((on) => { micOn = !!on; rtEngine.micOn(micOn); }));
ipcMain.on('rt:record', engineDo((beat) => { rtEngine.record(Number(beat) || 0); recording = true; }));
ipcMain.on('rt:padHit', engineDo(({ pad, chan, key, vel, on }) => rtEngine.padHit(String(pad), String(chan), Number(key) || 0, Number(vel) || 0, !!on)));
ipcMain.on('rt:fxColors', engineDo((list) => rtEngine.fxColors(list.map(Number))));
ipcMain.on('rt:preview', engineDo((id) => rtEngine.preview(id ? String(id) : null)));

// ---------- plugins (VST2, VST3, CLAP) ----------
// One live plugin per chain slot (key), owned by the Rust engine. Plugins run
// on their own thread there, so every call is a promise and a slow plugin
// never freezes this window.
const fxIds = new Map(); // slot key → engine id
const keyOfId = (id) => { for (const [k, v] of fxIds) if (v === id) return k; return null; };

// Plugins that come with Raku are called 'stock:<name>' in projects, wherever Raku
// is installed. Windows can't start one from inside the installed app's package,
// so there it gets a copy outside.
const stockFiles = new Map();
function pluginFile(p) {
  const name = /^stock:([\w-]+)$/.exec(String(p))?.[1];
  if (!name) return String(p);
  if (!stockFiles.has(name)) {
    let file = path.join(__dirname, 'plugins', name + '.vst3');
    if (/\.asar([\\/]|$)/.test(__dirname)) {
      const data = fs.readFileSync(file);
      file = path.join(app.getPath('userData'), 'stock', require('crypto').createHash('sha1').update(data).digest('hex').slice(0, 10), name + '.vst3');
      if (!fs.existsSync(file) || fs.statSync(file).size !== data.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file + '.new', data);
        fs.renameSync(file + '.new', file);
      }
    } else if (!fs.existsSync(file)) throw new Error(name + ' is missing from Raku');
    stockFiles.set(name, file);
  }
  return stockFiles.get(name);
}
async function loadSlot(pluginPath, key, state, instrument) {
  if (!rtEngine) throw new Error('the audio engine is missing');
  const r = await rtEngine.loadFx(pluginFile(pluginPath), String(key), state || undefined, !!instrument);
  rtEngine.attachFx();
  fxIds.set(String(key), r.id);
  return r;
}
const answer = (fn) => async (_e, arg) => {
  try { return { ok: true, ...(await fn(arg || {})) }; } catch (err) { return { ok: false, error: err.message }; }
};
ipcMain.handle('rt:audioList', answer(async () => (rtEngine ? JSON.parse(await rtEngine.listAudio()) : { outputs: [], inputs: [], drivers: [] })));
ipcMain.handle('rt:audioInfo', answer(async () => (rtEngine ? JSON.parse(rtEngine.audioInfo()) : { error: 'The audio engine is missing' })));
ipcMain.handle('rt:recordStop', answer(async () => { recording = false; return { sound: rtEngine.recordStop() }; }));
ipcMain.handle('rt:loadFx', answer(({ path, key, state, instrument }) => loadSlot(path, key, state, instrument)));
ipcMain.handle('rt:fxState', answer(async ({ key }) => {
  const id = fxIds.get(String(key));
  if (id === undefined) throw new Error('not loaded');
  return { state: await rtEngine.fxGetState(id) };
}));
// keep only these slots alive (a different project was opened)
ipcMain.handle('rt:fxRetain', answer(async ({ keys }) => {
  if (!rtEngine) return {};
  for (const k of [...fxIds.keys()]) if (!keys.includes(k)) fxIds.delete(k);
  rtEngine.fxRetain(keys.map(String));
  return {};
}));
// unload a single plugin from the native engine (frees its RAM)
ipcMain.handle('rt:fxUnload', answer(async ({ key }) => {
  if (!rtEngine) return {};
  fxIds.delete(String(key));
  const remaining = [...fxIds.keys()];
  rtEngine.fxRetain(remaining.map(String));
  return {};
}));
let editorCount = 0;
ipcMain.handle('rt:fxEditorOpen', answer(async ({ path, title, key, state, instrument }) => {
  const r = await loadSlot(path, key, fxIds.has(String(key)) ? undefined : state, instrument);
  if (!r.hasEditor) throw new Error('this plugin has no window of its own');
  // cascade inside the studio window so several plugins don't stack exactly
  const b = win.getContentBounds();
  const n = editorCount++ % 6;
  const p = require('electron').screen.dipToScreenPoint({ x: b.x + 220 + n * 32, y: b.y + 80 + n * 32 });
  const owner = Number(win.getNativeWindowHandle().readBigUInt64LE(0));
  await rtEngine.fxOpenEditor(r.id, title || r.name, owner, Math.round(p.x), Math.round(p.y));
  return {};
}));
ipcMain.handle('rt:fxEditorClose', answer(async ({ key }) => {
  const id = fxIds.get(String(key));
  if (rtEngine && id !== undefined) rtEngine.fxCloseEditor(id);
  return {};
}));
// a plugin window was closed → pass its settings on so the project keeps them
function reportClosedEditors() {
  for (const id of rtEngine.takeClosedEditors()) {
    const key = keyOfId(id);
    if (key === null) continue;
    rtEngine.fxGetState(id).then((state) => {
      if (win && !win.isDestroyed()) win.webContents.send('rt:fxEditorClosed', { key, state });
    }).catch(() => {});
  }
}
// export: a separate copy of the plugin, fed as fast as it can go
ipcMain.handle('fx:offlineLoad', answer(async ({ path, state, params }) => {
  if (!rtEngine) throw new Error('the audio engine is missing');
  const { id, ahead } = await rtEngine.offlineLoad(pluginFile(path), state || undefined, params || undefined);
  return { id, ahead };
}));
ipcMain.handle('fx:offlineProcess', answer(async ({ id, audio, bpm, mix, ride, tempo }) => ({ audio: await rtEngine.offlineProcess(id, audio, bpm, mix ?? 1, ride || undefined, tempo || undefined) })));
ipcMain.handle('rt:stretch', answer(async ({ audio, frames }) => ({ audio: await rtEngine.stretch(audio, frames) })));
ipcMain.handle('pad:exportOpen', answer(async (job) => ({ id: await rtEngine.padExportOpen(JSON.stringify(job)) })));
ipcMain.handle('pad:exportRead', answer(async ({ id, frames }) => ({ audio: await rtEngine.padExportRead(id, frames) })));
ipcMain.handle('pad:exportClose', answer(async ({ id }) => { rtEngine.padExportClose(id); return {}; }));
ipcMain.handle('fx:offlineFree', answer(async ({ id }) => { rtEngine.offlineFree(id); return {}; }));

// Remove the native menu bar — LocalDAW has its own in-app menus.
Menu.setApplicationMenu(null);
// even gray text edges — the default tints letters blue and purple on dark screens
app.commandLine.appendSwitch('disable-lcd-text');

// Collaborating: use the real network addresses, so two computers in one house find each other
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
// `npm run second` opens a second Raku beside the first, to try Collaborate on one computer
if (process.argv.includes('--second')) app.setPath('userData', app.getPath('userData') + '-second');

// One instance only — a second launch just focuses the first window.
if (!app.requestSingleInstanceLock()) { newer.wasOpen(); app.quit(); }
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 860,
    minWidth: 1100,
    minHeight: 620,
    title: 'Raku Studio',
    backgroundColor: '#161616',
    frame: false, // the window buttons are in the app's own top bar
    show: false, // no white flash; shown on ready-to-show
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // no `process` shim in the page — keeps the FLAC WASM loader in web mode
      spellcheck: false, // no dictionary in memory — a DAW has no text fields that need it
    }
  });

  win.once('ready-to-show', () => { win.show(); win.webContents.send('app:shown'); });
  win.loadFile(path.join(__dirname, 'index.html'));

  // the page draws the window buttons, so it has to know which one to show
  const sayMax = () => win.webContents.send('win:max', win.isMaximized());
  win.on('maximize', sayMax);
  win.on('unmaximize', sayMax);
  // plugin windows stay inside this one and move along with it
  for (const what of ['move', 'resize', 'maximize', 'unmaximize', 'restore']) win.on(what, () => { rtEngine?.followStudio?.(); });

  // unsaved-changes guard: renderer keeps us posted via app:dirty
  let forceQuit = false;
  win.on('close', (e) => {
    if (forceQuit) { forceQuit = false; return; }
    if (!appDirty && (!editorsOpen || looked)) return;
    looked = false;
    e.preventDefault();
    if (!appDirty) { // a plugin window is open, and its knobs may have moved since the last save: the page looks
      const go = () => { clearTimeout(late); ipcMain.removeListener('app:looked', go); if (win && !win.isDestroyed()) { looked = true; win.close(); } };
      const late = setTimeout(go, 5000); // never stuck
      ipcMain.once('app:looked', go);
      win.webContents.send('app:look');
      return;
    }
    showDialog({
      type: 'warning',
      title: 'Unsaved Changes',
      message: 'Save changes before closing?',
      buttons: ['Save', 'Discard', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    }).then((response) => {
      if (response === 1) { forceQuit = true; win.close(); }
      else if (response === 0) win.webContents.send('app:request-save');
    });
  });
}

let appDirty = false, editorsOpen = false, looked = false;
ipcMain.on('app:editors', (_e, on) => { editorsOpen = !!on; });

// ---------- custom dialogs: Raku's own modals instead of Windows popups ----------
const pendingDialogs = new Map(); // id -> { resolve, reject }
let dialogId = 0;
ipcMain.on('app:dialog-response', (_e, { id, buttonIndex }) => {
  const d = pendingDialogs.get(id);
  if (!d) return;
  pendingDialogs.delete(id);
  d.resolve(buttonIndex);
});
function showDialog(opts) {
  return new Promise((resolve) => {
    const id = ++dialogId;
    pendingDialogs.set(id, { resolve });
    if (!win) { resolve(-1); return; } // no window: cancel the dialog
    win.webContents.send('app:dialog', { id, ...opts });
  });
}

// ---------- window buttons ----------
ipcMain.handle('win:state', () => ({ maximized: win.isMaximized() }));
ipcMain.on('win:awake', (_e, on) => { if (win && !win.isDestroyed()) win.webContents.setBackgroundThrottling(!on); });
ipcMain.on('win:do', (_e, what) => {
  if (!win || win.isDestroyed()) return;
  if (what === 'min') win.minimize();
  else if (what === 'max') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (what === 'close') win.close(); // asks about unsaved changes first
});

const GITHUB = 'uxb4n/raku-studio', BRANCH = 'main'; // where updates come from
const BUILT_ON = '17947b776364dd35dd5d247fe67e69aa3193400f'; // a change that is certainly in this copy
const PROJECT_DIR_NAME = 'Raku Studio';        // where projects live now
const LEGACY_DIR_NAME = 'LocalDAW Projects';   // older installs — still listed
const sanitize = (name) =>
  (name || 'Untitled').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);

// ---------- live reload (development only — never runs in a packaged build) ----------
// styles.css is swapped in place, so nothing is lost. Markup/script edits reload
// the window, asking first if there is unsaved work. main.js needs a restart.
function startLiveReload() {
  if (app.isPackaged) return;
  const RELOAD_FILES = new Set(['index.html', 'renderer.js', 'engine.js', 'preload.js', 'pads.js', 'auto.js', 'tools.js', 'tempo.js', 'listen.js', 'stock.js', 'theme.js', 'sync.js', 'net.js', 'collab.js']);
  let timer = null, asking = false;
  let cssChanged = false, pageChanged = false;

  const apply = async () => {
    if (!win || win.isDestroyed()) return;
    const css = cssChanged, page = pageChanged;
    cssChanged = pageChanged = false;
    if (page) {
      if (asking) return;
      if (appDirty) {
        asking = true;
        const response = await showDialog({
          type: 'question',
          title: 'Live Reload',
          message: 'The app code changed. Reload now?',
          detail: 'You have unsaved work that will be lost if you reload.',
          buttons: ['Reload', 'Not now'],
          defaultId: 1,
          cancelId: 1,
        });
        asking = false;
        if (response !== 0 || !win || win.isDestroyed()) return;
      }
      if (rtEngine) { try { rtEngine.stop(); rtEngine.preview(null); rtEngine.micOn(false); rtEngine.recordStop(); micOn = recording = false; } catch (e) {} }
      appDirty = false;
      win.webContents.reload();
    } else if (css) {
      win.webContents.executeJavaScript(
        `document.querySelector('link[rel="stylesheet"]').href = 'styles.css?v=${Date.now()}'; 0`
      ).catch(() => {});
    }
  };

  try {
    fs.watch(__dirname, (_event, file) => {
      if (updating) return; // it restarts by itself
      if (file === 'styles.css') cssChanged = true;
      else if (RELOAD_FILES.has(file)) pageChanged = true;
      else return;
      clearTimeout(timer);
      timer = setTimeout(apply, 250); // editors fire several events per save
    });
  } catch (e) { /* no watcher — restart the app to see changes */ }
}

app.whenReady().then(() => {
  createWindow();
  startLiveReload();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// shut every plugin down cleanly on exit
app.on('will-quit', () => {
  if (rtEngine) { try { rtEngine.dispose(); } catch (e) {} rtEngine = null; }
});

// ---------- project file IPC (local-first: everything on this disk) ----------
// A project is one .raku file with everything in it, sounds too. It is sealed
// (AES-256-GCM), so other programs see only noise and a damaged part is noticed.
//   'RAKU' 0 1 13 10 | where the index starts (8 bytes) | sounds … | index (packed)
// index: { data: the project as text, sounds: [{ id, ext, size, at, len }] }
// Saving happens in steps (the page leads, see writeProject in renderer.js):
//   1. pickPath   where to (only the first time, or for Save As)
//   2. missing    which sounds are not in that file yet; starts a new file beside it
//   3. asset      those, one by one
//   4. write      the other sounds from the old file and the index, then the new file takes the old one's place
const crypto = require('crypto');
const zlib = require('zlib');
const EXT = '.raku', OLD_EXT = '.localdaw.json'; // before: a .json with a folder of sounds. Still opens
const MAGIC = Buffer.from([0x52, 0x41, 0x4b, 0x55, 0, 1, 13, 10]), HEAD = 16;
const SEAL = crypto.createHash('sha256').update('Raku Studio project file, version 1').digest();
const seal = (buf) => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', SEAL, iv);
  const body = c.update(buf); c.final();
  return Buffer.concat([iv, c.getAuthTag(), body]);
};
const unseal = (buf) => {
  const d = crypto.createDecipheriv('aes-256-gcm', SEAL, buf.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(buf.subarray(12, 28));
  const body = d.update(buf.subarray(28)); d.final(); // (throws if anything in it changed)
  return body;
};
const hasExt = (p, ext) => typeof p === 'string' && path.isAbsolute(p) && p.toLowerCase().endsWith(ext);
const isProject = (p) => hasExt(p, EXT);
const projectsDir = () => path.join(app.getPath('documents'), PROJECT_DIR_NAME, 'Projects');
const autosaveFile = () => path.join(app.getPath('documents'), PROJECT_DIR_NAME, '.autosave' + EXT);

async function readAt(fh, at, len) {
  const buf = Buffer.allocUnsafe(len);
  for (let n = 0; n < len;) {
    const { bytesRead } = await fh.read(buf, n, len - n, at + n);
    if (!bytesRead) throw new Error('the file is damaged');
    n += bytesRead;
  }
  return buf;
}
async function writeAt(fh, at, buf) {
  for (let n = 0; n < buf.length;) n += (await fh.write(buf, n, buf.length - n, at + n)).bytesWritten;
}
async function readIndex(fh) {
  const { size } = await fh.stat();
  const head = size >= HEAD ? await readAt(fh, 0, HEAD) : Buffer.alloc(HEAD);
  if (!head.subarray(0, 8).equals(MAGIC)) throw new Error(head.subarray(0, 5).equals(MAGIC.subarray(0, 5)) ? 'it was made with a newer Raku' : 'this is not a Raku project');
  const at = Number(head.readBigUInt64LE(8));
  if (at < HEAD || at + 28 > size) throw new Error('the file is damaged');
  let index;
  try { index = JSON.parse(zlib.inflateRawSync(unseal(await readAt(fh, at, size - at))).toString('utf8')); } catch (_) { throw new Error('the file is damaged'); }
  return index;
}
async function withFile(p, fn) {
  const fh = await fs.promises.open(p, 'r');
  try { return await fn(fh); } finally { await fh.close(); }
}
// the text of a project, in either kind of file
const readProject = async (p) => (hasExt(p, OLD_EXT) ? fs.promises.readFile(p, 'utf8') : (await withFile(p, readIndex)).data);

const jobs = new Map(); // file → the new one being written: { fh, tmp, at, sounds, old }
async function dropJob(p) {
  const job = jobs.get(p);
  if (!job) return;
  jobs.delete(p);
  await job.fh.close().catch(() => {});
  await fs.promises.unlink(job.tmp).catch(() => {});
}
async function startJob(p) {
  await dropJob(p);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let old = [];
  try { old = (await withFile(p, readIndex)).sounds; } catch (_) { /* none yet, or not readable: everything is written again */ }
  const tmp = p + '.tmp', job = { fh: await fs.promises.open(tmp, 'w'), tmp, at: HEAD, sounds: [], old };
  jobs.set(p, job);
  return job;
}
async function finishJob(p, job, data, specs) {
  // sounds the old file already has go over as they are
  const got = new Set(job.sounds.map((s) => s.id));
  const keep = specs.filter((s) => !got.has(s.id)).map((s) => job.old.find((o) => o.id === s.id && o.size === s.size));
  if (keep.some((o) => !o)) throw new Error('a sound went missing while saving. Try again');
  if (keep.length) await withFile(p, async (from) => {
    for (const o of keep) {
      const at = job.at;
      for (let n = 0; n < o.len;) { const part = await readAt(from, o.at + n, Math.min(8 << 20, o.len - n)); await writeAt(job.fh, job.at, part); job.at += part.length; n += part.length; }
      job.sounds.push({ ...o, at });
    }
  });
  await writeAt(job.fh, job.at, seal(zlib.deflateRawSync(Buffer.from(JSON.stringify({ data, sounds: job.sounds })))));
  const head = Buffer.alloc(HEAD);
  MAGIC.copy(head); head.writeBigUInt64LE(BigInt(job.at), 8);
  await writeAt(job.fh, 0, head);
  await job.fh.sync();
  await job.fh.close();
  // all or nothing: up to here the old file is still whole
  try { await fs.promises.rename(job.tmp, p); }
  catch (e) { // a virus scanner or cloud sync can hold a file for a moment
    await new Promise((r) => setTimeout(r, 300));
    await fs.promises.rename(job.tmp, p);
  }
  jobs.delete(p);
}
// projects saved outside the usual folder, so the first screen finds them too
const elsewhereFile = () => path.join(app.getPath('userData'), 'projects-elsewhere.json');
function elsewhere() {
  try { const l = JSON.parse(fs.readFileSync(elsewhereFile(), 'utf8')); return Array.isArray(l) ? l.filter((p) => isProject(p) || hasExt(p, OLD_EXT)) : []; } catch (_) { return []; }
}
function rememberProject(p) {
  const docs = app.getPath('documents');
  if ([projectsDir(), path.join(docs, PROJECT_DIR_NAME), path.join(docs, LEGACY_DIR_NAME)].some((d) => d.toLowerCase() === path.dirname(p).toLowerCase())) return;
  try { fs.writeFileSync(elsewhereFile(), JSON.stringify([p, ...elsewhere().filter((x) => x.toLowerCase() !== p.toLowerCase())].slice(0, 40))); } catch (_) {}
}

ipcMain.handle('project:pickPath', async (_e, { name, near }) => {
  try {
    const dir = isProject(near) ? path.dirname(near) : projectsDir();
    fs.mkdirSync(dir, { recursive: true });
    const res = await dialog.showSaveDialog(win, {
      title: 'Save Project',
      defaultPath: path.join(dir, sanitize(name) + EXT),
      filters: [{ name: 'Raku Project', extensions: ['raku'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false };
    // always the right ending: without it the project would not show up when opening
    const p = res.filePath.replace(/(\.raku|(\.localdaw)?\.json)$/i, '') + EXT;
    if (p.toLowerCase() !== res.filePath.toLowerCase() && fs.existsSync(p)) {
      const response = await showDialog({ type: 'warning', title: 'Save Project', message: path.basename(p, EXT) + ' already exists. Replace it?', buttons: ['Replace', 'Cancel'], defaultId: 1, cancelId: 1 });
      if (response !== 0) return { ok: false };
    }
    return { ok: true, path: p };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- track state import / export (.rfx — Raku FX chain) ----------
ipcMain.handle('fxchain:pickPath', async (_e, { name }) => {
  try {
    const dir = projectsDir();
    fs.mkdirSync(dir, { recursive: true });
    const res = await dialog.showSaveDialog(win, {
      title: 'Export Track State',
      defaultPath: path.join(dir, sanitize(name) + '.rfx'),
      filters: [{ name: 'Raku Track State', extensions: ['rfx'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false };
    let p = res.filePath;
    if (!p.toLowerCase().endsWith('.rfx')) p += '.rfx';
    return { ok: true, path: p, name: path.basename(p) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fxchain:pickOpen', async (_e) => {
  try {
    const dir = projectsDir();
    const res = await dialog.showOpenDialog(win, {
      title: 'Import Track State',
      defaultPath: dir,
      filters: [{ name: 'Raku Track State', extensions: ['rfx'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    return { ok: true, path: res.filePaths[0] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fxchain:write', async (_e, { path: p, data }) => {
  try {
    fs.writeFileSync(p, data);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fxchain:read', async (_e, { path: p }) => {
  try {
    return { ok: true, data: fs.readFileSync(p, 'utf8') };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- per-plugin presets (.rpp — Raku Plugin Preset) ----------
ipcMain.handle('fxpreset:pickPath', async (_e, { name }) => {
  try {
    const dir = projectsDir();
    fs.mkdirSync(dir, { recursive: true });
    const res = await dialog.showSaveDialog(win, {
      title: 'Save Plugin Preset',
      defaultPath: path.join(dir, sanitize(name) + '.rpp'),
      filters: [{ name: 'Raku Plugin Preset', extensions: ['rpp'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false };
    let p = res.filePath;
    if (!p.toLowerCase().endsWith('.rpp')) p += '.rpp';
    return { ok: true, path: p, name: path.basename(p) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fxpreset:pickOpen', async (_e) => {
  try {
    const dir = projectsDir();
    const res = await dialog.showOpenDialog(win, {
      title: 'Load Plugin Preset',
      defaultPath: dir,
      filters: [{ name: 'Raku Plugin Preset', extensions: ['rpp'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    return { ok: true, path: res.filePaths[0] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fxpreset:write', async (_e, { path: p, data }) => {
  try {
    fs.writeFileSync(p, data);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('fxpreset:read', async (_e, { path: p }) => {
  try {
    return { ok: true, data: fs.readFileSync(p, 'utf8') };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// a step of saving; if one fails, the half-written file goes away
const saveStep = (fn) => async (_e, a) => {
  const p = a.path || autosaveFile();
  try {
    if (!isProject(p)) throw new Error('not a project file');
    return { ok: true, ...(await fn(p, a)) };
  } catch (err) {
    await dropJob(p);
    return { ok: false, error: err.message };
  }
};
ipcMain.handle('project:missing', saveStep(async (p, { specs }) => {
  const { old } = await startJob(p);
  return { ids: specs.filter((s) => !old.some((o) => o.id === s.id && o.size === s.size)).map((s) => s.id) };
}));
ipcMain.handle('project:asset', saveStep(async (p, { id, ext, data }) => {
  const job = jobs.get(p), body = seal(Buffer.from(data));
  if (!job) throw new Error('saving was interrupted. Try again');
  await writeAt(job.fh, job.at, body);
  job.sounds.push({ id, ext, size: body.length - 28, at: job.at, len: body.length });
  job.at += body.length;
}));
ipcMain.handle('project:write', saveStep(async (p, { path: named, data, specs }) => {
  const job = jobs.get(p);
  if (!job) throw new Error('saving was interrupted. Try again');
  await finishJob(p, job, data, specs);
  if (named) rememberProject(p);
}));

// read back the sounds of an opened project; missing or damaged ones are left out
ipcMain.handle('project:readAssets', async (_e, { path: p, specs }) => {
  try {
    if (!p || !Array.isArray(specs)) return { ok: false };
    const found = [];
    if (hasExt(p, OLD_EXT)) {
      for (const s of specs) {
        if (!s || !/^[a-z0-9_-]{1,64}$/i.test(s.id)) continue;
        const a = path.join(p.slice(0, -OLD_EXT.length) + '_assets', s.id + '.' + (/^[a-z0-9]{1,8}$/i.test(s.ext || '') ? s.ext : 'bin'));
        if (fs.existsSync(a)) found.push({ id: s.id, data: fs.readFileSync(a) });
      }
    } else await withFile(p, async (fh) => {
      const { sounds } = await readIndex(fh);
      for (const s of specs) {
        const o = sounds.find((x) => x.id === s.id);
        if (o) try { found.push({ id: s.id, data: unseal(await readAt(fh, o.at, o.len)) }); } catch (_) {}
      }
    });
    return { ok: true, found };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('project:open', async () => {
  try {
    const dir = projectsDir();
    fs.mkdirSync(dir, { recursive: true });
    const res = await dialog.showOpenDialog(win, {
      title: 'Open Project',
      defaultPath: dir,
      filters: [{ name: 'Raku Project', extensions: ['raku', 'localdaw.json'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    const data = await readProject(res.filePaths[0]);
    rememberProject(res.filePaths[0]);
    return { ok: true, path: res.filePaths[0], data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('project:about', async () => {
  win?.webContents.send('app:about');
});

// ---------- startup project screen: list + open by path ----------
// lists projects from both the current and the legacy folder, newest first
ipcMain.handle('project:selector', async () => {
  newer.itWorks(); // (the first thing the page asks)
  try {
    const docs = app.getPath('documents');
    const dirs = [projectsDir(), path.join(docs, PROJECT_DIR_NAME), path.join(docs, LEGACY_DIR_NAME)];
    const seen = new Set();
    const projects = [];
    const files = dirs.filter((dir) => fs.existsSync(dir)).flatMap((dir) => fs.readdirSync(dir).map((file) => path.join(dir, file)));
    {
      for (const p of [...files, ...elsewhere()]) {
        const file = path.basename(p);
        const old = hasExt(p, OLD_EXT);
        if ((!old && !isProject(p)) || file.startsWith('.')) continue;
        const key = p.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const data = JSON.parse(await readProject(p));
          let mtime = 0;
          try { mtime = fs.statSync(p).mtimeMs; } catch (_) {}
          projects.push({ name: old ? file.slice(0, -OLD_EXT.length) + ' (old file)' : file.slice(0, -EXT.length), path: p, modified: mtime, thumb: data.thumb || null });
        } catch (_) { /* skip unreadable files */ }
      }
    }
    projects.sort((a, b) => (b.modified || 0) - (a.modified || 0));
    return { ok: true, projects };
  } catch (err) {
    return { ok: false, error: err.message, projects: [] };
  }
});

ipcMain.handle('project:loadByPath', async (_e, projectPath) => {
  try {
    if (!isProject(projectPath) && !hasExt(projectPath, OLD_EXT)) {
      return { ok: false, error: 'Not a project file' };
    }
    const data = await readProject(projectPath);
    return { ok: true, path: projectPath, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- updates: is there something on GitHub that this copy doesn't have? ----------
// It asks GitHub which files changed since the last change this copy is known to
// have, and compares those with the files here. So your own uploads, and things
// you changed but did not upload yet, are not updates.
const appRoot = path.join(__dirname, '..');
const seenFile = () => path.join(app.getPath('userData'), 'updates.json'); // { this copy of the app: change }
// (a folder with the same name that was made anew is another copy)
const thisCopy = () => { if (newer.installed) return 'installed ' + newer.installed; try { return [appRoot, Math.round(fs.statSync(__dirname).birthtimeMs), BUILT_ON.slice(0, 7)].join('|'); } catch (_) { return appRoot; } };
const inApp = (name) => /^(src\/.+|native\/[^/]+\.node|package\.json)$/.test(name); // what an installed app consists of
const readSeen = () => { try { return JSON.parse(fs.readFileSync(seenFile(), 'utf8')) || {}; } catch (_) { return {}; } };
async function askGithub(what) {
  const res = await require('electron').net.fetch(`https://api.github.com/repos/${GITHUB}/${what}`, {
    headers: { 'User-Agent': 'RakuStudio/' + APP_VERSION, Accept: 'application/vnd.github+json' }, cache: 'no-store', signal: AbortSignal.timeout(15000),
  });
  if (res.ok) return res.json();
  const e = new Error(res.status === 403 || res.status === 429 ? 'GitHub wants you to wait a bit. Try again later' : res.status === 404 ? 'The project was not found on GitHub' : 'GitHub answered ' + res.status);
  e.status = res.status;
  throw e;
}
const gitId = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
// the same file as on GitHub? Line endings don't count, Git on Windows changes those
function hasFile(name, id) {
  let buf;
  try { buf = fs.readFileSync(path.join(appRoot, name)); } catch (_) { return false; }
  if (gitId(buf) === id) return true;
  if (buf.includes(0)) return false;
  const lf = buf.toString('latin1').replace(/\r\n/g, '\n');
  return gitId(Buffer.from(lf, 'latin1')) === id || gitId(Buffer.from(lf.replace(/\n/g, '\r\n'), 'latin1')) === id;
}
const remember = (sha) => { try { fs.writeFileSync(seenFile(), JSON.stringify({ ...readSeen(), [thisCopy()]: sha })); } catch (_) {} };
const treeOf = async (sha) => new Map((await askGithub(`git/trees/${sha}?recursive=1`)).tree.filter((f) => f.type === 'blob').map((f) => [f.path, f.sha]));
const say = (err) => ({ ok: false, reason: err.status || err.plain ? err.message : 'No connection to GitHub' });
const plain = (message) => Object.assign(new Error(message), { plain: true });

// → null, or { base, last, commits, missing: [{ name, id }] }: the files to bring over
async function findUpdate() {
  const seen = newer.running() || readSeen()[thisCopy()], base = /^[0-9a-f]{40}$/.test(seen) ? seen : BUILT_ON;
  const last = await askGithub('commits/' + BRANCH);
  if (last.sha === base) return null;
  let files, commits = [];
  try {
    const d = await askGithub(`compare/${base}...${last.sha}`);
    files = d.files.filter((f) => f.status !== 'removed').map((f) => ({ name: f.filename, id: f.sha }));
    commits = d.commits.map((c) => c.sha);
  } catch (e) {
    if (e.status !== 404) throw e; // that change is gone from GitHub: look at every file
    files = [...await treeOf(last.sha)].map(([name, id]) => ({ name, id }));
  }
  if (newer.installed) files = files.filter((f) => inApp(f.name)); // the rest is not in there
  const missing = files.filter((f) => !hasFile(f.name, f.id));
  if (!missing.length) { if (!newer.running()) remember(last.sha); return null; }
  return { base, last, commits, missing };
}
ipcMain.handle('app:checkUpdates', async () => {
  try {
    const u = await findUpdate();
    if (!u) return { ok: true };
    const { commit, author } = u.last;
    return { ok: true, update: {
      by: String(commit?.author?.name || author?.login || 'GitHub').slice(0, 60),
      date: commit?.committer?.date || commit?.author?.date || '',
      message: String(commit?.message || '').split('\n')[0].slice(0, 140),
      files: u.missing.length,
      changes: `https://github.com/${GITHUB}/compare/${u.base}...${BRANCH}`,
    } };
  } catch (err) {
    return say(err);
  }
});

// ---------- installing an update ----------
// Everything is downloaded and checked first. Then the old files are copied away
// and the new ones take their place; if anything goes wrong, the old ones return.
let updating = false; // (live reload keeps quiet meanwhile)
const placeOf = (name) => {
  const p = path.join(appRoot, name), inside = path.relative(appRoot, p);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || /^(\.git|node_modules)([\\/]|$)/i.test(inside)) throw plain('The update has a file in a place it should not be');
  return p;
};
async function download(sha, f) {
  const res = await require('electron').net.fetch(`https://raw.githubusercontent.com/${GITHUB}/${sha}/${f.name.split('/').map(encodeURIComponent).join('/')}`, { cache: 'no-store', signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw plain('GitHub did not give out ' + f.name + '. Try again later');
  const data = Buffer.from(await res.arrayBuffer());
  if (gitId(data) !== f.id) throw plain(f.name + ' did not arrive in one piece. Try again');
  return data;
}
// files here that were never on GitHub: your own work
async function ownWork(u) {
  let mine = u.missing.filter((f) => fs.existsSync(placeOf(f.name)));
  for (const sha of [u.base, ...u.commits.slice(-12).reverse()]) {
    if (!mine.length) break;
    let tree;
    try { tree = await treeOf(sha); } catch (e) { if (e.status === 404) continue; throw e; }
    mine = mine.filter((f) => !tree.has(f.name) || !hasFile(f.name, tree.get(f.name)));
  }
  return mine.map((f) => f.name);
}
// a file that is in use can't be written over on Windows, but it can be moved aside
function putFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.new';
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, p); } catch (_) {
    const aside = p + '.old' + Date.now();
    try {
      if (fs.existsSync(p)) fs.renameSync(p, aside);
      fs.copyFileSync(tmp, p);
    } catch (e) {
      if (!fs.existsSync(p) && fs.existsSync(aside)) try { fs.renameSync(aside, p); } catch (_) { fs.copyFileSync(aside, p); }
      throw e;
    } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
  }
}
const needs = (buf) => { try { const j = JSON.parse(buf); return JSON.stringify([j.dependencies, j.devDependencies]); } catch (_) { return ''; } };
ipcMain.handle('app:update', async () => {
  if (updating) return { ok: false, reason: 'It is already updating' };
  updating = true;
  let done = false;
  try {
    const u = await findUpdate();
    if (!u) return { ok: true };
    const tell = (n) => win?.webContents.send('app:updateStep', n / u.missing.length);
    tell(0);
    if (newer.installed) { // the installed app: a complete new version beside it (newer.js)
      const list = [...await treeOf(u.last.sha)].filter(([name]) => inApp(name)).map(([name, id]) => ({ name, id }));
      for (const f of list) if (hasFile(f.name, f.id)) f.data = fs.readFileSync(placeOf(f.name));
      const fetch = list.filter((f) => !f.data);
      let next = 0, got = 0;
      await Promise.all(Array.from({ length: 5 }, async () => {
        while (next < fetch.length) { const f = fetch[next++]; f.data = await download(u.last.sha, f); win?.webContents.send('app:updateStep', ++got / fetch.length * 0.95); }
      }));
      if (!list.some((f) => f.name === 'src/main.js') || !list.some((f) => f.name === 'src/newer.js')) throw plain('The version on GitHub is not complete yet. Try again later');
      try { newer.install(u.last.sha, list); } catch (e) { throw plain('Could not write the new files: ' + e.message + '. Nothing was changed'); }
    } else if (fs.existsSync(path.join(appRoot, '.git'))) { // Git looks after this folder, so Git brings the update
      const failed = await new Promise((r) => require('child_process').execFile('git', ['pull', '--ff-only', `https://github.com/${GITHUB}.git`, BRANCH],
        { cwd: appRoot, windowsHide: true, timeout: 180000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (e) => r(e)));
      if (failed) throw plain('This folder belongs to Git, and it has changes that are not on GitHub yet. Commit those and pull there');
    } else {
      const mine = await ownWork(u);
      const stamp = new Date(), two = (n) => String(n).padStart(2, '0');
      const backup = path.join(appRoot, '_backup_before_update', `${stamp.getFullYear()}-${two(stamp.getMonth() + 1)}-${two(stamp.getDate())} ${two(stamp.getHours())}.${two(stamp.getMinutes())}.${two(stamp.getSeconds())}`);
      if (mine.length) {
        const response = await showDialog({
          type: 'warning', title: 'Update', message: 'You have changes that are not on GitHub yet.',
          detail: `The update replaces ${mine.length === 1 ? 'this file' : 'these files'}:\n${mine.slice(0, 12).join('\n')}${mine.length > 12 ? `\nand ${mine.length - 12} more` : ''}\n\nTo keep your changes, cancel and upload them first. A copy also goes to the folder _backup_before_update.`,
          buttons: ['Update Anyway', 'Cancel'], defaultId: 1, cancelId: 1,
        });
        if (response !== 0) return { ok: false, reason: 'Not updated. Your changes are still here' };
      }
      const list = u.missing.map((f) => ({ ...f, at: placeOf(f.name) }));
      let next = 0, got = 0;
      await Promise.all(Array.from({ length: 5 }, async () => {
        while (next < list.length) { const f = list[next++]; f.data = await download(u.last.sha, f); tell(++got * 0.95); }
      }));
      const pkg = list.find((f) => f.name === 'package.json');
      const more = !!pkg && fs.existsSync(pkg.at) && needs(fs.readFileSync(pkg.at)) !== needs(pkg.data);
      for (const f of list) if (fs.existsSync(f.at)) {
        const to = path.join(backup, f.name);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(f.at, to);
        f.had = to;
      }
      const put = [];
      try { for (const f of list) { put.push(f); putFile(f.at, f.data); } } catch (e) {
        for (const f of put) try { if (f.had) putFile(f.at, fs.readFileSync(f.had)); else fs.rmSync(f.at, { force: true }); } catch (_) {}
        throw plain('Could not write the new files: ' + e.message + '. Nothing was changed');
      }
      if (more) await showDialog({ type: 'info', title: 'Update', message: 'One more step for this update', detail: 'Close Raku after it restarts, then type this in the terminal:\n\nnpm.cmd install', buttons: ['OK'] });
    }
    if (!newer.installed) remember(u.last.sha);
    done = true;
    tell(u.missing.length);
    setTimeout(() => { // the page has saved everything by now
      appDirty = editorsOpen = false;
      if (!newer.installed) app.relaunch({ args: [appRoot, ...process.argv.slice(2)] });
      else app.relaunch(process.env.PORTABLE_EXECUTABLE_FILE ? { execPath: process.env.PORTABLE_EXECUTABLE_FILE } : {});
      app.quit();
    }, 700);
    return { ok: true, updated: true };
  } catch (err) {
    return say(err);
  } finally { if (!done) setTimeout(() => { updating = false; }, 1500); }
});
ipcMain.handle('app:askSave', async () => showDialog({
  type: 'question', title: 'Update', message: 'Save your project first?', detail: 'Raku restarts to finish the update.',
  buttons: ['Save', 'Don’t Save', 'Cancel'], defaultId: 0, cancelId: 2,
}));
// moved-aside files from the last update are free now
app.whenReady().then(() => setTimeout(() => {
  for (const dir of ['native', 'src', 'src/vendor', 'src/assets', 'src/plugins']) try {
    for (const f of fs.readdirSync(path.join(appRoot, dir))) if (/\.old\d{13}$/.test(f)) fs.unlinkSync(path.join(appRoot, dir, f));
  } catch (_) {}
}, 5000));

ipcMain.handle('app:openExternal', async (_e, url) => {
  if (!/^https:\/\//i.test(String(url))) return { ok: false };
  const { shell } = require('electron');
  await shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('app:openProjectsFolder', async () => {
  const { shell } = require('electron');
  const dir = projectsDir();
  fs.mkdirSync(dir, { recursive: true });
  await shell.openPath(dir);
  return { ok: true };
});

// ---------- CPU / RAM readout (subtle corner counter, Settings toggle) ----------
let perfLastCpu = process.cpuUsage(), perfLastTime = process.hrtime.bigint();
ipcMain.handle('perf:stats', () => {
  const now = process.hrtime.bigint();
  const cu = process.cpuUsage();
  let pct = 0;
  const dt = Number(now - perfLastTime) / 1e9;
  if (dt > 0) {
    const du = (cu.user - perfLastCpu.user) / 1e6;
    const ds = (cu.system - perfLastCpu.system) / 1e6;
    pct = ((du + ds) / dt) * 100;
  }
  perfLastCpu = cu; perfLastTime = now;
  const mem = process.memoryUsage();
  return { ok: true, cpu: Math.max(0, Math.min(100, Math.round(pct))), ram: Math.round(mem.rss / 1048576) };
});

// app version (single source of truth: package.json)
ipcMain.handle('app:version', () => ({ ok: true, version: APP_VERSION }));


// ---------- project:new (stub — the renderer resets its own state locally) ----------
ipcMain.handle('project:new', async () => ({ ok: true }));

// ---------- autosave (saved like any project, always to the same hidden file) ----------
ipcMain.handle('project:recoverAutosave', async () => {
  try {
    const dirs = [
      path.join(app.getPath('documents'), PROJECT_DIR_NAME),
      path.join(app.getPath('documents'), LEGACY_DIR_NAME),
    ];
    const files = dirs.flatMap((dir) => [EXT, OLD_EXT].map((ext) => path.join(dir, '.autosave' + ext))).filter((p) => fs.existsSync(p));
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); // the newest one
    for (const p of files) try { return { ok: true, data: await readProject(p), path: p }; } catch (_) {}
    return { ok: false };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- audio export ----------
ipcMain.on('app:dirty', (_e, d) => { appDirty = !!d; });
ipcMain.on('app:request-close', () => { win.close(); });

const fsp = fs.promises;

// ---------- drum kits: a folder of sounds, sorted by its subfolders ----------
const KIT_FILE = /\.(wav|mp3|ogg|flac|m4a|aac|aiff?)$/i;
const KIT_MAX = 5000;
async function scanKit(root) {
  const groups = new Map();
  let total = 0;
  const walk = async (dir, trail) => {
    const items = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const it of items) {
      if (it.name.startsWith('.') || it.name === '__MACOSX' || total >= KIT_MAX) continue;
      const p = path.join(dir, it.name);
      if (it.isDirectory()) { if (trail.length < 6) await walk(p, [...trail, it.name]).catch(() => {}); } // no access: skip it
      else if (it.isFile() && KIT_FILE.test(it.name)) {
        const key = trail.join('\n');
        if (!groups.has(key)) groups.set(key, { trail, files: [] });
        groups.get(key).files.push({ name: it.name.replace(/\.[^.]+$/, ''), path: p });
        total++;
      }
    }
  };
  await walk(root, []);
  const list = [...groups.values()];
  // unzipping often makes a folder in a folder: leave out what they all share
  while (list.length && list.every((g) => g.trail.length && g.trail[0] === list[0].trail[0]) && (list.length > 1 || list[0].trail.length)) list.forEach((g) => { g.trail = g.trail.slice(1); });
  const order = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  for (const g of list) { g.name = g.trail.join(' / '); delete g.trail; g.files.sort(order); }
  return { name: path.basename(root), path: root, total, groups: list.sort(order) };
}
ipcMain.handle('kit:pick', answer(async () => {
  const res = await dialog.showOpenDialog(win, { title: 'Choose a Drum Kit Folder', properties: ['openDirectory', 'multiSelections'] });
  return { kits: res.canceled ? [] : await Promise.all(res.filePaths.map(scanKit)) };
}));
ipcMain.handle('kit:scan', answer(async (dir) => ({ kit: await scanKit(String(dir)) })));
ipcMain.handle('kit:read', answer(async (file) => {
  if (!KIT_FILE.test(String(file))) throw new Error('not a sound file');
  return { data: await fs.promises.readFile(String(file)) };
}));

// ---------- plugin scanner (plugin-scan.js) ----------
const { scanPlugins } = require('./plugin-scan.js');
const isFolder = (p) => fsp.stat(p).then((s) => s.isDirectory(), () => false);
let pluginScan = null;
ipcMain.handle('vst:scan', async (_e, folders) => {
  try {
    pluginScan?.stop();
    const scanned = [], missing = [];
    for (const d of Array.isArray(folders) ? folders : []) if (typeof d === 'string' && d) (await isFolder(d) ? scanned : missing).push(d);
    if (!scanned.length) return { ok: false, error: missing.length ? 'the folder is not there anymore' : 'add a folder first' };
    const mine = pluginScan = scanPlugins(scanned, (p) => win?.webContents.send('vst:progress', p), path.join(app.getPath('userData'), 'plugin-files.json'));
    const res = await mine.done;
    if (pluginScan === mine) pluginScan = null;
    return { ok: true, ...res, scanned, missing };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('vst:stop', () => { pluginScan?.stop(); });
// a folder typed in by hand
ipcMain.handle('vst:folder', async (_e, dir) => {
  const p = String(dir || '').trim().replace(/^"(.*)"$/, '$1');
  return path.isAbsolute(p) && await isFolder(p) ? path.resolve(p) : null;
});
ipcMain.handle('vst:pickFolders', async () => {
  const usual = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Common Files', 'VST3'); // where most plugins are
  const res = await dialog.showOpenDialog(win, { title: 'Choose a Plugin Folder', properties: ['openDirectory', 'multiSelections'], ...(await isFolder(usual) ? { defaultPath: usual } : {}) });
  return res.canceled ? [] : res.filePaths;
});

ipcMain.handle('vst:available', async () => ({
  ok: !!rtEngine,
  error: rtEngine ? undefined : (rtEngineError || vstNativeError || 'audio engine not found'),
}));

ipcMain.handle('audio:import', async (_e, { many } = {}) => {
  try {
    const res = await dialog.showOpenDialog(win, {
      title: many ? 'Add Audio' : 'Import Audio',
      filters: [
        { name: 'Audio', extensions: ['wav', 'mp3', 'ogg', 'flac', 'm4a', 'aac', 'aiff', 'aif'] },
        { name: 'All Files', extensions: ['*'] },
      ],
      properties: many ? ['openFile', 'multiSelections'] : ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    const files = res.filePaths.map((p) => ({ data: fs.readFileSync(p), name: path.basename(p, path.extname(p)), ext: path.extname(p).slice(1).toLowerCase() }));
    return { ok: true, files };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('export:pick', async (_e, { name, ext, dir }) => {
  try {
    ext = ['wav', 'mp3', 'flac', 'm4a'].includes(ext) ? ext : 'wav';
    const fallback = path.join(app.getPath('documents'), 'LocalDAW Exports');
    const base = (dir && typeof dir === 'string') ? dir : fallback;
    fs.mkdirSync(base, { recursive: true });
    const res = await dialog.showSaveDialog(win, {
      title: 'Export Audio',
      defaultPath: path.join(base, sanitize(name) + '.' + ext),
      filters: [{ name: ext.toUpperCase() + ' Audio', extensions: [ext] }]
    });
    if (res.canceled || !res.filePath) return { ok: false };
    let p = res.filePath;
    if (!p.toLowerCase().endsWith('.' + ext)) p += '.' + ext;
    return { ok: true, path: p };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('export:write', async (_e, { path: p, buffer }) => {
  try {
    fs.writeFileSync(p, Buffer.from(buffer));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('export:reveal', async (_e, p) => {
  const { shell } = require('electron');
  shell.showItemInFolder(p);
});

// ---------- MIDI import / export ----------
ipcMain.handle('midi:pickOpen', async (_e) => {
  try {
    const res = await dialog.showOpenDialog(win, {
      title: 'Import MIDI',
      defaultPath: app.getPath('documents'),
      filters: [{ name: 'MIDI File', extensions: ['mid', 'midi'] }, { name: 'All Files', extensions: ['*'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    const p = res.filePaths[0];
    const data = fs.readFileSync(p);
    return { ok: true, path: p, name: path.basename(p, path.extname(p)), data: Array.from(data) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('midi:pickSave', async (_e, { name }) => {
  try {
    const dir = path.join(app.getPath('documents'), 'LocalDAW Exports');
    fs.mkdirSync(dir, { recursive: true });
    const res = await dialog.showSaveDialog(win, {
      title: 'Export MIDI',
      defaultPath: path.join(dir, sanitize(name) + '.mid'),
      filters: [{ name: 'MIDI File', extensions: ['mid'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false };
    let p = res.filePath;
    if (!p.toLowerCase().endsWith('.mid')) p += '.mid';
    return { ok: true, path: p };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('midi:write', async (_e, { path: p, buffer }) => {
  try {
    fs.writeFileSync(p, Buffer.from(buffer));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});