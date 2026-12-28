// ===== LocalDAW renderer =====
// All UI renders from this state object. When the real audio engine lands,
// it plugs in here — the DOM never becomes the source of truth.
console.log('RAKU-RENDERER-START');

const BEATS_PER_BAR = 4;
const TOTAL_BARS = 1000;
const TOTAL_BEATS = TOTAL_BARS * BEATS_PER_BAR;
const ROW_H = 46;      // keep in sync with --row-h in styles.css

const TRACK_COLORS = [
  { clip: '#7d9c5a', wave: '#4a5c36' },
  { clip: '#4f9a9a', wave: '#2f5c5c' },
  { clip: '#c2954f', wave: '#74592f' },
  { clip: '#a86f9e', wave: '#64425e' },
  { clip: '#5f8fc9', wave: '#39567a' },
  { clip: '#c46a5a', wave: '#754036' },
  // new ones go at the end: projects remember a color by its place in this list
  { clip: '#c47f52', wave: '#764c31' },
  { clip: '#b3a65a', wave: '#6b6336' },
  { clip: '#5a9c78', wave: '#365d48' },
  { clip: '#7278c4', wave: '#444876' },
  { clip: '#9070bd', wave: '#564371' },
  { clip: '#c26c88', wave: '#744152' },
];
const COLOR_ORDER = [5, 6, 2, 7, 0, 8, 1, 4, 9, 10, 3, 11]; // how the menu shows them: red to pink

// a track's color, or null if none has been chosen
const trackColor = (t) => t.color == null ? null : TRACK_COLORS[t.color];

// projects saved before the loop started at bar 1 still hold the old spot
const loopFrom = (d) => (d.loopRange && !(!d.loop && d.loopRange.start === 32 && d.loopRange.end === 96) ? d.loopRange : { start: 0, end: 4 * BEATS_PER_BAR });
const state = {
  totalBeats: TOTAL_BEATS,
  projectName: 'Untitled Project',
  dirty: false,
  bpm: 120,
  playing: false,
  recording: false,
  metronome: false,
  loop: false,
  loopRange: { start: 0, end: 4 * BEATS_PER_BAR }, // the first 4 bars
  snap: '1/4',
  playheadBeat: 0,
  pxPerBeat: 28,
  masterVolume: 1,
  masterFx: [],
  collab: false,       // true while other people are in the project
  library: [],         // ids of every sound in the project, in the order they were added
  selectedTrack: 0,
  selectedClip: null,
  tracks: [
    { name: 'Drums', gen: 'drums', color: 0, volume: 0.8, pan: 0, muted: false, soloed: false, armed: false, clips: [
      { name: 'Beat', start: 0, len: 16, seed: 11 },
      { name: 'Beat', start: 16, len: 16, seed: 11 },
      { name: 'Fill', start: 32, len: 4, seed: 42 },
    ]},
    { name: 'Bass', gen: 'bass', color: 1, volume: 0.7, pan: 0, muted: false, soloed: false, armed: false, clips: [
      { name: 'Sub line', start: 0, len: 32, seed: 23 },
    ]},
    { name: 'Keys', gen: 'keys', color: 3, volume: 0.6, pan: -8, muted: false, soloed: false, armed: false, clips: [
      { name: 'Chords', start: 4, len: 28, seed: 57 },
    ]},
    { name: 'Lead', gen: 'lead', color: 4, volume: 0.65, pan: 12, muted: false, soloed: false, armed: false, clips: [
      { name: 'Hook', start: 16, len: 16, seed: 88 },
      { name: 'Hook var', start: 40, len: 12, seed: 91 },
    ]},
  ],
};

const $ = (id) => document.getElementById(id);
const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');

// ---------- helpers ----------
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function beatToPx(beat) { return beat * state.pxPerBeat; }

const SNAP_UNITS = { 'Bar': 4, '1/4': 1, '1/8': 0.5, '1/16': 0.25, 'Off': 0 };
// read a color from the :root list in styles.css
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// blank cards that fill the space after the real tracks (decoration only)
function emptySlots(className, count) {
  const wrap = document.createElement('div');
  wrap.className = 'empty-slots';
  wrap.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < count; i++) {
    const d = document.createElement('div');
    d.className = className;
    wrap.appendChild(d);
  }
  return wrap;
}
function snapBeats(beat) {
  const u = SNAP_UNITS[state.snap];
  if (!u) return beat;
  return Math.max(0, Math.round(beat / u) * u);
}

function stripRuntime(track) {
  const { _meterFill, ...clean } = track; // (left over in older projects)
  return { ...clean, clips: track.clips.map((c) => ({ ...c })) };
}
// Each plugin's full settings (as the plugin itself saves them), by slot. Kept
// out of the undo history because they can be large.
const fxStates = new Map();
const allSlots = () => [...state.tracks.map((t) => t.fx), ...state.tracks.map((t) => t.pad?.chans), state.masterFx].flatMap((fx) => (Array.isArray(fx) ? fx : [])).filter((f) => f && f.uid);
// tell the native engine to drop a plugin we no longer use, freeing its RAM
async function unloadFx(uid) {
  try { await window.localdaw.rtFxUnload(uid); } catch (e) { /* unload is best-effort */ }
  fxStates.delete(uid);
  engine.dropFx?.(uid); // forget the slot's instance id so it can be reloaded later
}
// ask every running plugin for its current settings (before saving / exporting)
async function captureFxStates() {
  await Promise.all(allSlots().map(async (f) => {
    // a plugin that hangs must not hold up saving: give it 4 seconds
    const r = await Promise.race([window.localdaw.rtFxState(f.uid), new Promise((res) => setTimeout(() => res({ ok: false }), 4000))]);
    if (r.ok && r.state) { fxStates.set(f.uid, r.state); delete f.params; }
  }));
}
let lostSounds = {}; // { id: { ext, name } }: files that were gone when the project was opened. Kept in it, in case they come back
function serialize(name = state.projectName) {
  // everything in the library → { id: { ext, name } }
  const samples = {};
  for (const id of projectSounds()) {
    const st = sampleStore.get(id);
    samples[id] = { ext: st.ext, name: st.name };
  }
  for (const c of state.tracks.flatMap((t) => [...t.clips, ...(t.pad?.chans || [])])) if (c.sample && !samples[c.sample] && lostSounds[c.sample]) samples[c.sample] = lostSounds[c.sample];
  return JSON.stringify({
    app: 'Raku Studio', version: 1, name,
    bpm: state.bpm, snap: state.snap, loop: state.loop, loopRange: state.loopRange,
    master: state.masterVolume, masterFx: state.masterFx,
    fxStates: Object.fromEntries(allSlots().filter((f) => fxStates.has(f.uid)).map((f) => [f.uid, fxStates.get(f.uid)])),
    samples, thumb: makeThumb(), tracks: state.tracks.map(stripRuntime),
  }, (_k, v) => (v && v.rpath ? { ...v, path: v.path || v.rpath, rpath: undefined } : v)); // a plugin only the other person has
}

// tiny arrangement snapshot stored inside the project file — art for the
// startup screen's project rows (a few KB, drawn from state, not pixels)
function makeThumb() {
  const W = 240, H = 44;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#141414'; g.fillRect(0, 0, W, H);
  const total = Math.max(64, engine.contentBeats());
  const n = Math.max(1, songRows().length);
  const rh = Math.max(3, Math.floor(H / n));
  songRows().map((i) => state.tracks[i]).forEach((t, i) => {
    const cc = trackColor(t);
    if (cc) g.fillStyle = cc.clip;
    for (const cl of t.clips) {
      const x = (cl.start / total) * W;
      g.fillRect(x, i * rh + 0.5, Math.max(2, (cl.len / total) * W - 1), rh - 1.5);
    }
  });
  return c.toDataURL('image/png');
}
let edits = 0; // goes up with every change
function markDirty() {
  if (window.collab?.guest) return engine.invalidateFx?.(); // someone else's project: theirs to save
  edits++;
  state.dirty = true; renderProjectTitle();
  window.localdaw.setDirty?.(true);
  engine.invalidateFx?.(); // next play re-bounces with plugins
}
function markClean() {
  state.dirty = false; renderProjectTitle();
  window.localdaw.setDirty?.(false);
}

// ---------- undo / redo ----------
const undoStack = [];
const redoStack = [];
function takeSnapshot() {
  return JSON.stringify({
    tracks: state.tracks.map(stripRuntime), masterFx: state.masterFx, master: state.masterVolume, library: state.library,
    selectedTrack: state.selectedTrack, selectedClip: state.selectedClip, bpm: state.bpm, rl: window.collab?.mark(),
  });
}
function pushUndo(snapshot = takeSnapshot(), label) {
  undoStack.push({ json: snapshot, time: Date.now(), label });
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
  markDirty();
}
function applySnapshot(json) {
  const snap = window.collab ? window.collab.rebase(JSON.parse(json)) : JSON.parse(json); // keeps what the other person did
  state.tracks = snap.tracks;
  state.masterFx = snap.masterFx || [];
  state.library = snap.library || [];
  if (snap.bpm && snap.bpm !== state.bpm) { state.bpm = snap.bpm; showBpm(); updateTimeDisplay(); engine.setBpm(state.bpm); }
  if (snap.master !== undefined) { state.masterVolume = snap.master; engine.setMasterVolume(snap.master); }
  state.selectedTrack = Math.min(snap.selectedTrack, Math.max(0, snap.tracks.length - 1));
  state.selectedClip = snap.selectedClip;
  picked.clear(); autoPick = { row: state.tracks[state.selectedTrack], point: null };
  dropOrphans();
  updateTimeDisplay();
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  refreshChainPanel();
  refreshPad();
}
function undo() {
  if (!undoStack.length) return flashStatus('Nothing to undo');
  redoStack.push(takeSnapshot());
  const entry = undoStack.pop();
  applySnapshot(typeof entry === 'string' ? entry : entry.json);
  flashStatus('Undo' + (entry && typeof entry === 'object' && entry.label ? ': ' + entry.label : ''));
}
function redo() {
  if (!redoStack.length) return flashStatus('Nothing to redo');
  const entry = redoStack.pop();
  const json = typeof entry === 'string' ? entry : entry.json;
  undoStack.push({ json: takeSnapshot(), time: Date.now(), label: 'Redo' });
  if (undoStack.length > 100) undoStack.shift();
  markDirty();
  applySnapshot(json);
  flashStatus('Redo');
}
function undoHistory() {
  closePopup();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal';
  const h = document.createElement('h2');
  h.textContent = 'Undo History';
  modal.appendChild(h);
  const list = document.createElement('div');
  list.className = 'undo-list';
  let any = false;
  undoStack.forEach((entry, i) => {
    any = true;
    const ago = Math.round((Date.now() - entry.time) / 1000);
    const when = ago < 60 ? `${ago}s ago` : `${Math.floor(ago / 60)}m ago`;
    const label = entry.label || 'Change';
    let color = '';
    try {
      const snap = JSON.parse(typeof entry === 'string' ? entry : entry.json);
      const st = snap.tracks?.[snap.selectedTrack ?? 0];
      if (st?.color != null) color = TRACK_COLORS[st.color]?.clip || '';
    } catch (e) {}
    const row = document.createElement('div');
    row.className = 'undo-row';
    row.style.cursor = 'pointer';
    const chip = document.createElement('span');
    chip.className = 'undo-chip';
    chip.style.background = color;
    const desc = document.createElement('span');
    desc.className = 'undo-desc';
    desc.textContent = label;
    const whenEl = document.createElement('span');
    whenEl.className = 'undo-when';
    whenEl.textContent = when;
    row.append(chip, desc, whenEl);
    row.addEventListener('click', () => {
      const target = undoStack[i];
      const after = undoStack.splice(i + 1);
      redoStack.unshift(...after.reverse());
      undoStack.length = i;
      applySnapshot(typeof target === 'string' ? target : target.json);
      closeModal(overlay);
      flashStatus('Restored: ' + (target && typeof target === 'object' && target.label ? target.label : 'Change'));
    });
    list.appendChild(row);
  });
  if (!any) {
    const empty = document.createElement('div');
    empty.style.padding = '12px';
    empty.textContent = 'Nothing to undo yet.';
    list.appendChild(empty);
  }
  const hint = document.createElement('div');
  hint.className = 'modal-hint';
  hint.textContent = 'Click a step to go back to it. Everything after it becomes redo.';
  modal.appendChild(list);
  modal.appendChild(hint);
  overlay.appendChild(modal);
  overlay.addEventListener('click', () => closeModal(overlay));
  document.body.appendChild(overlay);
}

// ===================================================================
//  Timeline view
//  One loop (frame) drives everything that moves: playback, zooming,
//  scrolling, dragging, meters. It sleeps when nothing changes.
//  Horizontal position lives in the scroller; grid, ruler and
//  waveforms are painted for the visible part only, so 1,000 bars cost
//  no more than 10.
// ===================================================================
const wrapEl = $('timeline-wrapper');
const view = { w: 0, h: 0, zoom: null, glides: new Map(), raf: 0, last: 0, painted: '', clips: [], lanes: [] };
const PX_PER_BEAT_MAX = 240;
// zoomed all the way out, the whole song fills the window exactly
const minPpb = () => Math.max(0.05, view.w / TOTAL_BEATS);
const clampPpb = (v) => Math.min(PX_PER_BEAT_MAX, Math.max(minPpb(), v));
const maxScroll = () => Math.max(0, TOTAL_BEATS * state.pxPerBeat - view.w);

function invalidate() { if (!view.raf) view.raf = requestAnimationFrame(frame); }
function frame(now) {
  view.raf = 0;
  const dt = Math.min(50, now - view.last || 16);
  view.last = now;
  let again = stepZoom(dt);
  again = stepGlides(dt) || again;
  if (scrub) { stepScrub(dt); again = true; }
  if (drag?.moved) { stepDrag(dt); again = true; }
  if (stroke) { stepStroke(dt); again = true; }
  if (state.playing) { stepPlayback(); again = true; }
  again = stepPads() || again;
  if (recSession) paintTake();
  if (recWin) paintRecWindow();
  again = stepMeters(dt) || again;
  again = stepEq(dt) || again;
  again = paint() || again;
  window.collab?.frame();
  if (again) invalidate();
}
// how far to move this frame for a smooth approach, whatever the frame rate
const ease = (dt, ms) => (REDUCED_MOTION.matches ? 1 : 1 - Math.exp(-dt / ms));

new ResizeObserver(() => {
  const w = wrapEl.clientWidth, h = wrapEl.clientHeight;
  if (!w || (w === view.w && h === view.h)) return;
  view.w = w; view.h = h; view.painted = '';
  setPpb(clampPpb(state.pxPerBeat));
}).observe(wrapEl);

// ---------- zoom ----------
function setPpb(v) {
  state.pxPerBeat = v;
  const tl = $('timeline');
  tl.style.width = Math.max(view.w, TOTAL_BEATS * v) + 'px';
  invalidate();
}
// clips are placed as a share of the song, so zooming never has to touch them one by one
const share = (beats) => beats / TOTAL_BEATS * 100 + '%';
// zoom to `target`, keeping the beat under `px` (from the left edge) where it is
function zoomTo(target, px = view.w / 2) {
  const z = view.zoom;
  view.glides.delete('x');
  view.zoom = z && z.px === px ? { ...z, target: clampPpb(target) }
    : { target: clampPpb(target), px, beat: (wrapEl.scrollLeft + px) / state.pxPerBeat };
  followPaused = state.playing;
  invalidate();
}
const zoom = (direction) => zoomTo((view.zoom?.target ?? state.pxPerBeat) * (direction > 0 ? 1.4 : 1 / 1.4));
function stepZoom(dt) {
  const z = view.zoom;
  if (!z) return false;
  const from = Math.log(state.pxPerBeat), to = Math.log(z.target);
  const done = Math.abs(to - from) < 0.002;
  setPpb(done ? z.target : Math.exp(from + (to - from) * ease(dt, 65)));
  wrapEl.scrollLeft = z.beat * state.pxPerBeat - z.px;
  if (done) view.zoom = null;
  return !done;
}

// ---------- smooth scrolling ----------
// key: 'x' (timeline), 'y' (tracks) or 'mix' (mixer)
const SCROLLERS = {
  x: { el: wrapEl, prop: 'scrollLeft' }, y: { el: wrapEl, prop: 'scrollTop' }, mix: { el: $('mixer-channels'), prop: 'scrollLeft' },
};
const scrollLimit = ({ el, prop }) => (prop === 'scrollTop' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth);
function glideTo(key, to) {
  const s = SCROLLERS[key];
  view.glides.set(key, { at: view.glides.get(key)?.at ?? s.el[s.prop], to: Math.max(0, Math.min(scrollLimit(s), to)) });
  invalidate();
}
const glideBy = (key, d) => glideTo(key, (view.glides.get(key)?.to ?? SCROLLERS[key].el[SCROLLERS[key].prop]) + d);
function stepGlides(dt) {
  for (const [key, g] of view.glides) {
    const { el, prop } = SCROLLERS[key];
    g.at += (g.to - g.at) * ease(dt, 70);
    if (Math.abs(g.to - g.at) < 0.6) { g.at = g.to; view.glides.delete(key); }
    el[prop] = g.at;
  }
  return view.glides.size > 0;
}
const wheelPx = (e, d) => d * (e.deltaMode === 1 ? 33 : 1);
// over the timeline: wheel = along the song, Ctrl = zoom at the mouse, Shift = tracks
function onTimelineWheel(e) {
  e.preventDefault();
  if (e.ctrlKey) {
    const px = e.clientX - wrapEl.getBoundingClientRect().left;
    zoomTo((view.zoom?.target ?? state.pxPerBeat) * Math.exp(-wheelPx(e, e.deltaY) * 0.0026), px);
    return;
  }
  wakeScrollbar();
  if (e.shiftKey) return glideBy('y', wheelPx(e, e.deltaY || e.deltaX));
  followPaused = state.playing;
  view.zoom = null;
  glideBy('x', wheelPx(e, Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY));
}
wrapEl.addEventListener('wheel', onTimelineWheel, { passive: false });
$('ruler-wrapper').addEventListener('wheel', onTimelineWheel, { passive: false });
$('track-headers').addEventListener('wheel', (e) => glideBy('y', wheelPx(e, e.deltaY)), { passive: true });
$('mixer').addEventListener('wheel', (e) => glideBy('mix', wheelPx(e, e.deltaY || e.deltaX)), { passive: true });
wrapEl.addEventListener('scroll', () => {
  $('track-headers').scrollTop = wrapEl.scrollTop; // cards stay lined up with their rows
  invalidate();
}, { passive: true });

// ---------- scrollbar (always there, reaches both ends) ----------
const bar = { el: $('hscroll'), thumb: $('hscroll-thumb'), grab: null, timer: 0 };
function wakeScrollbar() {
  bar.el.classList.add('awake');
  clearTimeout(bar.timer);
  bar.timer = setTimeout(() => bar.el.classList.remove('awake'), 900);
}
function barMetrics() {
  const track = bar.el.clientWidth;
  const size = Math.max(44, Math.min(track, track * view.w / (TOTAL_BEATS * state.pxPerBeat)));
  return { track, size, room: Math.max(0, track - size) };
}
bar.el.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const { size, room } = barMetrics();
  const x = e.clientX - bar.el.getBoundingClientRect().left;
  const at = room ? (wrapEl.scrollLeft / (maxScroll() || 1)) * room : 0;
  view.zoom = null;
  followPaused = state.playing;
  if (x >= at && x <= at + size) { bar.grab = x - at; view.glides.delete('x'); } else {
    bar.grab = size / 2;
    if (room) glideTo('x', ((x - size / 2) / room) * maxScroll());
  }
  bar.el.classList.add('grabbed');
  bar.el.setPointerCapture(e.pointerId);
});
// (window-wide, so a drag keeps working when the mouse leaves the bar)
addEventListener('pointermove', (e) => {
  if (bar.grab === null) return;
  const { room } = barMetrics();
  if (!room) return;
  view.glides.delete('x');
  wrapEl.scrollLeft = ((e.clientX - bar.el.getBoundingClientRect().left - bar.grab) / room) * maxScroll();
  invalidate();
});
for (const t of ['pointerup', 'pointercancel']) addEventListener(t, () => { bar.grab = null; bar.el.classList.remove('grabbed'); });

// ---------- painting ----------
function fitCanvas(c, w, h) {
  const dpr = devicePixelRatio || 1;
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; c.style.width = w + 'px'; c.style.height = h + 'px'; }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}
const crisp = (x) => Math.round(x * (devicePixelRatio || 1)) / (devicePixelRatio || 1);
const doubled = (unit, min) => { let n = 1; while (unit * n < min) n *= 2; return n; }; // 1, 2, 4, 8 … until it fits

function renderRuler() { view.painted = ''; invalidate(); }
function paint() {
  if (!view.w) return false;
  const x = wrapEl.scrollLeft, ppb = state.pxPerBeat;
  const sig = [x, ppb, view.w, view.h, devicePixelRatio, state.loop && state.loopRange.start, state.loop && state.loopRange.end].join('|');
  if (sig !== view.painted) {
    view.painted = sig;
    paintGrid(x, ppb);
    paintRuler(x, ppb);
    const { size, room } = barMetrics();
    bar.thumb.style.width = size + 'px';
    bar.thumb.style.transform = `translateX(${(maxScroll() ? x / maxScroll() : 0) * room}px)`;
    wakeScrollbar();
  }
  // playhead
  const px = beatToPx(state.playheadBeat) - x;
  const seen = px >= -1 && px <= view.w;
  for (const el of [$('playhead'), $('playhead-marker')]) {
    el.style.transform = `translateX(${px}px)`;
    el.style.visibility = seen ? 'visible' : 'hidden';
  }
  paintLanes(x, ppb);
  paintRides();
  return paintClips(x, ppb);
}
function paintGrid(x, ppb) {
  const g = fitCanvas($('grid'), view.w, view.h);
  const line = 1 / (devicePixelRatio || 1) * Math.max(1, Math.round(devicePixelRatio || 1));
  const draw = (stepBeats, color, skip) => {
    g.fillStyle = color;
    for (let i = Math.floor(x / ppb / stepBeats); i * stepBeats * ppb - x <= view.w; i++) {
      if (i < 0 || (skip && i % skip === 0)) continue;
      g.fillRect(crisp(i * stepBeats * ppb - x), 0, line, view.h);
    }
  };
  if (ppb >= 72) draw(0.25, cssVar('--grid-sub'), 4);
  if (ppb >= 10) draw(1, cssVar('--grid-beat'), BEATS_PER_BAR);
  draw(BEATS_PER_BAR * doubled(BEATS_PER_BAR * ppb, 14), cssVar('--grid-bar'));
}
function paintRuler(x, ppb) {
  const h = $('ruler-wrapper').clientHeight;
  const g = fitCanvas($('ruler'), view.w, h);
  const barPx = BEATS_PER_BAR * ppb;
  const step = doubled(barPx, 36);
  g.font = '9px Arial, sans-serif';
  g.textBaseline = 'top';
  for (let i = Math.floor(x / barPx / step) * step; i * barPx - x <= view.w && i < TOTAL_BARS; i += step) {
    const at = crisp(i * barPx - x);
    g.fillStyle = cssVar('--divider');
    g.fillRect(at, 0, 1, h);
    g.fillStyle = cssVar('--text-dim');
    g.fillText(String(i + 1), at + 5, 5);
    if (ppb >= 10) for (let b = 1; b < BEATS_PER_BAR; b++) g.fillRect(crisp(at + b * ppb), h - 3, 1, 3);
  }
  const brace = $('loop-brace');
  brace.style.display = state.loop ? 'block' : 'none';
  if (state.loop) {
    brace.style.left = beatToPx(state.loopRange.start) - x + 'px';
    brace.style.width = beatToPx(state.loopRange.end - state.loopRange.start) + 'px';
  }
}

// ---------- waveforms ----------
// Each clip's canvas covers just the part on screen (plus a margin). While
// zooming it stretches along, and is redrawn as fast as the frame allows.
const MARGIN = 260;
function paintClips(x, ppb) {
  const t0 = performance.now(), top = wrapEl.scrollTop;
  let pending = false;
  for (const v of view.clips) {
    const { clip } = v;
    const left = clip.start * ppb - x, width = clip.len * ppb;
    const rowTop = v.t * ROW_H - top;
    if (left > view.w || left + width < 0 || rowTop > view.h || rowTop < -ROW_H) continue;
    const a = Math.max(0, -left), b = Math.min(width, view.w - left);
    if (b - a < 0.5) continue; // sub-pixel clip: nothing to paint
    const pad = clip.pad ? state.tracks[v.t]?.pad : null;
    const key = `${pad ? 'p' + pad.bars + '.' + (padRevs.get(pad.id) || 0) + '.' + (clip.phase || 0) : clip.sample || 's' + clip.seed}|${clip.offsetSec || 0}|${clip.stretch || 1}|${clip.len}|${clip.gain ?? 1}|${clip.fadeIn || 0}|${clip.fadeOut || 0}|${songTempo().id}|${v.color}|${devicePixelRatio}`;
    const d = v.drawn;
    if (d && d.key === key && d.ppb === ppb && d.a <= a + 0.5 && d.b >= b - 0.5) continue;
    if (d && d.key === key && performance.now() - t0 > 6) { pending = true; continue; } // out of time: next frame
    const from = Math.max(0, a - MARGIN), to = Math.min(width, b + MARGIN);
    drawClip(v, from, to, ppb);
    v.drawn = { key, ppb, a: from, b: to };
  }
  return pending;
}
function drawClip(v, from, to, ppb) {
  const { clip, canvas } = v;
  const w = Math.max(1, to - from), h = ROW_H - 6;
  const g = fitCanvas(canvas, w, h);
  canvas.style.left = from / ppb / clip.len * 100 + '%';
  canvas.style.width = w / ppb / clip.len * 100 + '%';
  g.fillStyle = TRACK_COLORS[v.color]?.wave || TRACK_COLORS[0]?.wave || '#4a5c36';
  const pad = clip.pad ? state.tracks[v.t]?.pad : null;
  if (pad) return drawPadClip(g, pad, clip, from, to, ppb, h);
  const mid = h / 2, amp = h / 2 - 3;
  const shape = (beat) => {
    let k = clip.gain ?? 1;
    if (clip.fadeIn && beat < clip.fadeIn) k *= beat / clip.fadeIn;
    if (clip.fadeOut && clip.len - beat < clip.fadeOut) k *= Math.max(0, (clip.len - beat) / clip.fadeOut);
    return k;
  };
  const wave = clip.sample ? engine.getWave(clip.sample) : null;
  if (!clip.sample) return drawPattern(g, clip, from, to, ppb, mid, amp);
  if (!wave) return;
  const T = songTempo(), scale = wave.rate / (clip.stretch || 1);
  const perPx = T.between(0, 1) * scale / ppb; // samples per pixel, if the tempo stays the same
  const spot = (px) => (T.flat ? start + (from + px) * perPx : start + T.between(clip.start, clip.start + (from + px) / ppb) * scale);
  const start = (clip.offsetSec || 0) * wave.rate / (clip.stretch || 1);
  const n = Math.ceil(w), lo = new Float32Array(n + 1), hi = new Float32Array(n + 1);
  let count = 0;
  for (let i = 0; i <= n; i++) {
    const s = spot(i);
    if (s >= wave.length) break;
    wave.range(s, T.flat ? s + perPx : spot(i + 1), lo, hi, i);
    const k = shape((from + i) / ppb);
    lo[i] = Math.max(-1, lo[i] * k); hi[i] = Math.min(1, hi[i] * k);
    count = i + 1;
  }
  g.beginPath();
  for (let i = 0; i < count; i++) g.lineTo(i, mid - hi[i] * amp - 0.5);
  for (let i = count - 1; i >= 0; i--) g.lineTo(i, mid - lo[i] * amp + 0.5);
  g.fill();
}
// built-in instruments have no recording to show: a steady pattern stands in
function drawPattern(g, clip, from, to, ppb, mid, amp) {
  const rand = mulberry32(clip.seed || 1), PER = 8;
  const n = Math.ceil(clip.len * PER);
  const vals = clip._pattern?.length === n ? clip._pattern : null;
  let list = vals;
  if (!list) {
    let env = rand() * 0.7 + 0.3;
    list = Float32Array.from({ length: n }, () => { if (rand() < 0.12) env = rand() * 0.75 + 0.25; return env * (0.55 + rand() * 0.45); });
    Object.defineProperty(clip, '_pattern', { value: list, writable: true, configurable: true, enumerable: false });
  }
  const step = doubled(ppb / PER, 3), px = (ppb / PER) * step;
  for (let i = Math.floor(from / px); i * px < to; i++) {
    let m = 0;
    for (let k = i * step; k < (i + 1) * step && k < n; k++) m = Math.max(m, list[k]);
    if (m) g.fillRect(i * px - from, mid - m * amp, px * 0.7, m * amp * 2);
  }
}

// ---------- clips on the timeline ----------
let knownClips = new WeakSet();
function renderTimeline() {
  const tl = $('timeline');
  const fresh = [];
  view.clips = [];
  view.lanes = [];
  const rows = state.tracks.map((track, ti) => {
    const row = document.createElement('div');
    row.className = 't-row';
    row.dataset.track = ti;
    if (track.auto) {
      const canvas = document.createElement('canvas');
      row.classList.add('auto-row');
      row.appendChild(canvas);
      view.lanes.push({ canvas, track, t: ti, hot: -1 });
      return row;
    }
    track.clips.forEach((clip, ci) => {
      const el = document.createElement('div');
      el.className = 'clip';
      el.style.left = share(clip.start);
      el.style.width = share(clip.len);
      const cc = trackColor(track);
      el.style.backgroundColor = cc?.clip || TRACK_COLORS[0]?.clip || '#7d9c5a';
      el.dataset.t = ti; el.dataset.c = ci;
      const canvas = document.createElement('canvas');
      const name = document.createElement('div');
      name.className = 'clip-name';
      name.textContent = clip.pad ? track.name : clip.name;
      const l = document.createElement('div'), r = document.createElement('div');
      l.className = 'clip-edge l'; r.className = 'clip-edge r';
      el.append(canvas, name, l, r);
      row.appendChild(el);
      if (!knownClips.has(clip)) { knownClips.add(clip); fresh.push(el); }
      view.clips.push({ el, canvas, clip, t: ti, color: track.color, drawn: null });
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault(); e.stopPropagation();
      selectTrack(ti);
      showTrackContextMenu(e.clientX, e.clientY, ti);
    });
    return row;
  });
  tl.replaceChildren(...rows);
  if (recSession) placeTake();
  refreshLibrary(); // how often each sound is used
  if (fresh.length <= 3) fresh.forEach((el) => el.classList.add('enter')); // new or pasted, not a whole project
  if (view.w) setPpb(clampPpb(state.pxPerBeat));
  syncTrackUi();
  window.collab?.drawn();
  invalidate();
}

// ---------- one place that shows track state ----------
// Card, mixer strip and row always agree, and change in place so they can fade.
function syncTrackUi() {
  const cards = document.querySelectorAll('#track-headers .track-header:not(.empty)');
  const strips = document.querySelectorAll('#mixer-channels .strip:not(.empty)');
  const rows = $('timeline').children;
  const anySolo = state.tracks.some((t) => t.soloed);
  state.tracks.forEach((t, i) => {
    const sel = i === state.selectedTrack;
    const off = t.muted || (anySolo && !t.soloed && !t.auto);
    for (const el of [cards[i], strips[i], rows[i]]) {
      if (!el) continue;
      el.classList.toggle('selected', sel);
      el.classList.toggle('off', off);
      el.querySelector('.mute-btn')?.classList.toggle('muted', !!t.muted);
      el.querySelector('.solo-btn')?.classList.toggle('soloed', !!t.soloed);
    }
    const dot = cards[i]?.querySelector('.track-dot');
    if (dot) { dot.setAttribute('aria-pressed', String(!t.muted)); dot.title = t.auto ? (t.muted ? 'Turn automation on' : 'Turn automation off') : t.muted ? 'Turn track on' : 'Turn track off'; }
    cards[i]?.querySelector('.arm-btn')?.classList.toggle('armed', !!t.armed);
  });
  if (!state.selectedClip) picked.clear();
  const chosen = new Set(pickedClips().map((x) => x.clip));
  syncMic();
  for (const v of view.clips) v.el.classList.toggle('selected', chosen.has(v.clip));
}
function selectTrack(ti) { state.selectedTrack = ti; state.selectedClip = null; syncTrackUi(); }
function toggleMute(t) {
  pushUndo();
  const fits = t.auto?.k === 'bpm' && tempoFits();
  t.muted = !t.muted;
  if (fits) tempoDone(fits);
  syncTrackUi(); engine.setTrackParams(); invalidate();
}
function toggleSolo(t) { if (t.auto) return; pushUndo(); t.soloed = !t.soloed; syncTrackUi(); engine.setTrackParams(); }

// ---------- track headers ----------
function renderTrackHeaders() {
  const panel = $('track-headers');
  panel.innerHTML = '';
  state.tracks.forEach((track, ti) => {
    if (track.auto) return panel.appendChild(autoCard(track, ti));
    const el = document.createElement('div');
    el.className = 'track-header' + (track.frozen ? ' frozen' : '');
    el.dataset.track = ti;
    const cc = trackColor(track);
    if (cc) el.style.setProperty('--c', cc.clip);
    const title = document.createElement('div');
    title.className = 'track-title-row';
    const dot = document.createElement('button');
    dot.type = 'button'; dot.className = 'track-dot';
    dot.setAttribute('aria-label', track.name + ' on / off');
    dot.addEventListener('click', (e) => { e.stopPropagation(); toggleMute(track); });
    const name = document.createElement('div');
    name.className = 'track-name';
    name.textContent = track.name;
    name.title = track.name + ' — double-click to rename';
    title.append(dot, name);
    if (track.pad) { name.insertAdjacentHTML('afterbegin', PAD_ICON); name.title = track.name + ' — click to open, double-click to rename'; el.classList.add('is-pad'); }

    name.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startTrackRename(el, name, ti);
    });

    const controls = document.createElement('div');
    controls.className = 'track-controls';
    const mute = document.createElement('button');
    mute.className = 'ms-btn mute-btn';
    mute.textContent = 'M'; mute.title = 'Mute (M)';
    mute.addEventListener('click', (e) => { e.stopPropagation(); toggleMute(track); });
    const solo = document.createElement('button');
    solo.className = 'ms-btn solo-btn';
    solo.textContent = 'S'; solo.title = 'Solo (S)';
    solo.addEventListener('click', (e) => { e.stopPropagation(); toggleSolo(track); });
    const arm = document.createElement('button');
    arm.className = 'ms-btn arm-btn' + (track.armed ? ' armed' : '');
    arm.title = 'Record on this track';
    arm.setAttribute('aria-label', 'Record on ' + track.name);
    arm.setAttribute('aria-pressed', String(!!track.armed));
    arm.addEventListener('click', (e) => {
      e.stopPropagation();
      setArmed(track, !track.armed);
    });
    const freezeBtn = document.createElement('button');
    freezeBtn.className = 'ms-btn freeze-btn' + (track.frozen ? ' frozen' : '');
    freezeBtn.textContent = 'F';
    freezeBtn.title = track.frozen ? 'Unfreeze Track' : 'Freeze Track';
    freezeBtn.addEventListener('click', (e) => { e.stopPropagation(); if (track.frozen) unfreezeTrack(ti); else freezeTrack(ti); });
    const vol = document.createElement('div');
    vol.className = 'mini-slider vol';
    vol.style.setProperty('--pos', volToPos(track.level ?? 1) * 100 + '%');
    vol.title = 'Track volume, before the plugins' + DRAG_HINT;
    const showLevel = () => vol.style.setProperty('--pos', volToPos(state.tracks[ti].level ?? 1) * 100 + '%');
    const auto = { k: 'level', of: () => state.tracks[ti], place: (v) => vol.style.setProperty('--pos', v * 100 + '%'), show: showLevel };
    attachDrag(vol, { axis: 'x', travel: () => vol.clientWidth, auto, ...volumeControl(
      () => ({ get volume() { return state.tracks[ti].level ?? 1; }, set volume(v) { state.tracks[ti].level = v; } }),
      showLevel, 1) });
    vol.addEventListener('click', (e) => e.stopPropagation());
    controls.append(mute, solo, freezeBtn, arm, vol);

    const mic = document.createElement('div');
    mic.className = 'mic-line'; // what the microphone hears, while the track is armed
    el.append(title, controls, mic);
    el.addEventListener('click', () => { selectTrack(ti); if (track.pad) openPad(ti); });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault(); e.stopPropagation();
      selectTrack(ti);
      showTrackContextMenu(e.clientX, e.clientY, ti);
    });
    panel.appendChild(el);
  });
  panel.appendChild(emptySlots('track-header empty', 40));
  panel.scrollTop = wrapEl.scrollTop;
  markOpenPad();
  syncTrackUi();
  paintRides();
  updateStats();
  window.collab?.drawn();
}

// prime / un-prime a track for recording (toggled in place so it can fade)
function setArmed(track, on) {
  if (on && window.collab?.taken(track)) return;
  track.armed = on;
  const btn = document.querySelectorAll('#track-headers .arm-btn')[state.tracks.indexOf(track)];
  if (btn) { btn.classList.toggle('armed', on); btn.setAttribute('aria-pressed', String(on)); }
  syncMic();
  if (hearSelf) engine.setTrackParams();
  if (!on) leaveTake(track);
}

function startTrackRename(headerEl, nameEl, ti) {
  const input = document.createElement('input');
  input.value = state.tracks[ti].name;
  nameEl.replaceChildren(input);
  input.focus(); input.select();
  let done = false;
  const commit = (save) => {
    if (done) return; done = true;
    if (save && input.value.trim() && input.value !== state.tracks[ti].name) {
      pushUndo();
      state.tracks[ti].name = input.value.trim();
    }
    renderTrackHeaders();
    renderMixer();
    if (state.tracks[ti]?.pad) { renderTimeline(); refreshPad(); } // its clips carry the name
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commit(true);
    if (e.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
}

// ---------- mixer ----------
// Decibels count up from silence: 0 dB = off, 58 = the original sound, 70 =
// four times as loud. One dB on the fader is one real dB. The travel is
// curved like a studio fader, so there is more room for fine moves on top.
const DB_TOP = 70;
const FADER_MAX = 1.25 * Math.pow(10, 10 / 20); // engine volume at the top of the fader
const volToDb = (v) => (v <= 0 ? 0 : Math.max(0, DB_TOP + 20 * Math.log10(v / FADER_MAX)));
const dbToVol = (db) => (db <= 0 ? 0 : FADER_MAX * Math.pow(10, (Math.min(db, DB_TOP) - DB_TOP) / 20));
const volToPos = (v) => Math.pow(volToDb(v) / DB_TOP, 2);                      // 0..1 of the fader's travel
const posToVol = (p) => dbToVol(Math.round(DB_TOP * Math.sqrt(Math.max(0, Math.min(1, p))) * 10) / 10);
const fmtDb = (v) => volToDb(v).toFixed(1) + ' dB';

function renderMixer() {
  const wrap = $('mixer-channels');
  const keepScroll = wrap.scrollLeft;
  wrap.innerHTML = '';
  state.tracks.forEach((track, ti) => {
    const strip = document.createElement('div');
    strip.className = track.auto ? 'strip is-auto' : 'strip' + (track.frozen ? ' frozen' : ''); // (those stay out of sight)
    strip.dataset.track = ti;
    strip.title = track.name + ' — click to select, double-click name to rename';
    const cc = trackColor(track);
    if (cc) strip.style.setProperty('--c', cc.clip);

    // meter
    const meter = document.createElement('div');
    meter.className = 'meter';
    for (const side of ['left', 'right']) {
      const fill = document.createElement('div');
      fill.className = 'meter-fill ' + side;
      meter.append(fill);
    }

    // vertical fader
    const fader = document.createElement('div');
    fader.className = 'fader';
    const faderTrack = document.createElement('div');
    faderTrack.className = 'fader-track';
    const thumb = document.createElement('div');
    thumb.className = 'fader-thumb';
    faderTrack.append(thumb);
    fader.appendChild(faderTrack);
    const setThumb = () => { thumb.style.bottom = volToPos(state.tracks[ti].volume) * 100 + '%'; };
    thumb.style.bottom = volToPos(track.volume) * 100 + '%';

    // pan mini-slider
    const pan = document.createElement('div');
    pan.className = 'pan-strip';
    const panTrack = document.createElement('div');
    panTrack.className = 'pan-track';
    const panThumb = document.createElement('div');
    panThumb.className = 'pan-thumb';
    panTrack.append(panThumb);
    pan.appendChild(panTrack);
    const setPanThumb = () => { const track = state.tracks[ti]; panThumb.style.left = (50 + (track.pan || 0)) + '%'; };
    setPanThumb();

    // M / S buttons
    const btns = document.createElement('div');
    btns.className = 'strip-btns';
    const mBtn = document.createElement('button');
    mBtn.className = 'ms-btn mute-btn';
    mBtn.textContent = 'M';
    const sBtn = document.createElement('button');
    sBtn.className = 'ms-btn solo-btn';
    sBtn.textContent = 'S';
    const fBtn = document.createElement('button');
    fBtn.className = 'ms-btn freeze-btn' + (track.frozen ? ' frozen' : '');
    fBtn.textContent = 'F';
    fBtn.title = track.frozen ? 'Unfreeze Track' : 'Freeze Track';
    fBtn.addEventListener('click', () => { if (track.frozen) unfreezeTrack(ti); else freezeTrack(ti); });
    btns.append(mBtn, sBtn, fBtn);

    // plugin chain — the + opens this track's chain window
    if (!Array.isArray(track.fx)) track.fx = [];
    const fxBtn = chainButton(track.name, track.fx, { type: 'track', track });

    // name — double-click to rename, reflects everywhere
    const label = document.createElement('div');
    label.className = 'strip-label';
    label.textContent = track.name;
    label.title = track.name;
    label.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startTrackRename(null, label, ti);
    });

    // click strip (not controls) → select this track everywhere
    strip.addEventListener('click', (e) => {
      if (e.target === mBtn || e.target === sBtn || e.target === fBtn || e.target.closest('.fader') || e.target.closest('.pan-strip')) return;
      selectTrack(ti);
    });
    strip.addEventListener('contextmenu', (e) => {
      e.preventDefault(); e.stopPropagation();
      selectTrack(ti);
      showTrackContextMenu(e.clientX, e.clientY, ti);
    });

    fader.title = 'Mixer volume, after the plugins' + DRAG_HINT;
    panTrack.title = 'Pan' + DRAG_HINT;
    attachDrag(fader, { axis: 'y', travel: () => fader.firstChild.clientHeight, auto: { k: 'vol', of: () => state.tracks[ti], place: (v) => { thumb.style.bottom = v * 100 + '%'; }, show: setThumb }, ...volumeControl(() => state.tracks[ti], setThumb, 0.8) });
    attachDrag(panTrack, {
      axis: 'x', travel: () => panTrack.clientWidth,
      auto: { k: 'pan', of: () => state.tracks[ti], place: (v) => { panThumb.style.left = v * 100 + '%'; }, show: setPanThumb },
      get: () => ((state.tracks[ti].pan || 0) + 50) / 100,
      set: (p) => {
        const v = Math.round(p * 200 - 100) / 2;        // whole percents
        state.tracks[ti].pan = Math.abs(v) < 2.5 ? 0 : v; // the middle is easy to find
        setPanThumb(); queueTrackParams();
      },
      text: () => panText(state.tracks[ti].pan),
      reset: 0.5,
      type: {
        hint: 'Example: 30 L, 30 R or C', value: () => panText(state.tracks[ti].pan),
        apply: (s) => {
          const n = parseFloat((s.match(/-?\d+([.,]\d+)?/) || [])[0]?.replace(',', '.'));
          const v = /^\s*(c|0*$)/i.test(s) ? 0 : (/l/i.test(s) ? -Math.abs(n) : /r/i.test(s) ? Math.abs(n) : n);
          if (!isFinite(v)) return false;
          state.tracks[ti].pan = Math.max(-100, Math.min(100, v)) / 2;
          setPanThumb(); queueTrackParams();
        },
      },
    });

    mBtn.addEventListener('click', () => toggleMute(track));
    sBtn.addEventListener('click', () => toggleSolo(track));

    strip.append(meter, fader, pan, btns, fxBtn, label);
    wrap.appendChild(strip);
  });
  wrap.appendChild(emptySlots('strip empty', 60));
  wrap.scrollLeft = keepScroll;
  syncTrackUi();
  renderMasterStrip();
  paintRides();
}

// ---------- plugin chains ----------
// Every track and the master own a chain: a list of plugins the sound runs
// through from top to bottom. The + on a mixer card opens the chain window:
// the chain on the left, all installed plugins on the right.
// Each slot has its own live instance in the native engine, so the same plugin
// can be added many times with different settings.
const MAX_CHAIN = 50;
const newSlotId = () => 'f' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

// open / remove / reorder animations share this one helper
function animate(el, frames, ms, easing = 'cubic-bezier(0.2, 0.8, 0.2, 1)') {
  if (REDUCED_MOTION.matches) return Promise.resolve();
  return el.animate(frames, { duration: ms, easing }).finished.catch(() => {});
}

function chainButton(name, fx, target) {
  const btn = document.createElement('button');
  btn.className = 'chain-btn';
  btn.type = 'button';
  btn.title = `${name} plugins` + (fx.length ? ` (${fx.length})` : '');
  btn.setAttribute('aria-label', btn.title);
  btn.textContent = '+';
  if (fx.length) {
    const n = document.createElement('span');
    n.className = 'chain-count';
    n.textContent = fx.length;
    btn.appendChild(n);
  }
  if (chainWin && sameTarget(chainWin.target, target)) btn.classList.add('open');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (chainWin && sameTarget(chainWin.target, target)) closeChain();
    else openChain(btn, target);
  });
  return btn;
}

let chainWin = null; // { el, target, listEl, pickEl, searchEl }

function sameTarget(a, b) {
  if (a.type !== b.type) return false;
  return a.type === 'master' || a.track === b.track;
}
function chainOf(target) {
  if (target.type === 'master') return state.masterFx;
  if (!Array.isArray(target.track.fx)) target.track.fx = [];
  return target.track.fx;
}
// call after any change to a chain: redraws the mixer count and the sound
function chainChanged() {
  markDirty();
  renderMixer();
  engine.setTrackParams();
}

function closeChain() {
  if (!chainWin) return;
  const { el } = chainWin;
  chainWin = null;
  document.querySelectorAll('.chain-btn.open').forEach((b) => b.classList.remove('open'));
  fadeOut(el);
}

// Windows opened from the mixer sit right above it, near what was clicked, so
// every strip stays in view and within reach.
function popAbove(el, anchor, other) {
  const a = anchor.getBoundingClientRect(), w = el.offsetWidth, room = innerWidth - w - 12;
  let left = Math.max(12, Math.min(a.left - 12, room));
  const o = other?.getBoundingClientRect();
  if (o && left < o.right + 8 && left + w > o.left - 8) { // two open at once: side by side
    if (o.right + 8 <= room) left = o.right + 8; else if (o.left - 8 - w >= 12) left = o.left - 8 - w;
  }
  const mixerBottom = innerHeight - $('mixer').getBoundingClientRect().top + 8;
  const nw = clampPos(left, mixerBottom, w, el.offsetHeight);
  el.style.left = nw.left + 'px';
  el.style.bottom = nw.bottom + 'px';
  el.style.transformOrigin = `${Math.max(0, Math.min(w, a.left + a.width / 2 - left))}px 100%`;
}

// a single row that slides left and right: with the wheel or by dragging it
function slideRow(row) {
  const edges = () => {
    row.classList.toggle('more-left', row.scrollLeft > 2);
    row.classList.toggle('more-right', row.scrollLeft < row.scrollWidth - row.clientWidth - 2);
  };
  row.addEventListener('scroll', edges, { passive: true });
  requestAnimationFrame(edges);
  row.addEventListener('wheel', (e) => { e.preventDefault(); row.scrollLeft += wheelPx(e, e.deltaY || e.deltaX) * 0.6; }, { passive: false });
  let from = null, slid = false;
  row.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    from = { x: e.clientX, left: row.scrollLeft }; slid = false;
    const move = (ev) => {
      if (!slid && Math.abs(ev.clientX - from.x) < 5) return;
      slid = true;
      row.scrollLeft = from.left - (ev.clientX - from.x);
    };
    const end = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); };
    addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end);
  });
  row.addEventListener('click', (e) => { if (slid) { e.stopPropagation(); slid = false; } }, true); // letting go is not a click
}

function openChain(anchor, target) {
  closeChain(); closePopup();
  if (target.track) target.idx = state.tracks.indexOf(target.track);
  const name = target.type === 'master' ? 'Master' : target.track.name;
  const el = document.createElement('div');
  el.className = 'chain-win';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', name + ' plugin chain');
  el.innerHTML = `
    <div class="chain-side">
      <div class="chain-head"><span class="chain-title"></span><span class="chain-total"></span></div>
      <div class="chain-list"></div>
    </div>
    <div class="chain-side chain-pick">
      <div class="chain-head">
        <input class="chain-search" type="text" placeholder="Search plugins" spellcheck="false" aria-label="Search plugins" />
        <button class="chain-close" type="button" title="Close (Esc)" aria-label="Close">
          <svg width="10" height="10" viewBox="0 0 10 10"><path d="M1 1l8 8M9 1L1 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="pick-filter" role="group" aria-label="Show"></div>
      <div class="chain-plugins"></div>
    </div>
    <div class="chain-note" hidden></div>`;
  el.querySelector('.chain-title').textContent = name;
  document.body.appendChild(el);
  chainWin = {
    el, target,
    listEl: el.querySelector('.chain-list'),
    pickEl: el.querySelector('.chain-plugins'),
    searchEl: el.querySelector('.chain-search'),
  };
  const win = chainWin;
  anchor.classList.add('open');

  popAbove(el, anchor, eqWin?.el);

  renderChainList();
  el.querySelector('.chain-close').addEventListener('click', closeChain);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeChain(); }
  });
  win.searchEl.addEventListener('input', renderChainPicker);
  win.searchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') win.pickEl.querySelector('.pick-section.open .chain-plugin')?.click();
  });
  win.searchEl.focus({ preventScroll: true });

  win.kind = 'All';
  el.querySelector('.pick-filter').append(...['All', ...KINDS].map((k) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = k;
    b.addEventListener('click', () => { win.kind = k; renderChainPicker(); b.scrollIntoView({ block: 'nearest', inline: 'center', behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' }); });
    return b;
  }));
  slideRow(el.querySelector('.pick-filter'));
  renderChainPicker();

  // drag by the head, resize from the corner, double-click head to recenter
  const chainResize = document.createElement('div');
  chainResize.className = 'resize-handle';
  el.appendChild(chainResize);
  makeDraggable(el, el.querySelector('.chain-head'));
  makeResizable(el, chainResize, { minW: 400, minH: 220, maxW: 900, maxH: 800 });

  engine.pluginsReady().then((ok) => {
    if (ok || chainWin !== win) return;
    const note = el.querySelector('.chain-note');
    note.textContent = 'The audio engine is missing, so plugins are saved but not heard.';
    note.hidden = false;
  });
}

// click outside closes it (the + buttons handle themselves)
document.addEventListener('pointerdown', (e) => {
  if (chainWin && !chainWin.el.contains(e.target) && !e.target.closest('#mixer, .type-box, .menu-popup, .eq-win')) closeChain();
});

// undo / redo while the window is open
function refreshChainPanel() {
  if (!chainWin) return;
  const t = chainWin.target;
  if (t.type === 'track') {
    t.track = state.tracks[t.idx];
    if (!t.track) return closeChain();
  }
  renderChainList();
  renderMixer();
}

// ---------- what a plugin does ----------
// Worked out from its name, so nothing has to be loaded. Right-clicking a
// plugin in the list corrects a wrong guess. [kind, extra search words, names]
const KINDS = ['Equalization', 'Effects', 'Distortion', 'Compression', 'Vocals', 'Instruments'];
const KIND_RULES = [
  ['Equalization', 'eq equalizer filter', /\beq\b|eq\d|[a-z]eq\b|equali[sz]|pro-?q\b|pultec|maag|kirchhoff|slick ?eq|\bnova\b|soothe|gullfoss|smooth ?operator|passeq|sonible smart:?eq|tilt|bax\b|trackspacer|spectral balance|\bspiff\b|carve/i],
  ['Compression', 'compressor limiter dynamics gate', /compress|comp\b|comp\d|limit|\bott\b|dynamic|multiband|maximi[sz]|\bgate\b|expander|transient|de-?es|\b1176|\bla-?[23]a?\b|\bcl-?1b|pro-?(c|l|g|mb|ds)\b|\bl[123]\b|\br-?vox\b|\bcla-?(2a|3a|76)|\bssl.*bus|leveler|leveling|\bclipper\b|kickstart|lfo ?tool|shaperbox|volumeshaper|kotelnikov|\bfg-|vmr/i],
  ['Distortion', 'saturation overdrive', /distort|satura|overdrive|fuzz|\bdrive\b|decapitator|trash|camelcrusher|crush|\bamp\b|amplitube|guitar rig|neural dsp|archetype|bias|tape|\btube|warm|radiator|devil-?loc|saturn|thermal|redux|bitcrush|clip\b|clipper|rc-?20|sausage|exciter|\bharmonics?\b/i],
  ['Effects', 'reverb', /verb|\broom\b|\bhall\b|valhalla|plate|shimmer|blackhole|supermassive|\bpro-?r\b|raum|crystalline|spaces?\b|altiverb|seventh heaven|ambien|convol/i],
  ['Effects', 'delay echo', /delay|echo|timeless|\bdub\b|h-delay|replika|tessera/i],
  ['Effects', 'chorus flanger phaser modulation', /chorus|flang|phas(er|is)|ensemble|vibrato|tremol|modulat|microshift|dimension|\bpan(ner|man)?\b|widen|\bwider\b|stereo|imager|doubler/i],
  ['Effects', 'glitch stutter multi', /effect|[a-z]fx\b|glitch|stutter|gross ?beat|effectrix|portal|movement|infiltrator|half-?time|looperator|\bfx\b|multipass|snap ?heap|turnado|granul|vinyl|pitch ?shift|frequency ?shift|ring ?mod|resonator|reverser|transform/i],
  ['Vocals', 'autotune tuning pitch correction voice', /auto-?tune|auto-?key|avox|vocal|\bvox\b|voice|vocod|melodyne|nectar|waves ?tune|little ?alter|harmony|throat|choir|breath|de-?ess|clarity ?vx|alterboy|graillon|soundsoap|metatune|\brevoice|mutator|articulator|aspire|sybil|duo\b.*(evo|avox)|\bwarm\b.*avox/i],
  ['Instruments', 'synth sampler keys drums bass', /synth|\bserum\b|\bmassive\b|sylenth|omnisphere|nexus|kontakt|\bvital\b|\bspire\b|\bdiva\b|\bace\b|zebra|hive\b|repro|surge xt$|phase ?plant|pigments|analog ?lab|\batoms\b|avenger|electra|purity|piano|keyscape|trilian|\b808\b|sublab|drum|\bbass\b|battery|reaktor|\bfm8\b|absynth|monark|arcade|labs\b|sampler|sforzando|triton|\bm1\b|jup-?8|juno|\bmini ?v|prophet|organ|guitar\b(?! rig)|strings|orchestr|rhodes|tyrell|podolski|dexed|helm\b|tal-?(noise|u-no)|stylus|xpand|ezkeys|ezdrummer|superior/i],
];
const ownKinds = () => { try { return JSON.parse(localStorage.getItem('raku.vst.kinds') || '{}'); } catch (e) { return {}; } };
const kindCache = new Map(); // name → { kinds, words }
function guessKinds(name) {
  let k = kindCache.get(name);
  if (!k) {
    const plain = name.replace(/_/g, ' ').replace(/\s*\(?(x64|64 ?bit|vst3?)\)?$/i, '').replace(/\s+(mono|stereo)(\s*(\/|to|->)\s*(mono|stereo))?$/i, '');
    const hits = KIND_RULES.filter(([, , names]) => names.test(plain));
    k = { kinds: [...new Set(hits.map(([kind]) => kind))], words: hits.map(([, words]) => words).join(' ') };
    kindCache.set(name, k);
  }
  return k;
}
const kindsOf = (p) => ownKinds()[p.path] || p.kinds || guessKinds(p.name).kinds;
const wordsOf = (p) => p.words || guessKinds(p.name).words;

// Raku's own plugins, in src/plugins. They come with the app, nothing to install or scan.
const STOCK_PLUGINS = [
  { name: 'RakuTune', path: 'stock:RakuTune', type: 'Raku', kinds: ['Vocals'], words: 'autotune auto-tune tuning pitch correction voice key' },
  { name: 'VisualEQ', path: 'stock:VisualEQ', type: 'Raku', kinds: ['Equalization'], words: 'eq equalizer high pass low pass highpass lowpass filter spectrum visual' },
];
const isStockFile = (p) => STOCK_PLUGINS.some((s) => p.path.split(/[\\/]/).pop().toLowerCase() === s.name.toLowerCase() + '.vst3');
const pickOpen = { stock: true, third: true };

function renderChainPicker() {
  const win = chainWin;
  if (!win) return;
  const q = win.searchEl.value.trim().toLowerCase();
  const all = savedPlugins().filter((p) => p.arch === 'x64' && !isStockFile(p));
  const match = (p) => {
    const kinds = kindsOf(p);
    return (win.kind === 'All' || kinds.includes(win.kind)) &&
      (!q || p.name.toLowerCase().includes(q) || kinds.some((k) => k.toLowerCase().startsWith(q)) || (q.length > 1 && wordsOf(p).includes(q)));
  };
  win.el.querySelectorAll('.pick-filter button').forEach((b) => { b.classList.toggle('on', b.textContent === win.kind); b.setAttribute('aria-pressed', String(b.textContent === win.kind)); });
  win.pickEl.replaceChildren(
    pickSection('stock', 'Stock', STOCK_PLUGINS.filter(match), STOCK_PLUGINS.length ? 'Nothing matches.' : 'None yet. Plugins made for Raku will show up here.'),
    pickSection('third', 'Third Party', all.filter(match), all.length ? 'Nothing matches.' : null));
}
function pickSection(key, title, plugins, emptyText) {
  const box = document.createElement('div');
  box.className = 'pick-section';
  const head = document.createElement('button');
  head.type = 'button'; head.className = 'pick-head';
  head.innerHTML = '<svg width="8" height="8" viewBox="0 0 8 8"><path d="M2 1l3.5 3L2 7" fill="none" stroke="currentColor" stroke-width="1.4"/></svg><span></span><small></small>';
  head.querySelector('span').textContent = title;
  head.querySelector('small').textContent = plugins.length;
  const body = document.createElement('div'), inner = document.createElement('div');
  body.className = 'pick-body';
  body.appendChild(inner);
  const show = () => { box.classList.toggle('open', pickOpen[key]); head.setAttribute('aria-expanded', String(pickOpen[key])); body.inert = !pickOpen[key]; };
  head.addEventListener('click', () => { pickOpen[key] = !pickOpen[key]; show(); });
  show();
  if (!plugins.length) {
    const d = document.createElement('div');
    d.className = 'chain-empty';
    d.textContent = emptyText || 'Your plugins are not loaded yet. Scan for them once and they stay here.';
    inner.appendChild(d);
    if (!emptyText) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn pick-scan'; b.textContent = 'Browse Plugins';
      b.addEventListener('click', () => { closeChain(); showVstBrowser(); });
      inner.appendChild(b);
    }
  }
  for (const p of plugins) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chain-plugin';
    b.title = `${kindsOf(p).join(', ') || 'Not sorted yet'}. Right-click to change\n${p.path.startsWith('stock:') ? 'Comes with Raku' : p.path}`;
    b.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const now = kindsOf(p);
      popup(e.clientX, e.clientY, KINDS.map((k) => ({
        label: (now.includes(k) ? '✓ ' : '') + k,
        fn: () => {
          const mine = ownKinds();
          mine[p.path] = now.includes(k) ? now.filter((x) => x !== k) : [...now, k];
          localStorage.setItem('raku.vst.kinds', JSON.stringify(mine));
          const keep = win.pickEl.scrollTop;
          if (chainWin === win) { renderChainPicker(); win.pickEl.scrollTop = keep; }
        },
      })));
    });
    const nm = document.createElement('span');
    nm.textContent = p.name;
    const kind = document.createElement('small');
    kind.textContent = p.type;
    b.append(nm, kind);
    b.addEventListener('click', () => addToChain(p));
    inner.appendChild(b);
  }
  box.append(head, body);
  return box;
}

function addToChain(p) {
  const win = chainWin;
  const fx = chainOf(win.target);
  if (fx.length >= MAX_CHAIN) {
    animate(win.el.querySelector('.chain-total'),
      [{ transform: 'none' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'none' }], 220);
    return flashStatus(`A chain holds up to ${MAX_CHAIN} plugins`);
  }
  pushUndo();
  const slot = { uid: newSlotId(), path: p.path, name: p.name, enabled: true };
  fx.push(slot);
  chainChanged();
  renderChainList();
  const row = win.listEl.lastElementChild;
  win.listEl.scrollTo({ top: win.listEl.scrollHeight, behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
  animate(row, [
    { opacity: 0, transform: 'translateX(24px)', height: '0px', marginBottom: '0px' },
    { opacity: 1, transform: 'none', height: row.offsetHeight + 'px', marginBottom: '4px' },
  ], 240);
}

function renderChainList() {
  const win = chainWin;
  if (!win) return;
  const fx = chainOf(win.target);
  win.el.querySelector('.chain-total').textContent = `${fx.length} / ${MAX_CHAIN}`;
  win.listEl.replaceChildren();
  if (!fx.length) {
    const d = document.createElement('div');
    d.className = 'chain-empty';
    d.textContent = 'No plugins yet. Pick one on the right to add it.';
    win.listEl.appendChild(d);
    return;
  }
  fx.forEach((f, i) => win.listEl.appendChild(chainRow(f, i)));
  paintRides();
}

// the same plugin again, right below, set the way this one is now
async function duplicatePlugin(f) {
  const win = chainWin, fx = win && chainOf(win.target);
  if (!fx?.includes(f)) return;
  if (fx.length >= MAX_CHAIN) return flashStatus(`A chain holds up to ${MAX_CHAIN} plugins`);
  const r = f.uid && f.path ? await Promise.race([window.localdaw.rtFxState(f.uid), new Promise((res) => setTimeout(() => res({ ok: false }), 4000))]) : { ok: false };
  const at = fx.indexOf(f);
  if (at < 0) return;
  const copy = { ...f, uid: newSlotId() };
  delete copy.ord;
  const settings = (r.ok && r.state) || fxStates.get(f.uid);
  if (settings) { fxStates.set(copy.uid, settings); if (r.ok && r.state) delete copy.params; }
  pushUndo();
  fx.splice(at + 1, 0, copy);
  chainChanged();
  if (chainWin !== win) return;
  const keep = win.listEl.scrollTop;
  renderChainList();
  win.listEl.scrollTop = keep;
  const row = win.listEl.children[at + 1];
  row.scrollIntoView({ block: 'nearest' });
  animate(row, [
    { opacity: 0, transform: 'translateY(-10px)', height: '0px', marginBottom: '0px' },
    { opacity: 1, transform: 'none', height: row.offsetHeight + 'px', marginBottom: '4px' },
  ], 200);
}

function chainRow(f, i) {
  const row = document.createElement('div');
  row.className = 'chain-row' + (f.enabled === false ? ' off' : '');
  row._slot = f;

  const num = document.createElement('span');
  num.className = 'chain-num';
  num.textContent = i + 1;
  row.title = 'Drag up or down to change the order. The sound goes through the top one first';

  const led = document.createElement('button');
  led.type = 'button'; led.className = 'chain-led';
  const ledText = () => {
    led.title = f.enabled === false ? 'Turn on' : 'Turn off';
    led.setAttribute('aria-label', `${led.title} ${f.name}`);
  };
  ledText();
  led.addEventListener('click', () => {
    pushUndo();
    f.enabled = f.enabled === false;
    row.classList.toggle('off', !f.enabled); // toggled in place so it fades
    ledText();
    chainChanged();
  });

  const name = document.createElement('button');
  name.type = 'button'; name.className = 'chain-name';
  name.textContent = f.name;
  name.title = 'Open ' + f.name;
  name.addEventListener('click', () => openFxUi(f));

  const del = document.createElement('button');
  del.type = 'button'; del.className = 'chain-del';
  del.title = 'Remove'; del.setAttribute('aria-label', 'Remove ' + f.name);
  del.innerHTML = '<svg width="8" height="8" viewBox="0 0 10 10"><path d="M1 1l8 8M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  del.addEventListener('click', async () => {
    if (row._gone) return;
    row._gone = true;
    const fx = chainOf(chainWin.target);
    pushUndo();
    fx.splice(fx.indexOf(f), 1);
    window.localdaw.rtFxEditorClose(f.uid);
    await unloadFx(f.uid);
    if (dropOrphans()) { renderTrackHeaders(); renderTimeline(); engine.refreshEvents(); }
    chainChanged();
    const win = chainWin;
    win.el.querySelector('.chain-total').textContent = `${fx.length} / ${MAX_CHAIN}`;
    row.style.pointerEvents = 'none';
    await animate(row, [
      { opacity: 1, transform: 'none', height: row.offsetHeight + 'px', marginBottom: '4px' },
      { opacity: 0, transform: 'translateX(-24px)', height: '0px', marginBottom: '0px' },
    ], 190);
    row.remove();
    if (!fx.length) { if (chainWin === win) renderChainList(); return; }
    win.listEl.querySelectorAll('.chain-num').forEach((n, k) => { n.textContent = k + 1; });
  });

  const dial = document.createElement('button');
  dial.type = 'button'; dial.className = 'chain-mix knob';
  const showMix = () => {
    dial.style.setProperty('--at', f.mix ?? 1);
    dial.setAttribute('aria-label', `${f.name} mix ${mixText(f)}`);
  };
  const setMix = (v) => { f.mix = Math.round(v * 100) / 100; showMix(); queueTrackParams(); };
  dial.title = 'Mix: how much of the plugin you hear' + DRAG_HINT;
  showMix();
  attachDrag(dial, {
    axis: 'y', travel: () => 90, get: () => f.mix ?? 1, set: setMix, text: () => mixText(f), reset: 1,
    auto: { k: 'mix', of: () => f, place: (v) => dial.style.setProperty('--at', v), show: showMix },
    type: { hint: '0 to 100 %', value: () => mixText(f), apply: (s) => { const n = parseFloat(s.replace(',', '.')); if (!isFinite(n)) return false; setMix(Math.max(0, Math.min(100, n)) / 100); } },
  });

  row.append(num, led, name, dial, del);
  row.addEventListener('pointerdown', (e) => dragChainRow(e, row));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (row._gone) return;
    popup(e.clientX, e.clientY, [
      { label: 'Open', fn: () => openFxUi(f) },
      { label: 'Duplicate', fn: () => duplicatePlugin(f) },
      { label: 'Save Preset…', fn: () => { closePopup(); exportPluginPreset(f); } },
      { label: 'Load Preset…', fn: () => { closePopup(); importPluginPreset(f); } },
      null,
      { label: 'Remove', fn: () => del.click() },
    ]);
  });
  row.addEventListener('click', (e) => { if (row._dragged) { e.stopPropagation(); e.preventDefault(); } }, true); // letting go is not a click
  return row;
}

const mixText = (f) => Math.round((f.mix ?? 1) * 100) + '%';

// drag a row to reorder; the other rows slide out of the way
function dragChainRow(e, row) {
  if (e.button !== 0 || !chainWin || e.target.closest('.chain-led, .chain-mix, .chain-del')) return;
  const list = chainWin.listEl;
  const fx = chainOf(chainWin.target);
  const rows = [...list.children];
  const from = rows.indexOf(row);
  const step = row.offsetHeight + 4;
  const startY = e.clientY, startScroll = list.scrollTop;
  let to = from;
  row._dragged = false;
  const move = (ev) => {
    if (!row._dragged) {
      if (Math.abs(ev.clientY - startY) < 5) return;
      row._dragged = true;
      row.classList.add('dragging');
    }
    const box = list.getBoundingClientRect();
    if (ev.clientY > box.bottom - 24) list.scrollTop += 8;       // long chains: scroll while dragging
    else if (ev.clientY < box.top + 24) list.scrollTop -= 8;
    const dy = Math.max(-from * step, Math.min((rows.length - 1 - from) * step, ev.clientY - startY + list.scrollTop - startScroll));
    row.style.transform = `translateY(${dy}px)`;
    to = Math.max(0, Math.min(rows.length - 1, from + Math.round(dy / step)));
    rows.forEach((r, i) => {
      if (r === row) return;
      const shift = i > from && i <= to ? -step : i < from && i >= to ? step : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  const end = async () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    if (!row._dragged) return;
    if (to !== from) {
      pushUndo();
      fx.splice(to, 0, fx.splice(from, 1)[0]);
      chainChanged();
    }
    await animate(row, [{ transform: row.style.transform || 'none' }, { transform: `translateY(${(to - from) * step}px)` }], 140);
    const keep = list.scrollTop;
    renderChainList();
    list.scrollTop = keep;
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
}

// open the plugin's own window, attached to the live instance of this slot —
// knob turns are heard right away; closing it saves the settings
async function openFxUi(entry) {
  if (!entry.uid) entry.uid = newSlotId();
  if (!entry.path && entry.rpath) return flashStatus(entry.name + ' isn’t on this computer');
  const r = await window.localdaw.rtFxEditorOpen(entry.path, entry.name, entry.uid, fxStates.get(entry.uid), !!entry.plugin);
  if (!r.ok) flashStatus(entry.name + ': ' + r.error);
  else {
    window.collab?.editing(entry.uid);
    // how it is now, to tell later whether you changed anything
    if (!fxStates.has(entry.uid)) { const s = await window.localdaw.rtFxState(entry.uid); if (s.ok && s.state && !fxStates.has(entry.uid)) fxStates.set(entry.uid, s.state); }
    editorsUp.add(entry.uid);
    window.localdaw.editorsOpen?.(true);
  }
}
window.localdaw.onFxEditorClosed(({ key, state: settings }) => {
  editorsUp.delete(key);
  if (!editorsUp.size) window.localdaw.editorsOpen?.(false);
  window.collab?.edited(key, settings);
  const slot = allSlots().find((f) => f.uid === key);
  if (!slot || !settings || fxStates.get(key) === settings) return;
  fxStates.set(key, settings);
  delete slot.params; // knob list from an older project — the settings cover it
  markDirty();
});

// ---------- installed plugins ----------
// Raku never looks for plugins by itself. The list comes from the last scan in
// Settings > Browse Plugins and is remembered.
function savedPlugins() {
  try { return JSON.parse(localStorage.getItem('raku.vst.list') || '[]'); } catch (e) { return []; }
}

// shared floating value bubble ("−2.2 dB", "12% R") shown while dragging
function showValueBubble(anchorEl, text) {
  let b = document.getElementById('value-bubble');
  if (!b) {
    b = document.createElement('div');
    b.id = 'value-bubble';
    document.body.appendChild(b);
  }
  const r = anchorEl.getBoundingClientRect();
  b.textContent = text;
  b.style.left = (r.left + r.width / 2) + 'px';
  b.style.top = (r.top - 26) + 'px';
  b.style.display = 'block';
}
function hideValueBubble() {
  const b = document.getElementById('value-bubble');
  if (b) b.style.display = 'none';
}
function panText(p) {
  if (!p) return 'C';
  return Math.round(Math.abs(p) * 2) + (p > 0 ? ' R' : ' L');
}

// ---------- faders and dials ----------
// They all work the same: grab anywhere and pull. The control moves from
// where it is and stops the moment you stop. Move at a normal speed and it
// keeps up with the mouse; move slowly and it gets finer, to land on a number.
const DRAG_FINE = 0.4, DRAG_FULL = 1.05; // speed against the mouse: moving slowly, moving normally
const DRAG_HINT = '. Drag to change (hold Shift for fine moves), right-click to automate or type, double-click to reset';
// travel: the length of its track in pixels
function attachDrag(el, { axis, travel, get, set, text, reset, type, auto }) {
  let d = null;
  el._auto = auto; // see auto.js
  if (reset != null) el._reset = reset;
  el._set = set;
  el.classList.add('can-ride');
  el.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    closePopup();
    if (e.button !== 0 || autoHeld(el)) return;
    d = { x: e.clientX, y: e.clientY, pos: get(), at: e.timeStamp, speed: 0, before: takeSnapshot(), moved: false };
    el.setPointerCapture(e.pointerId);
    // window-wide, so it keeps working when the mouse leaves the control
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  });
  const move = (e) => {
    const by = axis === 'y' ? d.y - e.clientY : e.clientX - d.x;
    if (!d.moved && Math.abs(by) < 3) return;
    // how fast the hand is moving, in pixels per millisecond
    const ms = Math.max(1, e.timeStamp - d.at);
    d.speed += (Math.abs(by) / ms - d.speed) * Math.min(1, ms / 40);
    if (!d.moved) { d.moved = true; el.classList.add('held'); } else {
      const k = Math.min(DRAG_FULL, DRAG_FINE + d.speed * 2.6);
      d.pos = Math.max(0, Math.min(1, d.pos + by / travel() * (e.shiftKey ? 0.2 : k)));
      set(d.pos);
    }
    d.x = e.clientX; d.y = e.clientY; d.at = e.timeStamp;
    showValueBubble(el, text());
  };
  const end = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    if (!d) return;
    const { moved, before } = d;
    d = null;
    el.classList.remove('held');
    hideValueBubble();
    if (moved) pushUndo(before);
  };
  el.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    if (autoLive(autoOf(el))) return;
    pushUndo(); set(reset);
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault(); e.stopPropagation();
    controlMenu(e, el, type, get);
  });
}

// ---------- floating windows: drag, resize, recenter ----------

// Clamp a proposed fixed-position window position so it stays fully on screen.
function clampPos(left, bottom, w, h, margin = 8) {
  const maxL = Math.max(margin, innerWidth - w - margin);
  const maxB = Math.max(margin, innerHeight - h - margin);
  return {
    left: Math.max(margin, Math.min(maxL, left)),
    bottom: Math.max(margin, Math.min(maxB, bottom)),
  };
}

// From now on it stands where you put it: measured from the bottom, and no longer
// carried along by the mixer
function holdBottom(el, r = el.getBoundingClientRect()) {
  el.style.bottom = innerHeight - r.bottom + 'px';
  el.style.top = 'auto';
  el._moved = true;
}
// the app window got smaller: nothing is left outside
addEventListener('resize', () => {
  for (const el of document.querySelectorAll('.chain-win, .eq-win, .lib-win, .pad-win, .rec-win')) {
    const r = el.getBoundingClientRect(), nw = clampPos(r.left, innerHeight - r.bottom, r.width, r.height);
    if (Math.abs(nw.left - r.left) > 0.5) el.style.left = nw.left + 'px';
    if (Math.abs(nw.bottom - (innerHeight - r.bottom)) > 0.5) { el.style.bottom = nw.bottom + 'px'; el.style.top = 'auto'; }
  }
});

// Center a window on screen: double-click any window head to recover it if it
// gets dragged off the visible area.
function centerWin(el, margin = 8) {
  const w = el.offsetWidth, h = el.offsetHeight;
  const nw = clampPos((innerWidth - w) / 2, (innerHeight - h) / 2, w, h, margin);
  el.style.left = nw.left + 'px';
  el.style.bottom = nw.bottom + 'px';
  return nw;
}

// Make a fixed-position window draggable by a handle element. Follows the mouse
// accurately and never lets the window leave the screen.
function makeDraggable(el, handle, { onMove, margin = 8 } = {}) {
  let start = null;
  const begin = (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, select, textarea')) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    // r.bottom is measured from the top of the viewport; el.style.bottom from
    // the bottom — convert so they use the same convention.
    const startBottom = innerHeight - r.bottom;
    start = { x: e.clientX, y: e.clientY, left: r.left, bottom: startBottom };
    holdBottom(el, r);
    const move = (ev) => {
      const nw = clampPos(
        start.left + (ev.clientX - start.x),
        start.bottom - (ev.clientY - start.y),
        el.offsetWidth, el.offsetHeight, margin
      );
      el.style.left = nw.left + 'px';
      el.style.bottom = nw.bottom + 'px';
      if (onMove) onMove(nw.left, nw.bottom);
    };
    const end = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      start = null;
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  };
  handle.addEventListener('pointerdown', begin);
  handle.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, select, textarea')) return; // two quick clicks on a button
    e.stopPropagation();
    holdBottom(el);
    centerWin(el, margin);
    if (onMove) {
      const w = el.offsetWidth, h = el.offsetHeight;
      const nw = clampPos((innerWidth - w) / 2, (innerHeight - h) / 2, w, h, margin);
      onMove(nw.left, nw.bottom);
    }
  });
}

// Make a fixed-position window resizable from its bottom-right corner.
// `onMove` is called with {left, bottom} during resize so callers can
// persist the new spot (e.g. pad-win's padSpot).
function makeResizable(el, handle, { minW = 280, minH = 160, maxW = Infinity, maxH = Infinity, margin = 8, onMove } = {}) {
  let start = null;
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height };
    holdBottom(el, r);
    el.style.left = r.left + 'px';
    el.style.maxHeight = 'calc(100vh - 24px)'; // the usual limit is only for how it opens
    const move = (ev) => {
      const w = Math.max(minW, Math.min(maxW, innerWidth - margin - start.left, start.w + (ev.clientX - start.x)));
      const h = Math.max(minH, Math.min(maxH, innerHeight - margin - start.top, start.h + (ev.clientY - start.y)));
      el.style.width = w + 'px';
      el.style.height = h + 'px';
      el.style.bottom = (innerHeight - start.top - h) + 'px';
      if (onMove) onMove(el.style.left, el.style.bottom);
    };
    const end = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      start = null;
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  });
}

// volume, the same everywhere. `owner()` is whatever has the .volume
function volumeControl(owner, show, normal) {
  const put = (v) => { owner().volume = v; show(); queueTrackParams(); };
  return {
    get: () => volToPos(owner().volume),
    set: (p) => put(posToVol(p)),
    text: () => fmtDb(owner().volume),
    reset: volToPos(normal),
    type: {
      hint: `0 to ${DB_TOP} dB`, value: () => fmtDb(owner().volume),
      apply: (s) => { const n = parseFloat(s.replace(',', '.')); if (!isFinite(n)) return false; put(dbToVol(Math.max(0, Math.min(DB_TOP, n)))); },
    },
  };
}

// right-click: a small box to type the exact value
let typeBox = null;
function closeTypeBox() { if (typeBox) { const el = typeBox; typeBox = null; fadeOut(el); } }
function typeValue(anchor, { hint, value, apply }) {
  closeTypeBox(); closePopup(); hideValueBubble();
  const box = document.createElement('div');
  box.className = 'type-box';
  const input = document.createElement('input');
  input.type = 'text'; input.spellcheck = false;
  input.value = value();
  input.setAttribute('aria-label', hint);
  const note = document.createElement('span');
  note.textContent = hint;
  box.append(input, note);
  document.body.appendChild(box);
  const a = anchor.getBoundingClientRect();
  const w = box.offsetWidth, h = box.offsetHeight;
  box.style.left = Math.max(8, Math.min(innerWidth - w - 8, a.left + a.width / 2 - w / 2)) + 'px';
  box.style.top = (a.top - h - 8 > 8 ? a.top - h - 8 : a.bottom + 8) + 'px';
  typeBox = box;
  input.focus(); input.select();
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') closeTypeBox();
    if (e.key !== 'Enter') return;
    const before = takeSnapshot();
    if (apply(input.value) === false) {
      animate(input, [{ transform: 'none' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'none' }], 200);
      input.select();
      return;
    }
    pushUndo(before);
    closeTypeBox();
  });
}
document.addEventListener('pointerdown', (e) => { if (typeBox && !typeBox.contains(e.target)) closeTypeBox(); }, true);

// master strip: fader, plus a small display of the sound itself
function renderMasterStrip() {
  const strip = $('master-strip');
  if (!strip) return;
  const meter = strip.querySelector('.meter');
  let fader = strip.querySelector('.fader.master');
  if (!fader) {
    fader = document.createElement('div');
    fader.className = 'fader master';
    const ft = document.createElement('div');
    ft.className = 'fader-track';
    const th = document.createElement('div');
    th.className = 'fader-thumb';
    ft.append(th);
    fader.appendChild(ft);
    const screen = document.createElement('div');
    screen.className = 'scope';
    screen.title = 'What the song is made of: low end on the left, high end on the right. Click to see it big';
    screen.appendChild(document.createElement('canvas'));
    screen.addEventListener('click', () => (eqWin ? closeEq() : openEq(screen)));
    strip.prepend(fader);
    meter.after(screen);
  }
  strip.querySelector('.chain-btn')?.remove();
  strip.appendChild(chainButton('Master', state.masterFx, { type: 'master' }));
  const thumb = fader.querySelector('.fader-thumb');
  const setThumb = () => { thumb.style.bottom = volToPos(state.masterVolume) * 100 + '%'; };
  setThumb();
  if (fader._wired) return; // once is enough: this runs on every mixer redraw
  fader._wired = true;
  fader.title = 'Master volume' + DRAG_HINT;
  const owner = { get volume() { return state.masterVolume; }, set volume(v) { state.masterVolume = v; engine.setMasterVolume(v); } };
  attachDrag(fader, { axis: 'y', travel: () => fader.firstChild.clientHeight, auto: { k: 'master', of: () => state, place: (v) => { thumb.style.bottom = v * 100 + '%'; }, show: setThumb }, ...volumeControl(() => owner, setThumb, 1) });
}

// ---------- project title ----------
// one person = working alone, two = in a collaboration (state.collab)
const ONE_PERSON = '<svg width="14" height="10" viewBox="0 0 14 10" fill="currentColor"><circle cx="7" cy="2.6" r="2.3"/><path d="M2.7 9.7C2.7 7.3 4.5 5.8 7 5.8s4.3 1.5 4.3 3.9z"/></svg>';
const TWO_PEOPLE = '<svg width="14" height="10" viewBox="0 0 14 10" fill="currentColor"><circle cx="4.2" cy="2.8" r="2.1"/><path d="M.3 9.7C.3 7.5 1.9 6 4.2 6s3.9 1.5 3.9 3.7z"/><circle cx="10" cy="2.8" r="2"/><path d="M9.2 9.7c0-1.5-.5-2.7-1.3-3.5.6-.2 1.3-.3 2.1-.3 2.2 0 3.7 1.5 3.7 3.8z"/></svg>';
function renderProjectTitle() {
  const el = $('project-title');
  el.replaceChildren();
  const who = document.createElement('span');
  who.className = 'who';
  who.title = state.collab ? 'Collaborating' : 'Just you';
  who.innerHTML = state.collab ? TWO_PEOPLE : ONE_PERSON;
  el.appendChild(who);
  el.appendChild(document.createTextNode(state.projectName));
  document.title = 'Raku Studio — ' + state.projectName + (state.dirty ? ' •' : '');
}

// ---------- transport ----------
const engine = window.LocalDAWEngine;

// coalesce rapid slider input into one engine param update per frame
let paramsQueued = false;
function queueTrackParams() {
  if (paramsQueued) return;
  paramsQueued = true;
  requestAnimationFrame(() => {
    paramsQueued = false;
    engine.setTrackParams();
    engine.invalidateFx?.(); // volume/pan are baked into the bounce
  });
}

const updatePlayhead = invalidate; // painted with the next frame
// the Time box shows minutes/seconds; click it for bars.beats.sixteenths
let showBars = localStorage.getItem('raku.timeMode') === 'bars';
function updateTimeDisplay() {
  const beat = state.playheadBeat;
  if (!showBars) {
    const cs = Math.floor(songTempo().between(0, beat) * 100 + 1e-6); // hundredths of a second
    const m = Math.floor(cs / 6000);
    const s = ((cs % 6000) / 100).toFixed(2);
    $('lcd').textContent = m ? `${m}:${s.padStart(5, '0')}` : s;
    return;
  }
  const bar = Math.floor(beat / BEATS_PER_BAR);
  const bt = Math.floor(beat % BEATS_PER_BAR);
  const sixteenth = Math.floor((beat % 1) * 4);
  $('lcd').textContent = `${bar + 1}.${bt + 1}.${sixteenth + 1}`;
}
function showBpm() { $('bpm-input')._at = null; $('bpm-input').value = String(+state.bpm.toFixed(2)); }
function play() {
  patternPlaying = false; showPatternButton(); // the song takes over from a pattern
  state.playing = true;
  meterTarget();
  followPaused = false;
  const taking = recReady && !recSession && armedTracks().length > 0;
  if (taking) engine.recordOver(armedTracks().map((x) => x.track), state.playheadBeat);
  engine.play(state.playheadBeat, taking && countIn ? 4 : 0);
  if (recReady && !recSession) beginTake();
  $('btn-play').classList.add('on');
  $('btn-play').innerHTML = PAUSE_ICON;
  invalidate();
  window.collab?.played();
}
// justMe: the other person's song goes on
function stop(justMe) {
  if (recSession) stopRecording(); // finalize capture before the transport halts
  state.playing = false;
  meterTarget();
  engine.stop();
  $('btn-play').classList.remove('on');
  $('btn-play').innerHTML = PLAY_ICON;
  animateMeters();
  if (justMe !== true) window.collab?.stopped();
}
// Keep the playhead on screen: past three quarters of the window the song
// slides by underneath it. Scrolling by hand takes over until it is back in view.
var followPaused = false;
function followPlayhead() {
  if (scrub || drag || stroke || view.zoom || bar.grab !== null) return;
  const x = beatToPx(state.playheadBeat) - wrapEl.scrollLeft;
  if (followPaused) { if (x < 0 || x > view.w * 0.75) return; followPaused = false; }
  if (view.glides.has('x')) return;
  if (x > view.w * 0.75 + 60 || x < 0) glideTo('x', beatToPx(state.playheadBeat) - view.w * (x < 0 ? 0.1 : 0.5));
  else if (x > view.w * 0.75) wrapEl.scrollLeft = beatToPx(state.playheadBeat) - view.w * 0.75;
}
// after a jump (Home, End, arrows, stop): scroll only if it went off screen
function revealPlayhead() {
  const x = beatToPx(state.playheadBeat) - wrapEl.scrollLeft;
  if (x < 0 || x > view.w - 30) glideTo('x', beatToPx(state.playheadBeat) - view.w * (x < 0 ? 0.1 : 0.7));
}
let lastFlashBeat = -1;
function stepPlayback() {
  if (!scrub) state.playheadBeat = engine.currentBeat(); // while dragging, the mouse decides
  updateTimeDisplay();
  followPlayhead();
  const whole = Math.floor(state.playheadBeat);
  if (state.metronome && whole !== lastFlashBeat) {
    lastFlashBeat = whole;
    $('lcd').classList.add('beat-flash');
    setTimeout(() => $('lcd').classList.remove('beat-flash'), 70);
  }
}

// ---------- meters ----------
// Two bars side by side: left and right. They jump up quickly and sink
// slowly, on the same dB scale as the faders.
const meters = { at: [], mic: 0, clipAt: 0 };
// meters render at ~30 Hz (every 2nd frame at 60 fps); values still decay every frame
let meterFrame = 0;
let meterFills = null;
let meterTrackCount = 0;
function meterElements() {
  const n = state.tracks.length;
  if (!meterFills?.length || !meterFills[0].isConnected || !meterFills[meterFills.length - 1].isConnected || meterTrackCount !== n) { // (the mixer was redrawn)
    meterFills = document.querySelectorAll('#mixer .meter-fill'); // the master's two come first
    meterTrackCount = n;
  }
  return meterFills;
}
const riseFall = (at, to, dt) => {
  const v = at + (to - at) * ease(dt, to > at ? 5 : 230);
  return v < 0.003 && !to ? 0 : v;
};
const loudness = (level) => volToPos(Math.min(level || 0, FADER_MAX));
function stepMeters(dt) {
  const fresh = engine.takeLevels(), mic = engine.micLevel();
  const n = state.tracks.length;
  // always decay values so meters sink smoothly even on skipped frames
  let live = false;
  const sides = meterElements();
  meterFrame++;
  for (let i = 0; i <= n; i++) {
    for (let s = 0; s < 2; s++) {
      let level = i === n ? fresh[fresh.length - 2 + s] : fresh.length === (n + 1) * 2 ? fresh[i * 2 + s] : 0;
      if (i < n && state.tracks[i].armed) level = Math.max(level || 0, mic[s]);
      const k = i * 2 + s;
      if (meters.at[k] = riseFall(meters.at[k] || 0, loudness(level), dt)) live = true;
    }
  }
  const doUpdate = meterFrame % 2 === 0 || !live; // ~30 Hz DOM writes instead of every frame, but the last one always counts
  if (doUpdate) for (let k = 0; k < (n + 1) * 2; k++) {
    const el = sides[k >= n * 2 ? k - n * 2 : 2 + k], cut = Math.round((1 - meters.at[k]) * 1000) / 10;
    if (el && el._cut !== cut) { el._cut = cut; el.style.clipPath = `inset(${cut}% 0 0 0)`; }
  }
  meters.at.length = (n + 1) * 2;
  // the thin line on armed track cards
  meters.mic = riseFall(meters.mic, loudness(Math.max(mic[0], mic[1])), dt);
  if (doUpdate) $('track-headers').style.setProperty('--mic', meters.mic.toFixed(3));
  if (Math.max(fresh[fresh.length - 2] || 0, fresh[fresh.length - 1] || 0) >= 0.985) meters.clipAt = performance.now();
  return live || meters.mic > 0;
}

// ---------- the master's display: how much low, mid and high there is ----------
// Lows on the left, highs on the right. Clicking it opens a big one.
const EQ_LOW = 25, EQ_HIGH = 20000, EQ_BARS = 26, EQ_N = 2048, EQ_POINTS = 160;
const eqFreq = (x) => EQ_LOW * Math.pow(EQ_HIGH / EQ_LOW, x);                 // 0..1 across the display → Hz
const eqPlace = (f) => Math.log(f / EQ_LOW) / Math.log(EQ_HIGH / EQ_LOW);
const eq = { bars: new Float32Array(EQ_BARS), line: new Float32Array(EQ_POINTS + 1), hold: new Float32Array(EQ_POINTS + 1), quiet: false };
let eqFrame = 0;
// FFT cadence: every frame when the EQ window is open, every 8th when it is closed
let eqFftRate = 8;
let eqWin = null; // { el, canvas, read, x }
function openEq(anchor) {
  const el = document.createElement('div');
  el.className = 'eq-win';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Master EQ view');
  el.innerHTML = `
    <div class="chain-head"><span class="chain-title">Master</span><span class="eq-read"></span>
      <button class="chain-close" type="button" title="Close (Esc)" aria-label="Close">${CLOSE_ICON}</button></div>
    <div class="eq-view"><canvas></canvas></div>`;
  document.body.appendChild(el);
  popAbove(el, anchor, chainWin?.el);
  anchor.classList.add('open');
  eqWin = { el, canvas: el.querySelector('canvas'), read: el.querySelector('.eq-read'), x: null };
  const eqResize = document.createElement('div');
  eqResize.className = 'resize-handle';
  el.appendChild(eqResize);
  makeDraggable(el, el.querySelector('.chain-head'));
  makeResizable(el, eqResize, { minW: 320, minH: 180, maxW: 1200, maxH: 700 });
  el.querySelector('.chain-close').addEventListener('click', closeEq);
  const view = el.querySelector('.eq-view');
  view.addEventListener('pointermove', (e) => { const b = view.getBoundingClientRect(); eqWin && (eqWin.x = (e.clientX - b.left) / b.width); invalidate(); });
  view.addEventListener('pointerleave', () => { if (eqWin) eqWin.x = null; invalidate(); });
  eq.quiet = false;
  eqFftRate = 1; // every frame while the EQ window is open
  invalidate();
}
function closeEq() {
  if (!eqWin) return;
  const { el } = eqWin;
  eqWin = null;
  eqFftRate = 8; // back to every 8th frame when the EQ window is closed
  document.querySelector('#master-strip .scope')?.classList.remove('open');
  meterTarget();
  fadeOut(el);
}
// meters + scope need fresh levels from the native status poll; opt main's
// heartbeat in or out so an idle app doesn't keep taking IPC every 16 ms
function meterTarget() {
  const on = state.playing || micIsOn || recSession || recWin || !!eqWin;
  if (window.localdaw?.rtSetMeterTarget) window.localdaw.rtSetMeterTarget(on);
  return on;
}
// how much of each frequency is in the sound (plain FFT, in place)
const fft = { re: new Float32Array(EQ_N), im: new Float32Array(EQ_N), win: Float32Array.from({ length: EQ_N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / EQ_N)) };
function runFft(src) {
  const { re, im, win } = fft;
  for (let i = 0, j = 0; i < EQ_N; i++) {
    re[j] = src[i] * win[i]; im[j] = 0;
    let bit = EQ_N >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
  }
  for (let size = 2; size <= EQ_N; size *= 2) {
    const half = size / 2, a = -2 * Math.PI / size, cs = Math.cos(a), sn = Math.sin(a);
    for (let s = 0; s < EQ_N; s += size) {
      let wr = 1, wi = 0;
      for (let k = s; k < s + half; k++) {
        const q = k + half, tr = re[q] * wr - im[q] * wi, ti = re[q] * wi + im[q] * wr;
        re[q] = re[k] - tr; im[q] = im[k] - ti; re[k] += tr; im[k] += ti;
        const t = wr * cs - wi * sn; wi = wr * sn + wi * cs; wr = t;
      }
    }
  }
}
// loudness between two frequencies, in dB (0 = one tone at full strength)
function bandDb(from, to) {
  const a = from * EQ_N / 44100, z = to * EQ_N / 44100;
  let sum = 0;
  for (let i = Math.round(a); i <= Math.round(z); i++) {
    const part = Math.min(i + 0.5, z) - Math.max(i - 0.5, a); // bins at the edges count partly
    if (part > 0) sum += (fft.re[i] ** 2 + fft.im[i] ** 2) * part;
  }
  return 10 * Math.log10(sum * 32 / (3 * EQ_N * EQ_N) + 1e-12);
}
const eqHeight = (db) => Math.max(0, Math.min(1, (db + 60) / 60));
function stepEq(dt) {
  const canvas = document.querySelector('#master-strip .scope canvas');
  if (!canvas) return false;
  let src = engine.getScope();
  if (src && src.length < EQ_N) src = null;
  const hot = meters.clipAt && performance.now() - meters.clipAt < 250;
  const doFft = !!src || hot || eqWin;
  // nothing to draw: no audio, not clipping, EQ window closed, nothing decaying
  if (!doFft && eq.quiet && canvas._drawn) return false;
  eqFrame++;
  const runFftNow = doFft && (eqFrame % eqFftRate === 0);
  if (!src && eq.quiet && canvas._drawn) { if (eqWin) paintEq(hot); return false; }
  const w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight;
  if (!w) return false;
  if (src && runFftNow) runFft(src.subarray(-EQ_N));
  let top = 0;
  for (let b = 0; b < EQ_BARS; b++) {
    eq.bars[b] = riseFall(eq.bars[b], src ? eqHeight(bandDb(eqFreq(b / EQ_BARS), eqFreq((b + 1) / EQ_BARS))) : 0, dt);
    top = Math.max(top, eq.bars[b]);
  }
  if (eqWin) for (let i = 0; i <= EQ_POINTS; i++) {
    const f = eqFreq(i / EQ_POINTS); // each point listens a sixth of an octave to both sides
    eq.line[i] = riseFall(eq.line[i], src ? eqHeight(bandDb(f / 1.122, Math.min(22000, f * 1.122))) : 0, dt);
    eq.hold[i] = Math.max(eq.line[i], eq.hold[i] - dt / 5000);
    top = Math.max(top, eq.hold[i]);
  }
  eq.quiet = !top;
  // tell main whether anything on screen is consuming fresh levels/scope so
  // the 16 ms status poll can throttle when the app is idle
  meterTarget();
  const g = fitCanvas(canvas, w, h), base = h - 9, room = base - 2, step = w / EQ_BARS;
  canvas._drawn = true;
  g.fillStyle = cssVar('--divider');
  for (const f of [100, 1000, 10000]) g.fillRect(crisp(eqPlace(f) * w), 2, 1 / (devicePixelRatio || 1), room);
  g.fillStyle = hot ? cssVar('--red') : cssVar('--text-bright');
  for (let b = 0; b < EQ_BARS; b++) {
    const tall = Math.max(0.5, eq.bars[b] * room);
    g.globalAlpha = eq.bars[b] ? 0.9 : 0.35;
    g.fillRect(b * step + 0.25, base - tall, step - 0.5, tall);
  }
  g.globalAlpha = 1;
  g.fillStyle = cssVar('--text-dim'); g.font = '7px Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  for (const [f, t] of [[100, '100'], [1000, '1k'], [10000, '10k']]) g.fillText(t, Math.min(w - 7, eqPlace(f) * w), h - 1.5);
  if (eqWin) paintEq(hot);
  return !!src || !eq.quiet || !!hot;
}
const hzText = (f) => (f < 1000 ? Math.round(f / (f < 200 ? 1 : 5)) * (f < 200 ? 1 : 5) + ' Hz' : (f / 1000).toFixed(f < 10000 ? 2 : 1) + ' kHz');
function paintEq(hot) {
  const { canvas, read, x } = eqWin, w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight;
  const g = fitCanvas(canvas, w, h), top = 20, base = h - 18, room = base - top, px = 1 / (devicePixelRatio || 1);
  const dim = cssVar('--text-dim'), wash = cssVar('--wash');
  g.font = '10px Arial, sans-serif'; g.textBaseline = 'middle';
  // low, mid and high, softly shaded
  g.textAlign = 'center';
  for (const [name, a, z, shade] of [['Low', EQ_LOW, 250, 0.035], ['Mid', 250, 4000, 0], ['High', 4000, EQ_HIGH, 0.035]]) {
    const l = eqPlace(a) * w, r = eqPlace(z) * w;
    g.fillStyle = `rgba(${wash},${shade})`; g.fillRect(l, 0, r - l, base);
    g.fillStyle = dim; g.fillText(name, (l + r) / 2, 10);
  }
  g.textAlign = 'right';
  for (const db of [-12, -24, -36, -48]) {
    const y = crisp(base - eqHeight(db) * room);
    g.globalAlpha = 0.45; g.fillStyle = cssVar('--divider'); g.fillRect(0, y, w, px);
    g.globalAlpha = 0.8; g.fillStyle = dim; g.fillText(db, w - 5, y - 7);
  }
  g.globalAlpha = 1; g.textAlign = 'center';
  for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
    const at = crisp(eqPlace(f) * w);
    g.globalAlpha = 0.6; g.fillStyle = cssVar('--divider'); g.fillRect(at, top, px, room);
    g.globalAlpha = 1; g.fillStyle = dim; g.fillText(f < 1000 ? f : f / 1000 + 'k', at, h - 8);
  }
  const trace = (v) => { g.beginPath(); for (let i = 0; i <= EQ_POINTS; i++) g.lineTo(i / EQ_POINTS * w, base - v[i] * room); };
  const color = hot ? cssVar('--red') : cssVar('--text-bright');
  g.lineJoin = 'round';
  trace(eq.hold); g.strokeStyle = dim; g.globalAlpha = 0.55; g.lineWidth = 1; g.stroke(); // the loudest it was just now
  trace(eq.line); g.lineTo(w, base); g.lineTo(0, base); g.closePath();
  const fill = g.createLinearGradient(0, top, 0, base);
  fill.addColorStop(0, color); fill.addColorStop(1, `rgba(${wash},0.12)`);
  g.globalAlpha = 0.4; g.fillStyle = fill; g.fill();
  trace(eq.line); g.globalAlpha = 1; g.strokeStyle = color; g.lineWidth = 1.5; g.stroke();
  if (x === null) { read.textContent = ''; return; }
  const v = eq.line[Math.round(Math.max(0, Math.min(1, x)) * EQ_POINTS)], f = eqFreq(Math.max(0, Math.min(1, x)));
  g.fillStyle = cssVar('--text-bright'); g.globalAlpha = 0.5; g.fillRect(crisp(x * w), top, px, room); g.globalAlpha = 1;
  g.beginPath(); g.arc(x * w, base - v * room, 3, 0, 7); g.fill();
  read.textContent = `${f < 250 ? 'Low' : f < 4000 ? 'Mid' : 'High'}   ${hzText(f)}   ${v ? Math.round(v * 60 - 60) + ' dB' : 'silent'}`;
}

const animateMeters = invalidate;
// fit everything you've made into the window
function zoomToSong() {
  zoomTo(view.w / Math.max(16, engine.contentBeats() * 1.04), 0);
  view.zoom.beat = 0;
}
function updateStats() {
  const clips = state.tracks.reduce((n, t) => n + t.clips.length, 0);
  $('project-title').title =
    `${songRows().length} tracks · ${clips} clips · ${TOTAL_BARS} bars\nDouble-click to rename`;
}

// subtle CPU / RAM readout in the bottom-right corner (Settings toggle)
let perfTimer = null;
function perfShow(on) {
  const el = $('perf-stat');
  if (!el) return;
  el.hidden = !on;
  if (on) { perfTick(); restartPerf(); } else stopPerf();
}
function restartPerf() { stopPerf(); perfTimer = setInterval(perfTick, 2000); }
function stopPerf() { if (perfTimer) { clearInterval(perfTimer); perfTimer = null; } }
async function perfTick() {
  if (!cpuRamEnabled()) return;
  try {
    const r = await window.localdaw.perfStats();
    if (!r.ok) { $('perf-cpu').textContent = 'CPU —'; $('perf-ram').textContent = 'RAM —'; return; }
    $('perf-cpu').textContent = 'CPU ' + r.cpu + '%';
    $('perf-ram').textContent = 'RAM ' + r.ram + ' MB';
  } catch (e) {
    $('perf-cpu').textContent = 'CPU —';
    $('perf-ram').textContent = 'RAM —';
  }
}
function flashStatus(msg) {
  const el = $('status-msg');
  el.classList.remove('over');
  el.textContent = msg;
  el.classList.toggle('over', el.scrollWidth > el.clientWidth + 1); // no room in the bar: right below it
  $('status-msg').title = msg;
  $('status-msg').classList.add('show');
  clearTimeout(flashStatus._t);
  flashStatus._t = setTimeout(() => {
    $('status-msg').classList.remove('show');
  }, 2500);
}

// ---------- popup menu framework ----------
let openPopup = null;
// play the element's closing animation, then remove it
function fadeOut(el) {
  el.classList.add('closing');
  if (REDUCED_MOTION.matches) { el.remove(); return; }
  setTimeout(() => el.remove(), 150);
}
const closeModal = (el) => { if (!el.classList.contains('closing')) fadeOut(el); };
function closePopup() {
  if (!openPopup) return;
  const menu = openPopup; openPopup = null;
  fadeOut(menu);
}
function popup(x, y, rows) {
  closePopup();
  const menu = document.createElement('div');
  menu.className = 'menu-popup';
  rows.forEach((row) => {
    if (!row) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep-row';
      menu.appendChild(sep);
      return;
    }
    if (row.custom) { menu.appendChild(row.custom); return; }
    const el = document.createElement('div');
    el.className = 'menu-row' + (row.disabled ? ' disabled' : '');
    const label = document.createElement('span');
    label.textContent = row.label;
    el.appendChild(label);
    if (row.sc) {
      const sc = document.createElement('span');
      sc.className = 'sc'; sc.textContent = row.sc;
      el.appendChild(sc);
    }
    if (row.disabled) { el.classList.add('disabled'); el.style.pointerEvents = 'none'; }
    else if (row.fn) el.addEventListener('click', () => { closePopup(); row.fn(); });
    menu.appendChild(el);
  });
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, innerWidth - r.width - 6) + 'px';
  menu.style.top = Math.min(y, innerHeight - r.height - 6) + 'px';
  openPopup = menu;
}

// ---------- main menu ----------
const MENUS = {
  File: () => [
    { label: 'New Project', sc: 'Ctrl+N', fn: newProject },
    { label: 'Open…', sc: 'Ctrl+O', fn: openProject },
    { label: 'Save', sc: 'Ctrl+S', fn: () => saveProject() },
    { label: 'Save As…', sc: 'Ctrl+Shift+S', fn: () => saveProject(true) },
    { label: 'Recover Last Autosave', fn: recoverAutosaveProject },
    null,
    { label: 'Import Audio…', fn: importAudioFile },
    { label: 'Import MIDI…', fn: importMidi },
    null,
    { label: 'Export Audio…', sc: 'Ctrl+E', fn: exportAudio },
    { label: 'Export MIDI…', fn: exportMidiFile },
    null,
    { label: 'Back to Projects', fn: backToProjects },
  ],
  Edit: () => [
    { label: 'Undo', sc: 'Ctrl+Z', fn: undo },
    { label: 'Redo', sc: 'Ctrl+Y', fn: redo },
    { label: 'Undo History', sc: 'Ctrl+Shift+Z', fn: undoHistory },
    null,
    { label: 'Cut', sc: 'Ctrl+X', fn: cutSelection },
    { label: 'Copy', sc: 'Ctrl+C', fn: copySelection },
    { label: 'Paste', sc: 'Ctrl+V', fn: pasteAtPlayhead },
    { label: 'Duplicate', sc: 'Ctrl+D', fn: duplicateSelection },
    { label: 'Delete', sc: 'Del', fn: deleteSelection },
  ],
  View: () => [
    { label: 'Zoom In', fn: () => zoom(6) },
    { label: 'Zoom Out', fn: () => zoom(-6) },
    { label: 'Zoom to Song', fn: zoomToSong },
    { label: 'Zoom Reset', fn: () => zoomTo(28) },
    null,
    { label: 'Go to Start', fn: goToStart },
  ],
  Settings: () => [
    { label: 'Settings & About', fn: showSettings },
    { label: 'Audio Control', fn: showAudioControl },
    { label: 'Themes', fn: showThemes },
    { label: 'Browse Plugins', fn: showVstBrowser },
  ],
  Help: () => [
    { label: 'Keyboard Shortcuts', fn: showShortcuts },
    { label: 'About Raku Studio', fn: () => window.localdaw.about() },
  ],
};
document.querySelectorAll('.menu-item').forEach((item) => {
  item.addEventListener('click', (e) => {
    e.stopPropagation();
    if (openPopup) { closePopup(); return; }
    const r = item.getBoundingClientRect();
    popup(r.left, r.bottom + 2, MENUS[item.textContent]?.() || []);
  });
});

// ---------- context menus ----------
// per-generator sound variants (engine stamps e.v from track.kit)
const GEN_KITS = {
  drums: ['classic', '808', 'lofi', 'acoustic'],
  bass: ['saw', 'sub', 'square'],
  keys: ['warm', 'bright'],
  lead: ['square', 'soft'],
};
function kitRow(track) {
  const kits = GEN_KITS[track.gen];
  if (!kits) return null;
  const row = document.createElement('div');
  row.className = 'kit-row';
  const lbl = document.createElement('span');
  lbl.className = 'kit-label';
  lbl.textContent = 'Sound';
  row.appendChild(lbl);
  for (const k of kits) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'kit-btn' + ((track.kit || kits[0]) === k ? ' on' : '');
    b.textContent = k;
    b.addEventListener('click', () => {
      pushUndo();
      track.kit = k;
      engine.refreshEvents();
      closePopup();
      flashStatus('Sound: ' + k);
    });
    row.appendChild(b);
  }
  return { custom: row };
}

// live clip shaping — volume + fades, edited in the clip context menu
function clipPropsPanel(clip) {
  const panel = document.createElement('div');
  panel.className = 'clip-props';
  const rows = [
    ['Volume', 'gain', 0, 200, Math.round((clip.gain ?? 1) * 100), (v) => v / 100, (v) => v + '%'],
    ['Fade in', 'fadeIn', 0, 16, Math.round((clip.fadeIn || 0) * 4), (v) => v / 4, (v) => (v / 4) + 'b'],
    ['Fade out', 'fadeOut', 0, 16, Math.round((clip.fadeOut || 0) * 4), (v) => v / 4, (v) => (v / 4) + 'b'],
  ];
  let undone = false;
  for (const [label, prop, min, max, val, toClip, fmt] of rows) {
    const r = document.createElement('div');
    r.className = 'clip-prop';
    const l = document.createElement('span');
    l.textContent = label;
    const input = document.createElement('input');
    input.type = 'range'; input.min = min; input.max = max; input.value = val;
    const out = document.createElement('span');
    out.className = 'clip-prop-val';
    out.textContent = fmt(val);
    input.addEventListener('input', () => {
      if (!undone) { pushUndo(); undone = true; }
      const v = +input.value;
      clip[prop] = toClip(v);
      out.textContent = fmt(v);
      engine.refreshEvents();
      markDirty();
    });
    r.append(l, input, out);
    panel.appendChild(r);
  }
  return { custom: panel };
}

function showTrackContextMenu(x, y, ti) {
  const track = state.tracks[ti];
  const swatches = document.createElement('div');
  swatches.className = 'swatch-row';
  COLOR_ORDER.forEach((ci) => {
    const c = TRACK_COLORS[ci];
    const sw = document.createElement('div');
    sw.className = 'swatch';
    sw.style.background = c.clip;
    sw.addEventListener('click', () => {
      pushUndo(); track.color = ci;
      closePopup(); renderTrackHeaders(); renderTimeline(); renderMixer();
    });
    swatches.appendChild(sw);
  });
  popup(x, y, [
    { label: track.pad ? 'Rename Pad…' : 'Rename Track…', fn: () => {
      const headerEl = document.querySelector(`.track-header[data-track="${ti}"]`);
      startTrackRename(headerEl, headerEl.querySelector('.track-name'), ti);
    }},
    { custom: swatches },
    ...(track.color == null ? [] : [{ label: 'Remove Color', fn: () => {
      pushUndo(); track.color = undefined;
      closePopup(); renderTrackHeaders(); renderTimeline(); renderMixer();
    } }]),
    ...[kitRow(track)].filter(Boolean), // only drum tracks have one
    ...(track.pad ? [{ label: 'Open Pad', fn: () => openPad(ti) }, { label: 'Duplicate Pad', fn: () => duplicatePad(ti) }] : []),
    null,
    { label: 'Duplicate Track', fn: () => duplicateTrack(ti) },
    ...(track.pad ? [] : [null,
      { label: track.frozen ? 'Unfreeze Track' : 'Freeze Track', fn: () => { closePopup(); if (track.frozen) unfreezeTrack(ti); else freezeTrack(ti); } },
      { label: 'Export Track State…', fn: () => exportFxChain(ti) },
      { label: 'Import Track State…', fn: () => importFxChain(ti) },
    ]),
    null,
    { label: track.pad ? 'Delete Pad' : 'Delete Track', fn: () => deleteTrack(ti) },
  ]);
}
function showClipContextMenu(x, y, ti, ci) {
  const clip = state.tracks[ti].clips[ci];
  const items = [
    ...(clip.pad ? [{ label: 'Open Pad', fn: () => openPad(ti) }] : [clipPropsPanel(clip)]),
    ...(clip.stretch ? [{ label: `Undo Stretch (${Math.round(clip.stretch * 100)}%)`, fn: () => unstretch(clip) }] : []),
    null,
    { label: 'Copy', sc: 'Ctrl+C', fn: () => { selectClip(ti, ci); copySelection(); } },
    { label: 'Paste', sc: 'Ctrl+V', fn: () => pasteAtPlayhead(clip.start), disabled: !clipboard || !clipboard.clips?.length },
    { label: 'Duplicate', sc: 'Ctrl+D', fn: () => { selectClip(ti, ci); duplicateSelection(); } },
    { label: 'Split at Playhead', sc: 'B', fn: () => { selectClip(ti, ci); splitSelection(); } },
    ...(clip.sample && engine.hasSample(clip.sample) ? [null, { label: 'Trim Silence', fn: () => { selectClip(ti, ci); trimSilence(); } }, bpmRow(ti, clip)] : []),
    null,
    { label: 'Delete', sc: 'Del', fn: () => { selectClip(ti, ci); deleteSelection(); } },
  ];
  popup(x, y, items);
}
function selectClip(t, c) {
  const clip = state.tracks[t].clips[c];
  if (!picked.has(clip)) picked.clear(); // one of several: they stay together
  setBrush(clip, state.tracks[t]);
  state.selectedClip = { t, c };
  state.selectedTrack = t;
  syncTrackUi();
}

// ---------- clip operations (on every clip that is picked) ----------
function copySelection() {
  const list = pickedClips();
  if (!list.length) return flashStatus('No clip selected');
  const first = Math.min(...list.map((x) => x.clip.start)), rows = songRows(), top = Math.min(...list.map((x) => rows.indexOf(x.t)));
  clipboard = {
    from: state.tracks[rows[top]].cid || state.tracks[rows[top]],
    tracks: list.map((x) => state.tracks[x.t]),
    clips: list.map(({ t, clip }) => ({
      clip: { ...clip }, at: clip.start - first, row: rows.indexOf(t) - top, gen: state.tracks[t].gen, kit: state.tracks[t].kit,
      pad: clip.pad ? state.tracks[t].pad.id : null, // a pattern belongs to its pad
    })),
  };
  flashStatus(list.length > 1 ? `Copied ${list.length} clips` : 'Copied clip');
}
function cutSelection() {
  if (!state.selectedClip) return;
  copySelection();
  deleteSelection();
}
function pasteAtPlayhead(beat) {
  if (!clipboard) return flashStatus('Clipboard empty');
  const at = snapBeats(beat ?? state.playheadBeat), rows = songRows(), many = clipboard.clips.length > 1;
  // several: back on their own tracks if one of those is selected, else from the selected one down
  const own = many && clipboard.tracks.includes(state.tracks[soundRow(state.selectedTrack)]);
  const top = own ? rows.indexOf(state.tracks.indexOf(clipboard.tracks.find((_, i) => clipboard.clips[i].row === 0))) : rows.indexOf(soundRow(state.selectedTrack));
  const todo = clipboard.clips.map((x) => [x, x.pad ? state.tracks.find((t) => t.pad?.id === x.pad) : state.tracks[rows[Math.min(rows.length - 1, Math.max(0, top) + x.row)]]]).filter(([, t]) => t);
  if (!todo.length) return flashStatus(clipboard.clips[0].pad ? 'That pad is gone' : 'Add a track first');
  pushUndo();
  const fresh = todo.map(([x, track]) => {
    const clip = { ...x.clip, start: Math.min(TOTAL_BEATS - x.clip.len, at + x.at) };
    if (many && !clip.sample && !clip.pad && !clip.gen && track.gen !== x.gen) { clip.gen = x.gen; clip.kit = x.kit; }
    track.clips.push(settle(clip, x.clip.start));
    return clip;
  });
  if (many) pickOnly(fresh);
  renderTimeline(); updateStats();
  engine.refreshEvents();
}
function duplicateSelection() {
  const list = pickedClips();
  if (!list.length) return flashStatus('No clip selected');
  const by = Math.max(...list.map((x) => x.clip.start + x.clip.len)) - Math.min(...list.map((x) => x.clip.start));
  pushUndo();
  const fresh = list.map(({ t, clip }) => { const c = settle({ ...clip, start: clip.start + by }, clip.start); state.tracks[t].clips.push(c); return c; });
  if (fresh.length > 1) pickOnly(fresh);
  renderTimeline(); updateStats();
  engine.refreshEvents();
}
function splitSelection() {
  const p = state.playheadBeat, under = (c) => p > c.start + 0.05 && p < c.start + c.len - 0.05;
  const several = pickedClips();
  if (several.length > 1) {
    const cut = several.filter((x) => under(x.clip));
    if (!cut.length) return flashStatus('Put the playhead inside a clip, then press B');
    pushUndo();
    for (const x of cut) splitClip(state.tracks[x.t], x.clip, p);
    pickOnly(several.map((x) => x.clip));
  } else {
    const track = state.tracks[state.selectedTrack], mine = mainClip();
    if (!track) return flashStatus('Select a track first');
    // no usable selection: split whatever sits under the playhead
    const clip = mine && state.selectedClip.t === state.selectedTrack && under(mine) ? mine : track.clips.find(under);
    if (!clip) return flashStatus('Put the playhead inside a clip, then press B');
    pushUndo();
    splitClip(track, clip, p);
  }
  renderTimeline(); updateStats();
  engine.refreshEvents();
  flashStatus('Clip split at playhead');
}
function deleteSelection() {
  const list = new Set(pickedClips().map((x) => x.clip));
  if (list.size) {
    pushUndo();
    for (const t of state.tracks) if (t.clips.some((c) => list.has(c))) t.clips = t.clips.filter((c) => !list.has(c));
    state.selectedClip = null;
    releaseUnusedSamples(); // sounds those clips were the only user of: free their RAM
    renderTimeline(); updateStats();
    engine.refreshEvents();
    return;
  }
  const row = state.tracks[state.selectedTrack];
  if (row?.auto) { // you were working on its line: the point, never the whole thing
    if (autoPick?.row !== row) deleteAuto(row);
    else if (row.points.includes(autoPick.point)) removePoint(row, autoPick.point);
  } else if (row) deleteTrack(state.selectedTrack);
}
async function deleteTrack(ti) {
  if (window.collab?.recording(state.tracks[ti])) return;
  leaveTake(state.tracks[ti], true);
  pushUndo();
  const gone = state.tracks[ti]; // capture before splice so we can unload its plugins
  state.tracks.splice(ti, 1);
  state.selectedTrack = Math.max(0, Math.min(state.selectedTrack, state.tracks.length - 1));
  state.selectedClip = null;
  // unload every plugin this track owned, freeing their RAM
  for (const f of gone.fx || []) await unloadFx(f.uid);
  for (const c of gone.pad?.chans || []) if (c.plugin && c.uid) await unloadFx(c.uid);
  releaseUnusedSamples(); // free the RAM of sounds only this track was using
  dropOrphans();
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  refreshPad();
}
async function duplicateTrack(ti) {
  const from = state.tracks[ti];
  if (window.collab?.recording(from)) return;
  await captureFxStates(); // plugin knobs as they are right now
  if (!state.tracks.includes(from)) return;
  pushUndo();
  const t = JSON.parse(JSON.stringify(from));
  const fresh = (slot) => { const old = slot.uid; slot.uid = newSlotId(); if (fxStates.has(old)) fxStates.set(slot.uid, fxStates.get(old)); };
  for (const f of t.fx || []) fresh(f);
  t.name = from.name + ' copy'; t.armed = false;
  let at = ti + 1;
  while (state.tracks[at]?.auto) at++;
  state.tracks.splice(at, 0, t);
  state.selectedTrack = at; state.selectedClip = null;
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  flashStatus('Duplicated ' + from.name);
}
function addTrack() {
  pushUndo();
  const n = state.tracks.length, k = songRows().length;
  state.tracks.push({
    name: `Track ${k + 1}`, color: undefined,
    volume: 0.8, pan: 0, muted: false, soloed: false, armed: false, clips: [], fx: [],
  });
  state.selectedTrack = n;
  renderTrackHeaders(); renderTimeline(); renderMixer();
  document.querySelectorAll('#track-headers .track-header')[n]?.classList.add('enter');
  document.querySelectorAll('#mixer-channels .strip')[n]?.classList.add('enter');
  engine.syncAll(state);
}
// ---------- track state import / export (.rfx — Raku FX chain) ----------
async function exportFxChain(ti) {
  const from = state.tracks[ti];
  if (!from) return;
  await captureFxStates();
  const r = await window.localdaw.fxchainPickPath(from.name);
  if (!r.ok) return;
  const data = {
    app: 'Raku Studio', format: 'fxchain', version: 1,
    track: {
      name: from.name, color: from.color, volume: from.volume, pan: from.pan,
      muted: from.muted, soloed: from.soloed, armed: from.armed,
      fx: (from.fx || []).map((f) => ({ uid: f.uid, path: f.path, name: f.name, enabled: f.enabled })),
    },
    fxStates: Object.fromEntries((from.fx || []).filter((f) => fxStates.has(f.uid)).map((f) => [f.uid, fxStates.get(f.uid)])),
  };
  const w = await window.localdaw.fxchainWrite(r.path, JSON.stringify(data, null, 2));
  if (w.ok) flashStatus('Exported track state to ' + r.name);
  else flashStatus('Export failed: ' + w.error);
}
async function importFxChain(ti) {
  const r = await window.localdaw.fxchainPickOpen();
  if (!r.ok) return;
  const rd = await window.localdaw.fxchainRead(r.path);
  if (!rd.ok) { flashStatus('Could not read that file: ' + rd.error); return; }
  let data;
  try { data = JSON.parse(rd.data); } catch (e) { flashStatus('Not a valid Raku track state'); return; }
  if (data.format !== 'fxchain' || !data.track) { flashStatus('Not a Raku track state file'); return; }
  const t = state.tracks[ti];
  if (!t) return;
  await captureFxStates();
  pushUndo();
  t.name = data.track.name || t.name;
  t.color = data.track.color ?? t.color;
  t.volume = data.track.volume ?? t.volume;
  t.pan = data.track.pan ?? t.pan;
  if (data.track.muted !== undefined) t.muted = data.track.muted;
  if (data.track.soloed !== undefined) t.soloed = data.track.soloed;
  if (data.track.armed !== undefined) t.armed = data.track.armed;
  if (Array.isArray(data.track.fx)) {
    // unload the track's current plugins before swapping in the imported chain,
    // so their native instances (and RAM) don't stay loaded forever
    for (const f of t.fx || []) await unloadFx(f.uid);
    t.fx = data.track.fx.map((f) => ({ ...f, uid: f.uid || newSlotId() }));
    if (data.fxStates) for (const f of t.fx) if (data.fxStates[f.uid]) fxStates.set(f.uid, data.fxStates[f.uid]);
  }
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  flashStatus('Imported track state');
}
// ---------- per-plugin preset import / export (.rpp — Raku Plugin Preset) ----------
async function exportPluginPreset(slot) {
  if (!slot || !slot.path) return;
  await captureFxStates();
  const state = fxStates.get(slot.uid);
  const data = {
    app: 'Raku Studio', format: 'fxpreset', version: 1,
    plugin: { path: slot.path, name: slot.name },
    state: state || null,
  };
  const r = await window.localdaw.fxpresetPickPath(slot.name);
  if (!r.ok) return;
  const w = await window.localdaw.fxpresetWrite(r.path, JSON.stringify(data, null, 2));
  if (w.ok) flashStatus('Saved preset "' + slot.name + '"');
  else flashStatus('Preset save failed: ' + w.error);
}
async function importPluginPreset(slot) {
  if (!slot) return;
  const r = await window.localdaw.fxpresetPickOpen();
  if (!r.ok) return;
  const rd = await window.localdaw.fxpresetRead(r.path);
  if (!rd.ok) { flashStatus('Could not read that file: ' + rd.error); return; }
  let data;
  try { data = JSON.parse(rd.data); } catch (e) { flashStatus('Not a valid preset'); return; }
  if (data.format !== 'fxpreset' || !data.plugin || !data.plugin.path) { flashStatus('Not a Raku plugin preset'); return; }
  if (data.plugin.path !== slot.path) { flashStatus('Preset is for a different plugin'); return; }
  await captureFxStates();
  pushUndo();
  if (data.state) fxStates.set(slot.uid, data.state);
  engine.syncAll(state);
  renderChainList();
  flashStatus('Loaded preset "' + slot.name + '"');
}
// ---------- track freeze / bounce to audio ----------
async function freezeTrack(ti) {
  const t = state.tracks[ti];
  if (!t || t.frozen) return;
  if (window.collab?.recording(t)) return;
  await captureFxStates();
  pushUndo();
  // stash original state so unfreeze can restore it
  t.frozenClips = t.clips.map((c) => ({ ...c }));
  t.frozenFx = t.fx ? t.fx.map((f) => ({ ...f })) : [];
  t.frozenVolume = t.volume; t.frozenPan = t.pan;
  // mute every other track, clear master fx so only this track renders
  const savedSolo = new Set(), savedMute = new Set();
  state.tracks.forEach((s, i) => {
    if (i !== ti) { savedMute.add(i); s.muted = true; }
    if (s.soloed) { savedSolo.add(i); s.soloed = false; }
  });
  const savedMasterFx = state.masterFx; state.masterFx = [];
  try {
    engine.syncAll(state);
    const buf = await engine.renderProject(() => {}); // full-song offline render
    const wav = engine.encodeWav(buf);
    const s = await engine.addSample(wav);
    // frozen clip spans the track's whole content
    const first = Math.min(...t.clips.map((c) => c.start)), last = Math.max(...t.clips.map((c) => c.start + c.len));
    t.clips = [{ name: t.name + ' (frozen)', sample: s.id, start: first, len: Math.max(0.1, last - first), gain: 1 }];
    t.frozen = true;
    t.fx = []; // baked in
    renderTrackHeaders(); renderTimeline(); renderMixer();
    engine.syncAll(state);
    flashStatus('Froze ' + t.name);
  } finally {
    // restore everything
    state.masterFx = savedMasterFx;
    state.tracks.forEach((s, i) => { s.muted = savedMute.has(i); s.soloed = savedSolo.has(i); });
    engine.syncAll(state);
  }
}
async function unfreezeTrack(ti) {
  const t = state.tracks[ti];
  if (!t || !t.frozen) return;
  pushUndo();
  t.clips = t.frozenClips; t.fx = t.frozenFx;
  t.volume = t.frozenVolume ?? t.volume; t.pan = t.frozenPan ?? t.pan;
  delete t.frozen; delete t.frozenClips; delete t.frozenFx; delete t.frozenVolume; delete t.frozenPan;
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  flashStatus('Unfroze ' + t.name);
}
let clipboard = null; // { clips: [{ clip, at, row, pad }], tracks }

// ---------- project IO ----------
let projectPath = null; // the file it is saved in; none yet = it asks
const nameOf = (path) => (path.split(/[\\/]/).pop() || '').replace(/(\.raku|(\.localdaw)?\.json)$/i, '');
// path null = the autosave. Sounds first, and only those that are not there yet
async function writeProject(path, name) {
  await captureFxStates();
  const data = serialize(name), at = edits;
  const specs = projectSounds().map((id) => { const e = sampleStore.get(id); if (!e?.bytes) return null; // its raw bytes were freed: it cannot be embedded again
    return { id, ext: e.ext, size: e.bytes.byteLength };
  }).filter(Boolean), bytes = new Map(specs.map(({ id }) => [id, sampleStore.get(id).bytes]));
  const must = (r) => { if (!r.ok) throw new Error(r.error || 'unknown'); return r; };
  const missing = new Set(must(await window.localdaw.missingAssets(path, specs)).ids);
  for (const { id, ext } of specs) if (missing.has(id)) must(await window.localdaw.writeAsset(path, id, ext, bytes.get(id)));
  must(await window.localdaw.writeProject(path, data, specs));
  return { at, sounds: missing.size };
}
let saving = null;
// Saves right away to its file. Asks where the first time, after a new name, for Save As, and for a project
// from before .raku files (that one is left as it was)
function saveProject(as = false) {
  saving ||= saveNow(as).finally(() => { saving = null; });
  return saving;
}
async function saveNow(as) {
  const guest = !!window.collab?.guest; // someone else's project: always a copy
  let path = !as && !guest && /\.raku$/i.test(projectPath || '') && nameOf(projectPath) === state.projectName ? projectPath : null;
  if (!path) {
    const r = await window.localdaw.pickProjectPath(state.projectName, guest ? null : projectPath);
    if (!r.ok) { if (r.error) flashStatus('Save failed: ' + r.error); return false; }
    ({ path } = r);
  }
  const which = projectNo;
  try {
    const { at } = await writeProject(path, nameOf(path));
    if (guest) { flashStatus('Saved a copy to ' + path); return true; }
    if (which !== projectNo) return true; // another one was opened meanwhile
    projectPath = path;
    state.projectName = nameOf(path);
    if (edits === at) markClean(); // (changed while it was saving: still unsaved)
    renderProjectTitle();
    flashStatus('Saved to ' + path);
    return true;
  } catch (err) {
    flashStatus('Save failed: ' + err.message);
    return false;
  }
}
let projectNo = 0;
// from here on it is a different project: undo must not bring the last one back into this one's file
function freshProject(path) {
  projectNo++;
  projectPath = path || null;
  undoStack.length = redoStack.length = 0;
}
// load parsed project JSON into state + UI; returns sample restore stats
async function applyProjectData(data, path) {
  if (!Array.isArray(data?.tracks)) throw new Error('this is not a Raku project');
  closeChain(); closeLibrary(); releaseTypingKeys(); closePad();
  state.tracks = data.tracks || [];
  state.library = [];
  state.masterFx = Array.isArray(data.masterFx) ? data.masterFx : [];
  fxStates.clear(); // old project's plugin states are gone
  sampleStore.clear(); sampleStoreOrder.length = 0; // old project's raw audio bytes are gone
  engine.dropAllSamples(); // and its decoded copies from the engine cache
  for (const [k, v] of Object.entries(data.fxStates || {})) fxStates.set(k, v);
  engine.resetFx();
  state.bpm = data.bpm || 120;
  state.snap = data.snap || '1/4';
  state.loop = data.loop ?? true;
  state.loopRange = loopFrom(data);
  state.masterVolume = Math.min(FADER_MAX, Math.max(0, data.master ?? 1));
  engine.setMasterVolume(state.masterVolume);
  state.selectedTrack = 0; state.selectedClip = null;
  state.projectName = nameOf(path) || 'Untitled Project';
  freshProject(path);
  lostSounds = {};
  markClean();
  showBpm();
  $('snap-select').value = state.snap;
  $('btn-loop').classList.toggle('on', state.loop);
  engine.setBpm(state.bpm); engine.setLoop(state.loop, state.loopRange);
  renderProjectTitle(); renderRuler(); renderTimeline();
  renderTrackHeaders(); renderMixer(); updateTimeDisplay();
  engine.syncAll(state);
  engine.invalidateFx?.(); // new project = new bounce

  // restore the sounds saved with it
  const specs = Object.keys(data.samples || {}).map((id) => ({ id, ext: data.samples[id].ext }));
  let restored = 0;
  if (specs.length) {
    const ar = await window.localdaw.readAssets(path, specs);
    if (ar.ok) {
      for (const f of ar.found) {
        const u8 = new Uint8Array(f.data);
        const bytes = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
        try {
          const meta = await engine.restoreSample(f.id, bytes.slice(0)); // decoding uses up what it gets, and saving needs it again
          sampleStore.set(f.id, { bytes, ext: data.samples[f.id].ext, name: data.samples[f.id].name || 'Audio', duration: meta.duration });
          state.library.push(f.id);
          restored++;
        } catch (_) { /* leave this one missing */ }
      }
    }
  }
  for (const { id } of specs) if (!sampleStore.has(id)) lostSounds[id] = data.samples[id];
  if (specs.length) { renderTimeline(); engine.refreshEvents(); } // now with their sound
  const missing = state.tracks.reduce((n, t) =>
    n + t.clips.filter((c) => c.sample && !engine.hasSample(c.sample)).length, 0);
  return { restored, missing };
}

async function openProject() {
  if (window.collab?.mayLeave() === false) return false;
  if (state.dirty && !confirm('Discard unsaved changes?')) return false;
  const res = await window.localdaw.openProject();
  if (!res.ok) { if (res.error) flashStatus('Could not open project: ' + res.error); return false; }
  try {
    const data = JSON.parse(res.data);
    const r = await applyProjectData(data, res.path);
    flashStatus(r.missing
      ? `Opened — warning: ${r.missing} audio clip${r.missing > 1 ? 's' : ''} missing its file`
      : 'Opened ' + res.path + (r.restored ? ` (${r.restored} sample${r.restored > 1 ? 's' : ''} restored)` : ''));
    return true;
  } catch (err) {
    flashStatus('Could not read project: ' + err.message);
    return false;
  }
}
async function recoverAutosaveProject() {
  if (window.collab?.mayLeave() === false) return;
  if (state.dirty && !confirm('Discard unsaved changes?')) return;
  const res = await window.localdaw.recoverAutosave();
  if (!res.ok) return flashStatus('No autosave found');
  try {
    const data = JSON.parse(res.data);
    const inMemory = [...sampleStore.keys()]; // older autosaves have no sounds of their own
    const r = await applyProjectData(data, res.path);
    state.library.push(...Object.keys(data.samples || {}).filter((id) => inMemory.includes(id) && !state.library.includes(id)));
    freshProject(null); // it asks where to save it
    state.projectName = data.name || 'Recovered Project';
    markDirty();
    if (r.missing) return flashStatus(`Recovered autosave, but ${r.missing} audio clip${r.missing > 1 ? 's are' : ' is'} missing its file`);
    flashStatus('Recovered autosave — save it to keep it');
  } catch (err) {
    flashStatus('Could not read autosave: ' + err.message);
  }
}
function newProject() {
  if (window.collab?.mayLeave() === false) return;
  if (state.dirty && !confirm('Discard unsaved changes?')) return;
  closeChain(); closeLibrary(); releaseTypingKeys(); closePad();
  state.masterFx = [];
  state.library = [];
  state.tracks = [{ name: 'Track 1', color: undefined, volume: 0.8, pan: 0, muted: false, soloed: false, armed: false, clips: [] }];
  state.projectName = 'Untitled Project';
  freshProject(null);
  lostSounds = {};
  fxStates.clear(); // every plugin is gone: drop their saved knob states too
  sampleStore.clear(); sampleStoreOrder.length = 0; // drop every imported sound's raw bytes
  engine.dropAllSamples(); // and the engine's decoded copies of them
  markClean();
  state.selectedTrack = 0; state.selectedClip = null;
  state.playheadBeat = 0;
  state.loop = false; state.loopRange = loopFrom({});
  $('btn-loop').classList.remove('on');
  engine.setLoop(false, state.loopRange); renderRuler();
  state.masterVolume = 1; engine.setMasterVolume(1);
  wrapEl.scrollLeft = 0; wrapEl.scrollTop = 0;
  renderProjectTitle(); renderTrackHeaders(); renderTimeline(); renderMixer();
  updateTimeDisplay();
  engine.resetFx();
  engine.syncAll(state);
  flashStatus('New project');
}

// ---------- audio import (file dialog + drag-and-drop) ----------
// raw bytes of every sound, kept so saves can write them out again
const sampleStore = new Map(); // id -> { bytes, ext, name, duration }
const MAX_SAMPLE_STORE_BYTES = 256 * 1024 * 1024; // cap raw sample memory (256 MB)
const sampleStoreOrder = []; // LRU: least-recently-used first, most-recently-used last
function sampleStoreTouch(id) {
  const i = sampleStoreOrder.indexOf(id);
  if (i >= 0) sampleStoreOrder.splice(i, 1);
  sampleStoreOrder.push(id);
}
// drop raw bytes for sounds no longer in the project, oldest first, until under the cap
function evictSampleStore() {
  let total = 0;
  for (const id of sampleStore.keys()) total += (sampleStore.get(id)?.bytes?.byteLength || 0);
  const used = new Set(projectSounds());
  for (const id of sampleStoreOrder) {
    if (total <= MAX_SAMPLE_STORE_BYTES) break;
    if (used.has(id)) continue; // still in the project: never evict
    if (sampleStore.has(id)) {
      total -= (sampleStore.get(id)?.bytes?.byteLength || 0);
      sampleStore.delete(id);
    }
  }
}
// the library, plus anything a clip still uses (undo can bring those back)
function projectSounds() {
  const used = state.tracks.flatMap((t) => [...t.clips, ...(t.pad?.chans || [])]).map((c) => c.sample);
  return [...new Set([...state.library, ...used])].filter((id) => sampleStore.has(id));
}
// a sound is no longer used anywhere in the project: free its raw bytes now,
// and tell the engine to drop its decoded copy too, instead of leaving both
// cached until the 256 MB / 512 MB caches fill up. The entry keeps its name
// and duration so library rows and undo keep showing it; the source file on
// disk is untouched. Ctrl+Z restores where a sound was used, but its audio
// has to be re-imported from that file.
function releaseUnusedSamples() {
  const used = new Set(projectSounds());
  for (const id of [...sampleStore.keys()]) {
    if (used.has(id)) continue;
    const entry = sampleStore.get(id);
    if (!entry || entry.bytes === null) continue;
    engine.dropSample?.(id);
    entry.bytes = null;
  }
}

async function importAudioFile() {
  const res = await window.localdaw.importAudio();
  if (!res.ok) return res.error && flashStatus('Could not open that file: ' + res.error);
  const [f] = res.files;
  await placeSampleClip(new Uint8Array(f.data).buffer, f.name, null, null, f.ext);
}

// ---------- MIDI: Standard MIDI File (.mid) import / export ----------

// read a variable-length quantity (7 bits per byte, high bit = more follows)
function readVLU(buf, off) {
  let val = 0, b;
  for (let i = 0; i < 4; i++) {
    b = buf[off++];
    val = (val << 7) | (b & 0x7f);
    if (!(b & 0x80)) return { val, off };
  }
  return { val, off };
}

// write a variable-length quantity into a byte array
function writeVLU(out, val) {
  const tmp = [];
  do { tmp.push(val & 0x7f); val >>= 7; } while (val > 0);
  for (let i = tmp.length - 1; i >= 0; i--) {
    out.push(i > 0 ? tmp[i] | 0x80 : tmp[i]);
  }
}

// parse SMF bytes into { ticksPerBeat, bpm, tracks: [{ name, notes: [{ t, d, k, v }] }] }
function parseMidi(data) {
  const buf = new Uint8Array(data);
  let off = 0;
  const peekStr = (n) => String.fromCharCode(...buf.slice(off, off + n));
  const readU16 = () => (buf[off] << 8) | buf[off + 1];
  const readU32 = () => (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];

  if (peekStr(4) !== 'MThd') throw new Error('Not a MIDI file');
  off += 4;
  const hdrLen = readU32(); off += 4;
  const format = readU16(); off += 2;
  const ntracks = readU16(); off += 2;
  const division = readU16(); off += 2;
  const ticksPerBeat = division & 0x8000 ? 960 : division; // SMPTE unsupported: default

  const tracks = [];
  for (let i = 0; i < ntracks; i++) {
    if (peekStr(4) !== 'MTrk') throw new Error('Bad MTrk chunk');
    off += 4;
    const trkLen = readU32(); off += 4;
    const end = off + trkLen;
    let absTime = 0, lastStatus = 0;
    const notesOn = new Map(); // channel*128+key -> { tick, vel }
    const notes = []; // { t, d, k, v }
    let name = 'MIDI Track';

    while (off < end) {
      const { val: delta, off: noff } = readVLU(buf, off);
      absTime += delta;
      off = noff;
      let status = buf[off];
      if (status & 0x80) { off++; lastStatus = status; }
      if ((status & 0xf0) === 0xf0) {
        if (status === 0xff) { // meta event
          const metaType = buf[off++];
          const { val: metaLen, off: mloff } = readVLU(buf, off);
          off = mloff;
          if (metaType === 0x2f) break; // end of track
          if (metaType === 0x03) { name = String.fromCharCode(...buf.slice(off, off + metaLen)); }
          if (metaType === 0x51 && metaLen >= 3) { // tempo
            const usPerBeat = (buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2];
            const bpm = 60000000 / usPerBeat;
            state.bpm = bpm;
          }
          off += metaLen;
        } else if (status === 0xf0 || status === 0xf7) { // sysex
          const { val: syxLen, off: syloff } = readVLU(buf, off);
          off = syloff + syxLen;
        } else {
          off++; // skip unknown system byte
        }
      } else {
        const channel = status & 0x0f;
        const type = status & 0xf0;
        let d1, d2;
        if (type === 0xc0 || type === 0xd0) { d1 = buf[off++]; }
        else { d1 = buf[off++]; d2 = buf[off++]; }
        if (type === 0x80) { // note off
          const k = notesOn.get(channel * 128 + d1);
          if (k) { notes.push({ t: k.t / ticksPerBeat, d: (absTime - k.t) / ticksPerBeat, k: d1, v: k.v }); notesOn.delete(channel * 128 + d1); }
        } else if (type === 0x90) { // note on / off
          if (d2 === 0) { // note on with vel 0 = note off
            const k = notesOn.get(channel * 128 + d1);
            if (k) { notes.push({ t: k.t / ticksPerBeat, d: (absTime - k.t) / ticksPerBeat, k: d1, v: k.v }); notesOn.delete(channel * 128 + d1); }
          } else {
            notesOn.set(channel * 128 + d1, { t: absTime, v: d2 / 127 });
          }
        } else if (type === 0xc0) { // program change: set track name hint
          if (!name || name === 'MIDI Track') name = 'MIDI Ch ' + (channel + 1);
        }
      }
    }
    // close any still-open notes at end of track
    for (const [ck, k] of notesOn) { notes.push({ t: k.t / ticksPerBeat, d: 1 / ticksPerBeat, k: ck % 128, v: k.v }); }
    if (notes.length) tracks.push({ name, notes });
  }
  return { ticksPerBeat, tracks };
}

async function importMidi() {
  const res = await window.localdaw.midiPickOpen();
  if (!res.ok) return res.error && flashStatus('Could not open that file: ' + res.error);
  try {
    const parsed = parseMidi(res.data);
    pushUndo();
    let added = 0;
    for (const trk of parsed.tracks) {
      const track = { name: trk.name || 'MIDI Track', color: state.tracks.length % 8, volume: 0.8, pan: 0, muted: false, soloed: false, armed: false, fx: [], pad: { id: newSlotId(), bars: 1, chans: [] }, clips: [] };
      const chan = { id: newSlotId(), name: trk.name, vol: 1, pan: 0, muted: false, color: 0, notes: [], plugin: false };
      track.pad.chans.push(chan);
      // find the span of notes to size the pad
      if (trk.notes.length) {
        const last = Math.max(...trk.notes.map((n) => n.t + n.d));
        track.pad.bars = Math.ceil(last / 4) || 1;
        chan.notes = trk.notes.map((n) => ({ ...n }));
        track.clips.push({ name: trk.name, pad: true, start: 0, len: track.pad.bars * 4, phase: 0, seed: 1 });
      }
      state.tracks.push(track);
      added++;
    }
    state.selectedTrack = state.tracks.length - 1;
    state.selectedClip = null;
    renderTrackHeaders(); renderTimeline(); renderMixer();
    engine.syncAll(state);
    invalidate();
    flashStatus(`Imported ${added} MIDI track${added !== 1 ? 's' : ''}`);
  } catch (err) {
    flashStatus('Could not read MIDI file: ' + err.message);
  }
}

async function exportMidiFile() {
  const mtracks = state.tracks.filter((t) => t.pad && t.pad.chans.some((c) => c.notes.length));
  if (!mtracks.length) return flashStatus('No MIDI notes to export');
  try {
    const res = await window.localdaw.midiPickSave(state.projectName || 'Raku Project');
    if (!res.ok) return;
    const midiBytes = buildMidi(mtracks, 960);
    const writeRes = await window.localdaw.midiWrite(res.path, Array.from(midiBytes));
    if (!writeRes.ok) return flashStatus('Could not write MIDI file: ' + writeRes.error);
    flashStatus(`Exported ${mtracks.length} MIDI track${mtracks.length !== 1 ? 's' : ''}`);
  } catch (err) {
    flashStatus('Could not export MIDI: ' + err.message);
  }
}

function buildMidi(tracks, tpb) {
  const out = [];
  const wr = (b) => out.push(b);
  const wrStr = (s) => { for (let i = 0; i < s.length; i++) wr(s.charCodeAt(i)); };
  const wrU16 = (v) => { wr(v >> 8); wr(v & 0xff); };
  const wrU32 = (v) => { wr(v >> 24); wr((v >> 16) & 0xff); wr((v >> 8) & 0xff); wr(v & 0xff); };

  // MThd
  wrStr('MThd'); wrU32(6); wrU16(1); wrU16(tracks.length); wrU16(tpb);
  // tempo meta event (microseconds per beat)
  const usPerBeat = Math.round(60000000 / state.bpm);
  const tempoTrack = [];
  writeVLU(tempoTrack, 0); // delta 0
  tempoTrack.push(0xff, 0x51, 3);
  tempoTrack.push((usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff);
  writeVLU(tempoTrack, 0);
  tempoTrack.push(0xff, 0x2f, 0); // end of track
  // MTrk: tempo track
  wrStr('MTrk'); wrU32(tempoTrack.length); out.push(...tempoTrack);

  for (const track of tracks) {
    const events = [];
    const addEvent = (delta, ...bytes) => { writeVLU(events, delta); events.push(...bytes); };
    let lastTick = 0;

    // track name meta
    const nameBytes = new TextEncoder().encode(track.name || 'MIDI Track');
    addEvent(0, 0xff, 0x03, nameBytes.length, ...nameBytes);

    // program change per channel
    const chans = track.pad.chans.filter((c) => c.notes.length);
    chans.forEach((c, i) => {
      addEvent(0, 0xc0 | i, 0); // program 0 on channel i
    });

    // collect all note on/off events
    const noteEvents = [];
    chans.forEach((c, ci) => {
      c.notes.forEach((n) => {
        const onTick = Math.round(n.t * tpb);
        const offTick = Math.round((n.t + n.d) * tpb);
        const vel = Math.round((n.v || 0.8) * 127);
        noteEvents.push({ tick: onTick, type: 0x90 | ci, key: n.k, vel });
        noteEvents.push({ tick: offTick, type: 0x80 | ci, key: n.k, vel: 0 });
      });
    });
    noteEvents.sort((a, b) => a.tick - b.tick);

    for (const ev of noteEvents) {
      addEvent(ev.tick - lastTick, ev.type, ev.key, ev.vel);
      lastTick = ev.tick;
    }

    // end of track
    addEvent(0, 0xff, 0x2f, 0);

    wrStr('MTrk'); wrU32(events.length); out.push(...events);
  }

  return new Uint8Array(out);
}

async function exportMidiFile() {
  const mtracks = state.tracks.filter((t) => t.pad && t.pad.chans.some((c) => c.notes.length));
  if (!mtracks.length) return flashStatus('No MIDI notes to export');
  try {
    const res = await window.localdaw.midiPickSave({ name: state.projectName || 'Raku Project' });
    if (!res.ok) return;
    const midiBytes = buildMidi(mtracks, 960);
    const writeRes = await window.localdaw.midiWrite({ path: res.path, buffer: Array.from(midiBytes) });
    if (!writeRes.ok) return flashStatus('Could not write MIDI file: ' + writeRes.error);
    flashStatus(`Exported ${mtracks.length} MIDI track${mtracks.length !== 1 ? 's' : ''}`);
  } catch (err) {
    flashStatus('Could not export MIDI: ' + err.message);
  }
}

// decode a sound and remember it; returns its id, or null
async function storeSound(arrayBuffer, name, ext) {
  const bytes = arrayBuffer.slice(0); // decoding uses up the original
  try {
    const s = await engine.addSample(arrayBuffer);
    sampleStore.set(s.id, { bytes, ext: ext || 'wav', name, duration: s.duration });
    sampleStoreTouch(s.id);
    evictSampleStore(); // drop raw bytes of sounds no longer in the project
    return s.id;
  } catch (err) {
    flashStatus('Could not read ' + name + ': this audio format is not supported');
    return null;
  }
}

// put a sound on one or more tracks (recordings land on every armed one)
// clear a stretch of a track: clips inside go, clips reaching in are cut
function clearStretch(track, from, to) {
  const T = songTempo(), SLIVER = 0.03;
  track.clips = track.clips.flatMap((c) => {
    const end = c.start + c.len;
    if (end <= from || c.start >= to) return [c];
    const keep = [];
    if (from - c.start > SLIVER) keep.push({ ...c, len: from - c.start, fadeOut: 0 });
    if (end - to > SLIVER) {
      const right = { ...c, start: to, len: end - to, fadeIn: 0 };
      if (c.sample) right.offsetSec = (c.offsetSec || 0) + T.between(c.start, to);
      if (c.pad) right.phase = (c.phase || 0) + (to - c.start);
      keep.push(right);
    }
    return keep;
  });
}
// A recording comes with a Map (row → how long that track took part) and takes
// the place of what was on the track before.
function placeSound(id, trackIdx, startBeat) {
  const over = trackIdx instanceof Map ? trackIdx : null;
  const { name, duration } = sampleStore.get(id);
  const targets = [over ? [...over.keys()] : trackIdx ?? state.selectedTrack].flat().map((i) => state.tracks[soundRow(i)]).filter(Boolean);
  if (!targets.length) { flashStatus('Add a track first'); return false; }
  // clip length = the sound's length in beats, rounded up to the 16th
  const start = startBeat ?? snapBeats(state.playheadBeat);
  const exact = songTempo().long(start, duration);
  const whole = over ? exact : Math.max(0.25, Math.ceil(exact * 4 - 1e-3) / 4);
  if (over) state.selectedClip = null;
  for (const track of targets) {
    const len = over ? Math.min(whole, over.get(state.tracks.indexOf(track)).len ?? whole) : whole;
    if (len < 0.03) continue;
    if (over) clearStretch(track, start, start + len);
    track.clips.push({ name, start, len, sample: id, seed: 1 });
    setBrush(track.clips.at(-1), track);
  }
  renderTimeline(); updateStats();
  engine.refreshEvents();
  return true;
}

// trackIdx: one track, or a list (the same take lands on each)
async function placeSampleClip(arrayBuffer, name, trackIdx, startBeat, ext) {
  flashStatus('Loading ' + name + '…');
  window.collab?.hold(1); // the tracks stay in their places meanwhile
  const id = await storeSound(arrayBuffer, name, ext);
  window.collab?.hold(-1);
  if (!id) return;
  pushUndo();
  state.library.push(id);
  if (trackIdx instanceof Map && !trackIdx.size) return flashStatus('That track is gone. The recording is in your Library');
  if (!placeSound(id, trackIdx, startBeat)) return;
  flashStatus(`Added ${name} (${sampleStore.get(id).duration.toFixed(2)}s)`);
}

// drop audio files straight onto the timeline, or into the library window
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', async (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  const read = async (f) => ({ data: await f.arrayBuffer(), name: f.name.replace(/\.[^.]+$/, ''), ext: (f.name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() });
  if (e.target.closest?.('.pad-win')) return addFilesToPad(await Promise.all(files.map(read)));
  if (e.target.closest?.('.lib-win')) return addToLibrary(await Promise.all(files.map(read)));
  const rowEl = e.target.closest?.('.t-row');
  const ti = soundRow(rowEl ? +rowEl.dataset.track : state.selectedTrack);
  const startBeat = beatAt(e.clientX);
  const track = state.tracks[ti], f = await read(files[0]);
  await placeSampleClip(f.data, f.name, track ? state.tracks.indexOf(track) : ti, startBeat, f.ext);
});
const beatAt = (clientX) => snapBeats(Math.max(0, (clientX - wrapEl.getBoundingClientRect().left + wrapEl.scrollLeft) / state.pxPerBeat));

// ---------- library: every sound in the project ----------
let lib = null; // { el, listEl, playing }
const PLAY_ICON = '<svg width="9" height="10" viewBox="0 0 9 10"><path d="M1 .8v8.4c0 .4.4.6.7.4l6.6-4.2c.3-.2.3-.6 0-.8L1.7.4C1.4.2 1 .4 1 .8z" fill="currentColor"/></svg>';
const PAUSE_ICON = '<svg width="8" height="10" viewBox="0 0 8 10"><path d="M2 1h1.5v8H2zM4.5 1h1.5v8H4.5z" fill="currentColor"/></svg>';
const STOP_ICON = '<svg width="8" height="8" viewBox="0 0 8 8"><rect width="8" height="8" rx="1" fill="currentColor"/></svg>';
const CLOSE_ICON = '<svg width="8" height="8" viewBox="0 0 10 10"><path d="M1 1l8 8M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const lengthText = (s) => (s < 60 ? s.toFixed(1) + 's' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);

function closeLibrary() {
  if (!lib) return;
  const { el, playing } = lib;
  lib = null;
  if (playing) engine.preview(null);
  $('btn-library').classList.remove('open');
  fadeOut(el);
}
function openLibrary() {
  closeChain(); closePopup();
  const el = document.createElement('div');
  el.className = 'lib-win';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Library');
  el.innerHTML = `
    <div class="chain-head"><span class="chain-title">Library</span><span class="chain-total"></span>
      <button class="btn lib-add" type="button">+ Add Audio</button></div>
    <div class="lib-list"></div>`;
  document.body.appendChild(el);
  const btn = $('btn-library'), a = btn.getBoundingClientRect();
  el.style.left = Math.max(12, Math.min(innerWidth - el.offsetWidth - 12, a.left - 14)) + 'px';
  el.style.top = $('control-bar').getBoundingClientRect().bottom + 6 + 'px'; // hangs from its button, however many sounds there are
  const libResize = document.createElement('div');
  libResize.className = 'resize-handle';
  el.appendChild(libResize);
  makeDraggable(el, el.querySelector('.chain-head'));
  makeResizable(el, libResize, { minW: 300, minH: 180, maxW: 700, maxH: 800 });
  btn.classList.add('open');
  lib = { el, listEl: el.querySelector('.lib-list'), playing: null };
  el.querySelector('.lib-add').addEventListener('click', async () => {
    const res = await window.localdaw.importAudio(true);
    if (res.ok) addToLibrary(res.files.map((f) => ({ ...f, data: new Uint8Array(f.data).buffer })));
    else if (res.error) flashStatus('Could not open that file: ' + res.error);
  });
  refreshLibrary();
}
$('btn-library').addEventListener('click', () => (lib ? closeLibrary() : openLibrary()));
document.addEventListener('pointerdown', (e) => {
  if (lib && !lib.el.contains(e.target) && !e.target.closest('#btn-library')) closeLibrary();
});

async function addToLibrary(files) {
  const ids = [];
  for (const f of files) {
    flashStatus('Loading ' + f.name + '…');
    const id = await storeSound(f.data, f.name, f.ext);
    if (id) ids.push(id);
  }
  if (!ids.length) return;
  pushUndo();
  state.library.push(...ids);
  refreshLibrary();
  flashStatus(ids.length === 1 ? 'Added ' + sampleStore.get(ids[0]).name : `Added ${ids.length} sounds`);
  lib?.listEl.scrollTo({ top: lib.listEl.scrollHeight, behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
}

function refreshLibrary() {
  if (!lib) return;
  const ids = projectSounds();
  lib.el.querySelector('.chain-total').textContent = ids.length === 1 ? '1 sound' : ids.length + ' sounds';
  const old = new Map([...lib.listEl.querySelectorAll('.lib-row')].map((r) => [r.dataset.id, r]));
  if (!ids.length) {
    const d = document.createElement('div');
    d.className = 'chain-empty';
    d.textContent = 'Nothing here yet. Add audio, drop files in, or record something.';
    lib.listEl.replaceChildren(d);
    return;
  }
  const uses = new Map();
  for (const t of state.tracks) for (const c of [...t.clips, ...(t.pad?.chans || [])]) if (c.sample) uses.set(c.sample, (uses.get(c.sample) || 0) + 1);
  lib.listEl.replaceChildren(...ids.map((id) => {
    const row = old.get(id) || libraryRow(id);
    const n = uses.get(id) || 0;
    row.querySelector('.lib-uses').textContent = n ? `used ${n}×` : 'not used';
    return row;
  }));
}

function libraryRow(id) {
  const { name, duration } = sampleStore.get(id);
  const row = document.createElement('div');
  row.className = 'lib-row';
  row.dataset.id = id;
  row.title = 'Drag onto a track, or double-click to put it at the playhead';
  row.innerHTML = `<button class="lib-play" type="button" title="Listen">${PLAY_ICON}</button>
    <div class="lib-text"><div class="lib-name"></div><div class="lib-info"><span></span><span class="lib-uses"></span></div></div>
    <canvas></canvas><button class="lib-del" type="button" title="Delete from the project">${CLOSE_ICON}</button>`;
  row.querySelector('.lib-name').textContent = name;
  row.querySelector('.lib-info span').textContent = lengthText(duration);
  row.querySelector('.lib-play').setAttribute('aria-label', 'Listen to ' + name);
  row.querySelector('.lib-del').setAttribute('aria-label', 'Delete ' + name);
  // small waveform
  const W = 84, H = 22, g = fitCanvas(row.querySelector('canvas'), W, H), wave = engine.getWave(id);
  g.fillStyle = cssVar('--text-dim');
  if (wave) {
    const lo = new Float32Array(1), hi = new Float32Array(1), step = wave.length / (W / 2);
    for (let i = 0; i < W / 2; i++) {
      wave.range(i * step, (i + 1) * step, lo, hi, 0);
      const a = Math.min(1, Math.max(-lo[0], hi[0])) * (H - 2);
      g.fillRect(i * 2, (H - Math.max(1, a)) / 2, 1, Math.max(1, a));
    }
  }
  row.querySelector('.lib-play').addEventListener('click', () => {
    const on = lib.playing !== id;
    engine.preview(on ? id : null);
    lib.playing = on ? id : null;
    showPreview(); invalidate();
  });
  row.querySelector('.lib-del').addEventListener('click', () => deleteSound(id, row));
  row.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    pushUndo();
    if (placeSound(id, null, null)) flashStatus('Added ' + name + ' at the playhead');
  });
  row.addEventListener('pointerdown', (e) => dragSound(e, id, row));
  return row;
}
function showPreview() {
  lib?.listEl.querySelectorAll('.lib-row').forEach((r) => {
    const on = r.dataset.id === lib.playing;
    if (r.classList.contains('on') === on) return;
    r.classList.toggle('on', on);
    r.querySelector('.lib-play').innerHTML = on ? STOP_ICON : PLAY_ICON;
  });
}

async function deleteSound(id, row) {
  if (row._gone) return;
  row._gone = true;
  if (lib.playing === id) { engine.preview(null); lib.playing = null; }
  row.style.pointerEvents = 'none';
  await animate(row, [{ opacity: 1, height: row.offsetHeight + 'px' }, { opacity: 0, height: '0px' }], 160);
  pushUndo(); // the sound itself stays in memory, so undo brings it all back
  let clips = 0;
  for (const t of state.tracks) {
    const keep = t.clips.filter((c) => c.sample !== id);
    clips += t.clips.length - keep.length;
    t.clips = keep;
    if (t.pad) t.pad.chans = t.pad.chans.filter((c) => c.sample !== id);
  }
  state.library = state.library.filter((x) => x !== id);
  state.selectedClip = null;
  row.remove();
  releaseUnusedSamples(); // free this sound's RAM now, not when the cache fills up
  if (dropOrphans()) renderTrackHeaders();
  renderTimeline(); updateStats();
  engine.refreshEvents();
  refreshPad();
  flashStatus(`Deleted ${sampleStore.get(id).name}${clips ? ` and its ${clips} clip${clips > 1 ? 's' : ''}` : ''}. Ctrl+Z brings it back`);
}

// drag a sound out of the window and onto a track
function dragSound(e, id, row) {
  if (e.button !== 0 || e.target.closest('button')) return;
  const x0 = e.clientX, y0 = e.clientY;
  let ghost = null, spot = null, lit = null, onPad = false; // onPad: over the open pad window
  const move = (ev) => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
      ghost = document.createElement('div');
      ghost.className = 'lib-ghost';
      ghost.textContent = sampleStore.get(id).name;
      document.body.appendChild(ghost);
      lib?.el.classList.add('aside'); // out of the way while aiming
    }
    ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 10}px)`;
    const b = wrapEl.getBoundingClientRect();
    const p = padWin?.el.getBoundingClientRect();
    onPad = !!p && ev.clientX >= p.left && ev.clientX <= p.right && ev.clientY >= p.top && ev.clientY <= p.bottom;
    const over = !onPad && ev.clientX >= b.left && ev.clientX <= b.right && ev.clientY >= b.top && ev.clientY <= b.bottom && state.tracks.length;
    const ti = over ? soundRow(Math.max(0, Math.min(state.tracks.length - 1, Math.floor((ev.clientY - b.top + wrapEl.scrollTop) / ROW_H)))) : -1;
    spot = over && ti >= 0 ? { ti, beat: beatAt(ev.clientX) } : null;
    lit?.classList.remove('drop');
    lit = over ? $('timeline').children[ti] : null;
    lit?.classList.add('drop');
    if (spot) showSnapHint(spot.beat); else $('snap-hint').style.display = 'none';
  };
  const end = (ev) => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    ghost?.remove();
    lit?.classList.remove('drop');
    $('snap-hint').style.display = 'none';
    lib?.el.classList.remove('aside');
    if (ghost && onPad && ev.type === 'pointerup') return addDrum(id, sampleStore.get(id).name);
    if (!ghost || !spot || ev.type !== 'pointerup') return;
    pushUndo();
    placeSound(id, spot.ti, spot.beat);
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
}

// ---------- export (options menu → FL-style render, celebratory finish) ----------
let exportCanceled = false;

function exportDuration() {
  return songTempo().sec(engine.contentBeats()) + 1.5;
}

const EXPORT_AS = { wav: '44.1 kHz · 16-bit stereo', mp3: '44.1 kHz stereo · 320 kbps', flac: '44.1 kHz · 16-bit stereo', m4a: '44.1 kHz stereo · 256 kbps' };
function exportAudio() {
  if (!engine.contentBeats()) return flashStatus('Nothing to export yet — add some audio first');
  exportCanceled = false;
  const dur = exportDuration();
  const wavMb = (dur * 44100 * 4) / 1048576;
  const flacMb = wavMb * 0.52;

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay export-overlay';
  overlay.innerHTML = `
    <div class="modal export-modal">
      <h2>Export Audio</h2>
      <div class="export-opts">
        <button class="export-opt selected" data-fmt="wav" type="button">
          <div class="export-opt-name">WAV</div>
          <div class="export-opt-sub">Uncompressed · ~${wavMb.toFixed(1)} MB</div>
        </button>
        <button class="export-opt" data-fmt="mp3" type="button">
          <div class="export-opt-name">MP3</div>
          <div class="export-opt-sub">Small · ~${(dur * 320000 / 8 / 1048576).toFixed(1)} MB</div>
        </button>
        <button class="export-opt" data-fmt="flac" type="button">
          <div class="export-opt-name">FLAC</div>
          <div class="export-opt-sub">Lossless · ~${flacMb.toFixed(1)} MB</div>
        </button>
        <button class="export-opt" data-fmt="m4a" type="button">
          <div class="export-opt-name">M4A</div>
          <div class="export-opt-sub">Small · ~${(dur * 256000 / 8 / 1048576).toFixed(1)} MB</div>
        </button>
      </div>
      <label class="export-label" for="export-name">File name</label>
      <input class="export-name" id="export-name" value="${state.projectName.replace(/"/g, '&quot;')}" spellcheck="false" />
      <div class="export-detail">44.1 kHz · 16-bit stereo · renders in seconds</div>
      <div class="export-actions">
        <button class="btn" id="export-loc" type="button">Choose Location…</button>
        <button class="btn primary" id="export-render" type="button">Render</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal(overlay);
  });

  const detail = overlay.querySelector('.export-detail');
  let fmt = '';
  const pick = (f) => {
    fmt = EXPORT_AS[f] ? f : 'wav';
    overlay.querySelectorAll('.export-opt').forEach((b) => b.classList.toggle('selected', b.dataset.fmt === fmt));
    detail.textContent = EXPORT_AS[fmt] + ' · renders in seconds';
  };
  pick(localStorage.getItem('raku.export.fmt'));
  const nameInput = overlay.querySelector('#export-name');
  const lastDir = localStorage.getItem('raku.export.dir');
  if (lastDir && !nameInput.dataset.dir) nameInput.dataset.dir = lastDir;
  overlay.querySelectorAll('.export-opt').forEach((btn) => {
    btn.addEventListener('click', () => {
      pick(btn.dataset.fmt);
      localStorage.setItem('raku.export.fmt', fmt);
    });
  });
  nameInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') overlay.querySelector('#export-render').click();
  });

  overlay.querySelector('#export-render').addEventListener('click', async () => {
    const base = nameInput.value.trim() || state.projectName;
    const res = await window.localdaw.exportPick(base, fmt, nameInput.dataset.dir);
    if (!res.ok) return; // canceled the file dialog — back to the options menu
    localStorage.setItem('raku.export.dir', res.path.replace(/[\\/][^\\/]+$/, ''));
    closeModal(overlay);
    startExport(res.path, fmt);
  });
  overlay.querySelector('#export-loc').addEventListener('click', async () => {
    const base = nameInput.value.trim() || state.projectName;
    const res = await window.localdaw.exportPick(base, fmt, nameInput.dataset.dir);
    if (res.ok) {
      nameInput.value = res.path.split(/[\\/]/).pop().replace(/\.(wav|mp3|flac|m4a)$/i, '');
      nameInput.dataset.dir = res.path.replace(/[\\/][^\\/]+$/, '');
      overlay.querySelector('#export-render').textContent = 'Render';
    }
  });
}

async function startExport(filePath, fmt) {
  const fileName = filePath.split(/[\\/]/).pop();
  exportCanceled = false;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay export-overlay';
  overlay.innerHTML = `
    <div class="modal export-modal">
      <h2>Export Audio</h2>
      <div class="export-file">${fileName}</div>
      <div class="export-eq"><span></span><span></span><span></span><span></span><span></span></div>
      <div class="export-bar-wrap"><div class="export-bar"></div><div class="export-shine"></div></div>
      <div class="export-pct">0%</div>
      <div class="export-status">Rendering your track — faster than realtime…</div>
      <div class="export-actions"><button class="btn" id="export-cancel" type="button">Cancel</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const bar = overlay.querySelector('.export-bar');
  const pct = overlay.querySelector('.export-pct');
  const status = overlay.querySelector('.export-status');
  overlay.querySelector('#export-cancel').addEventListener('click', () => {
    exportCanceled = true;
    closeModal(overlay);
    flashStatus('Export canceled');
  });

  try {
    const buf = await engine.renderProject((p) => {
      if (exportCanceled) return;
      const pc = Math.round(p * 50); // render is the first half of the bar
      bar.style.width = pc + '%';
      pct.textContent = pc + '%';
    });
    if (exportCanceled) { closeModal(overlay); return; }

    status.textContent = fmt === 'flac' ? 'Compressing — lossless, bit-perfect…' : fmt === 'wav' ? 'Writing file…' : `Making the ${fmt.toUpperCase()}…`;
    let encoded;
    if (fmt !== 'wav') {
      encoded = await { flac: engine.encodeFlac, mp3: engine.encodeMp3, m4a: engine.encodeM4a }[fmt](buf, (p) => {
        if (exportCanceled) return;
        const pc = 50 + Math.round(p * 50);
        bar.style.width = pc + '%';
        pct.textContent = pc + '%';
      });
    } else {
      bar.style.width = '100%';
      pct.textContent = '100%';
      encoded = engine.encodeWav(buf);
    }
    if (exportCanceled) { closeModal(overlay); return; }
    const wres = await window.localdaw.exportWrite(filePath, encoded);
    if (!wres.ok) throw new Error(wres.error || 'write failed');

    // success state — you just made a song
    overlay.querySelector('.export-modal').innerHTML = `
      <div class="export-done">
        <div class="export-check">✓</div>
        <h2>Track exported!</h2>
        <div class="export-file">${fileName}</div>
        <div class="export-status">${fmt.toUpperCase()} · ${EXPORT_AS[fmt]} · ${(encoded.byteLength / 1048576).toFixed(1)} MB${fmt === 'flac' ? ' <span class="export-flac-tag">lossless</span>' : ''}<br>Rendered faster than realtime — that's a wrap on “${state.projectName}” 🎧</div>
        <div class="export-actions">
          <button class="btn primary" id="export-reveal" type="button">Show in Folder</button>
          <button class="btn" id="export-close" type="button">Done</button>
        </div>
      </div>`;
    overlay.querySelector('#export-reveal').addEventListener('click', () => window.localdaw.exportReveal(filePath));
    overlay.querySelector('#export-close').addEventListener('click', () => closeModal(overlay));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(overlay); });
    flashStatus('Exported ' + fileName);
  } catch (err) {
    closeModal(overlay);
    flashStatus('Export failed: ' + err.message);
  }
}

// ---------- shortcuts modal ----------
function showShortcuts() {
  const rows = [
    ['Space', 'Play / Stop'], ['R', 'Record / stop recording'],
    ['Ctrl + N / O / S', 'New / Open / Save'], ['Ctrl + E', 'Export'],
    ['Ctrl + Z / Y', 'Undo / Redo'],
    ['Ctrl + Shift + Z', 'Undo History'],
    ['Ctrl + C / X / V', 'Copy / Cut / Paste clip'], ['Ctrl + D', 'Duplicate clip'],
    ['B', 'Split clip at playhead'],
    ['Del', 'Delete clip or track'],
    ['Drag clip edges', 'Trim clip (left edge shifts audio offset)'],
    ['Double-click a pattern', 'Open its pad'],
    ['Space, with a pad open', 'Play just its pattern'],
    ['Ctrl + T', 'Add track'], ['M / S', 'Mute / Solo selected track'],
    ['Ctrl + L', 'Loop on / off'], ['Esc', 'Close menus, deselect'],
    ['Shift + drag ruler', 'Draw a new loop region'],
    ['Right-click a slider or dial', 'Automate it, or type an exact value'],
    ['Shift + click clips', 'Pick more than one'],
    ['Double-click a slider or dial', 'Reset it'], ['Shift while dragging it', 'Fine moves'],
    ['Ctrl + wheel', 'Zoom at the mouse'],
    ['Shift + wheel', 'Scroll through tracks'],
  ];
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal';
  const h = document.createElement('h2');
  h.textContent = 'Keyboard Shortcuts';
  modal.appendChild(h);
  const table = document.createElement('table');
  rows.forEach(([k, d]) => {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td');
    const kbd = document.createElement('kbd'); kbd.textContent = k;
    td1.appendChild(kbd);
    const td2 = document.createElement('td'); td2.textContent = d;
    tr.append(td1, td2);
    table.appendChild(tr);
  });
  modal.appendChild(table);
  const hint = document.createElement('div');
  hint.className = 'modal-hint';
  hint.textContent = 'Click anywhere to close';
  modal.appendChild(hint);
  overlay.appendChild(modal);
  overlay.addEventListener('click', () => closeModal(overlay));
  document.body.appendChild(overlay);
}

// ---------- dragging clips: along the song, between tracks, and by the edges ----------
const MIN_CLIP_LEN = 0.25; // one 16th
var drag = null;
let justDragged = false, justToggled = false; // the click that follows changes nothing more
$('timeline').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const el = e.target.closest('.clip');
  justToggled = false;
  const row = e.target.closest('.t-row');
  if (row?.classList.contains('auto-row')) return laneDown(e, +row.dataset.track);
  if (tool === 'slice') return startStroke(e, { kind: 'cut', before: takeSnapshot() });
  if (tool === 'paint') return paintDown(e);
  if (!el) {
    if (tool === 'pencil') pencilDown(e);
    else if (tool === 'select') { if (nearPlayhead(e)) startScrub(e); else boxDown(e); }
    return;
  }
  const t = +el.dataset.t, c = +el.dataset.c, edge = e.target.closest('.clip-edge');
  if (tool === 'stretch') {
    selectClip(t, c);
    if (!state.tracks[t].clips[c].sample) return flashStatus('Only audio can be stretched');
    const r = el.getBoundingClientRect();
    return beginDrag(e, t, c, e.clientX < r.left + r.width / 2 ? 'stretch-left' : 'stretch-right');
  }
  if (e.shiftKey || e.ctrlKey) { justToggled = true; return togglePick(t, c); }
  beginDrag(e, t, c, edge ? (edge.classList.contains('l') ? 'left' : 'right') : 'move');
});
// `before`: the clip was put there just now, and this is how it was without it
function beginDrag(e, t, c, mode, before) {
  const clip = state.tracks[t].clips[c];
  view.glides.clear();
  selectClip(t, c);
  const one = (x) => { const v = view.clips.find((q) => q.clip === x.clip); return { clip: x.clip, t: x.t, to: x.t, start: x.clip.start, v, el: v.el }; };
  const group = (mode === 'move' ? pickedClips() : [{ t, clip }]).map(one), mine = group.find((x) => x.clip === clip);
  drag = {
    t, c, clip, el: mine.el, mode, group, fresh: !!before,
    x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, scroll0: wrapEl.scrollLeft,
    start: clip.start, end: clip.start + clip.len, offset: clip.offsetSec, phase: clip.phase || 0, stretch: clip.stretch, to: t,
    moved: false, undo: before || takeSnapshot(),
  };
  mine.el.setPointerCapture(e.pointerId);
}
$('timeline').addEventListener('pointermove', (e) => {
  if (scrub || drag || stroke) return;
  $('timeline').classList.toggle('grab-playhead', tool === 'select' && nearPlayhead(e));
  laneHover(e);
  if (tool === 'slice') showCut(e.clientX, e.clientY, e.clientY);
});
$('timeline').addEventListener('pointerleave', () => { if (!stroke) hideCut(); });
// window-wide, so a drag keeps working when the mouse leaves the timeline
addEventListener('pointermove', (e) => {
  if (scrub) { scrub.x = e.clientX; return; }
  if (stroke) { stroke.x = e.clientX; stroke.y = e.clientY; return; }
  if (!drag) return;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.moved || Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4) return;
  drag.moved = true;
  for (const g of drag.group) {
    g.el.classList.add('dragging');
    g.el.parentElement.style.zIndex = 5; // above the tracks it passes over
  }
  invalidate();
});
// near an edge the view moves along, faster the further out the mouse is
function edgeScroll(x, y, dt) {
  const r = wrapEl.getBoundingClientRect(), k = dt / 16;
  const speed = (over) => (over > 0 ? Math.min(34, 2 + over * 0.2) * k : 0);
  const dx = speed(x - (r.left + view.w - 60)) - speed(r.left + 60 - x);
  if (dx) { wrapEl.scrollLeft += dx; wakeScrollbar(); }
  if (y === undefined) return;
  const dy = speed(y - (r.top + view.h - 28)) - speed(r.top + 28 - y);
  if (dy) wrapEl.scrollTop += dy * 0.5;
}
function stepDrag(dt) {
  const { clip, el, mode } = drag;
  edgeScroll(drag.x, mode === 'move' ? drag.y : undefined, dt);
  const d = (drag.x - drag.x0 + wrapEl.scrollLeft - drag.scroll0) / state.pxPerBeat;
  let hint;
  if (mode === 'move') {
    // several clips keep their distance, and all stay inside the song
    const { group } = drag, first = Math.min(...group.map((g) => g.start)), last = Math.max(...group.map((g) => g.start + g.clip.len));
    const by = Math.max(-first, Math.min(TOTAL_BEATS - last, snapBeats(Math.max(0, drag.start + d)) - drag.start));
    for (const g of group) { g.clip.start = g.start + by; g.el.style.left = share(g.clip.start); }
    // up and down: over the rows that hold clips. Patterns stay on their pad
    const rows = songRows(), row = Math.max(0, Math.min(state.tracks.length - 1, Math.floor((drag.y - wrapEl.getBoundingClientRect().top + wrapEl.scrollTop) / ROW_H)));
    const over = group.some((g) => g.clip.pad) ? drag.t : state.tracks[row].auto ? drag.to : row;
    const at = group.map((g) => rows.indexOf(g.t));
    const down = Math.max(-Math.min(...at), Math.min(rows.length - 1 - Math.max(...at), rows.indexOf(over) - rows.indexOf(drag.t)));
    const to = rows[rows.indexOf(drag.t) + down];
    if (to !== drag.to) {
      $('timeline').children[drag.to]?.classList.remove('drop');
      $('timeline').children[to].classList.toggle('drop', to !== drag.t);
      drag.to = to;
      group.forEach((g, i) => {
        g.to = rows[at[i] + down];
        g.el.style.transform = `translateY(${(g.to - g.t) * ROW_H}px)`;
        g.v.color = state.tracks[g.to].color; // takes on the color of the track it is over
        const cc = trackColor(state.tracks[g.to]);
        if (cc) g.el.style.backgroundColor = cc.clip;
      });
    }
    hint = clip.start;
  } else if (mode === 'stretch-right') {
    const [least, most] = stretchLimits(drag), T = songTempo();
    const shortest = Math.max(MIN_CLIP_LEN, T.long(drag.start, least));
    stretchClip(drag, drag.start, Math.min(TOTAL_BEATS, drag.start + Math.max(shortest, Math.min(T.long(drag.start, most), snapBeats(drag.end + d) - drag.start))));
    hint = drag.start + clip.len;
  } else if (mode === 'stretch-left') {
    const [least, most] = stretchLimits(drag), T = songTempo(), back = (secs) => -T.long(drag.end, -secs);
    const shortest = Math.max(MIN_CLIP_LEN, back(least));
    stretchClip(drag, Math.max(0, drag.end - Math.max(shortest, Math.min(back(most), drag.end - snapBeats(Math.max(0, drag.start + d))))), drag.end);
    hint = clip.start;
  } else if (mode === 'right') {
    const end = Math.min(TOTAL_BEATS, Math.max(drag.start + MIN_CLIP_LEN, snapBeats(drag.end + d)));
    clip.len = end - drag.start;
    hint = end;
  } else {
    // the right edge stays put; for recordings the sound stays put too
    let start = Math.min(drag.end - MIN_CLIP_LEN, Math.max(0, snapBeats(Math.max(0, drag.start + d))));
    if (clip.sample) {
      const T = songTempo();
      start = Math.max(start, 0, drag.start + T.long(drag.start, -(drag.offset || 0))); // nothing before the recording begins
      clip.offsetSec = Math.max(0, (drag.offset || 0) + T.between(drag.start, start));
    }
    if (clip.pad) clip.phase = drag.phase + start - drag.start;
    clip.start = start;
    clip.len = drag.end - start;
    hint = start;
  }
  el.style.left = share(clip.start);
  el.style.width = share(clip.len);
  if (mode.startsWith('stretch')) {
    const r = el.getBoundingClientRect();
    showValueBubble({ getBoundingClientRect: () => ({ left: drag.x, top: r.top, width: 0 }) }, Math.round((clip.stretch || 1) * 100) + '%');
  }
  showSnapHint(hint);
}
function endDrag(e) {
  endScrub();
  endStroke(e);
  if (!drag) return;
  const d = drag;
  hideValueBubble();
  if (d.moved && e.type === 'pointerup') {
    drag.x = e.clientX; drag.y = e.clientY;
    stepDrag(0);
    pushUndo(d.undo, 'Moved clip');
    if (undoStack.length > 100) undoStack.shift();
    redoStack.length = 0;
    if (d.mode === 'move') for (const g of d.group) settle(g.clip, g.start);
    if (d.to !== d.t) {
      for (const g of d.group) {
        const from = state.tracks[g.t], to = state.tracks[g.to];
        // a built-in instrument part keeps playing its own instrument
        if (!g.clip.sample && !g.clip.gen) { g.clip.gen = from.gen; g.clip.kit = from.kit; }
        from.clips.splice(from.clips.indexOf(g.clip), 1);
        to.clips.push(g.clip);
      }
      state.selectedTrack = d.to;
      state.selectedClip = { t: d.to, c: state.tracks[d.to].clips.indexOf(d.clip) };
    }
    markDirty(); updateStats();
    engine.refreshEvents();
    justDragged = true;
    setTimeout(() => { justDragged = false; }, 0);
  } else if (d.moved) { // cancelled: put it back
    for (const g of d.group) g.clip.start = g.start;
    Object.assign(d.clip, { start: d.start, len: d.end - d.start });
    if (d.stretch) d.clip.stretch = d.stretch; else delete d.clip.stretch;
    if (d.offset === undefined) delete d.clip.offsetSec; else d.clip.offsetSec = d.offset;
    if (d.clip.pad) d.clip.phase = d.phase;
  } else if (d.fresh && e.type === 'pointerup') { // put there with a click
    pushUndo(d.undo, 'Pasted clip');
    engine.refreshEvents();
  }
  if (d.fresh && e.type !== 'pointerup') { // never mind
    const { clips } = state.tracks[d.t];
    clips.splice(clips.indexOf(d.clip), 1);
    state.selectedClip = null;
    renderTimeline(); updateStats();
  }
  drag = null;
  $('snap-hint').style.display = 'none';
  if (d.moved) renderTimeline();
}
addEventListener('pointerup', endDrag);
addEventListener('pointercancel', endDrag);
function showSnapHint(beat) {
  const hint = $('snap-hint');
  const b = beat + 1e-6;
  hint.textContent = `${Math.floor(b / BEATS_PER_BAR) + 1}.${Math.floor(b % BEATS_PER_BAR) + 1}.${Math.floor((b % 1) * 4) + 1}`;
  hint.style.left = Math.max(0, Math.min(view.w - 60, beatToPx(beat) - wrapEl.scrollLeft)) + 'px';
  hint.style.display = 'block';
}

// ---------- moving the playhead ----------
function seekToClientX(clientX) {
  const x = clientX - wrapEl.getBoundingClientRect().left + wrapEl.scrollLeft;
  const beat = Math.min(TOTAL_BEATS, snapBeats(Math.max(0, x / state.pxPerBeat)));
  if (scrub ? scrub.beat === beat : beat === state.playheadBeat) return;
  if (scrub) scrub.beat = beat;
  state.playheadBeat = beat;
  engine.seek(beat);
  window.collab?.moved();
  updatePlayhead(); updateTimeDisplay();
}
var scrub = null; // { x, beat } while the playhead is being dragged
function startScrub(e) {
  if (e.button !== 0) return;
  view.glides.clear(); view.zoom = null;
  scrub = { x: e.clientX };
  e.currentTarget.setPointerCapture(e.pointerId);
  seekToClientX(e.clientX);
  invalidate();
}
function stepScrub(dt) {
  edgeScroll(scrub.x, undefined, dt);
  const l = wrapEl.getBoundingClientRect().left;
  seekToClientX(Math.max(l, Math.min(l + view.w - 1, scrub.x)));
}
function endScrub() { scrub = null; }
// the line itself can be grabbed too, anywhere it isn't over a clip
const nearPlayhead = (e) => !e.target.closest('.clip, .auto-row') &&
  Math.abs(e.clientX - wrapEl.getBoundingClientRect().left - (beatToPx(state.playheadBeat) - wrapEl.scrollLeft)) <= 6;

// drag the ruler (or the playhead line) to move smoothly through the song;
// shift+drag draws a new loop region; its edges resize it
let loopCreate = null; // shift-drag in progress

function rulerBeatFromClientX(clientX) {
  return Math.max(0, (clientX - wrapEl.getBoundingClientRect().left + wrapEl.scrollLeft) / state.pxPerBeat);
}
function applyLoopRange() {
  if (!state.loop) {
    state.loop = true;
    $('btn-loop').classList.add('on');
  }
  engine.setLoop(true, state.loopRange);
  renderRuler();
}
$('ruler-wrapper').addEventListener('pointercancel', endScrub);
$('ruler-wrapper').addEventListener('pointerdown', (e) => {
  if (e.button === 0 && e.shiftKey) {
    e.preventDefault();
    loopCreate = snapBeats(rulerBeatFromClientX(e.clientX));
    state.loopRange = {
      start: loopCreate,
      end: Math.min(TOTAL_BEATS, loopCreate + BEATS_PER_BAR),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    applyLoopRange();
    return;
  }
  startScrub(e);
});
$('ruler-wrapper').addEventListener('pointermove', (e) => {
  if (loopCreate !== null) {
    const end = Math.max(snapBeats(rulerBeatFromClientX(e.clientX)), loopCreate + 1);
    state.loopRange = { start: loopCreate, end };
    applyLoopRange();
    return;
  }
  if (scrub) scrub.x = e.clientX;
});
$('ruler-wrapper').addEventListener('pointerup', () => {
  endScrub();
  if (loopCreate !== null) { loopCreate = null; markDirty(); }
});
$('playhead-marker').style.pointerEvents = 'none';

// loop brace edge handles (resize the loop region)
let handleDrag = null;
function startHandleDrag(e, which) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  handleDrag = which;
  e.currentTarget.setPointerCapture(e.pointerId);
}
function onHandleMove(e) {
  if (!handleDrag) return;
  const b = snapBeats(rulerBeatFromClientX(e.clientX));
  const minLen = 1;
  if (handleDrag === 'start') {
    state.loopRange.start = Math.min(b, state.loopRange.end - minLen);
  } else {
    state.loopRange.end = Math.max(b, state.loopRange.start + minLen);
  }
  applyLoopRange();
}
document.querySelectorAll('.loop-handle').forEach((h) => {
  h.addEventListener('pointerdown', (e) => startHandleDrag(e, h.dataset.edge));
  h.addEventListener('pointermove', onHandleMove);
  h.addEventListener('pointerup', (e) => {
    if (handleDrag) { handleDrag = null; markDirty(); }
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (err) {}
  });
});

$('timeline').addEventListener('click', (e) => {
  if (justDragged) return;
  if (justToggled) { justToggled = false; return; }
  const clipEl = e.target.closest('.clip');
  if (clipEl) {
    picked.clear();
    selectClip(+clipEl.dataset.t, +clipEl.dataset.c);
  } else if (!e.target.closest('.auto-row')) {
    state.selectedClip = null;
    syncTrackUi();
  }
});
$('timeline').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const lane = e.target.closest('.auto-row');
  if (lane) return laneMenu(e, +lane.dataset.track);
  const clipEl = e.target.closest('.clip');
  if (clipEl) {
    selectClip(+clipEl.dataset.t, +clipEl.dataset.c);
    showClipContextMenu(e.clientX, e.clientY, +clipEl.dataset.t, +clipEl.dataset.c);
  } else {
    const items = [];
    if (clipboard && clipboard.clips && clipboard.clips.length > 0) {
      items.push({ label: 'Paste here', sc: 'Ctrl+V', fn: () => {
        const wrap = $('timeline-wrapper');
        const x = e.clientX - wrap.getBoundingClientRect().left + wrap.scrollLeft;
        pasteAtPlayhead(x / state.pxPerBeat);
      }});
    }
    if (items.length > 0) popup(e.clientX, e.clientY, items);
  }
});

// double-click: a pattern opens its pad, an empty spot in a pad's row gets one
$('timeline').addEventListener('dblclick', (e) => {
  const lane = e.target.closest('.auto-row') || (e.target === $('timeline') && $('timeline').children[songRow(e.clientY)]);
  if (lane && state.tracks[+lane.dataset.track]?.auto) {
    const { point } = laneSpot(e, +lane.dataset.track);
    if (point >= 0 && (tool === 'select' || tool === 'pencil')) typePoint(+lane.dataset.track, point);
    return;
  }
  if (tool !== 'select' && tool !== 'pencil') return;
  const clipEl = e.target.closest('.clip'), row = e.target.closest('.t-row');
  const ti = clipEl ? +clipEl.dataset.t : row ? +row.dataset.track : -1, track = state.tracks[ti];
  if (!track?.pad) return;
  if (clipEl) { if (track.clips[+clipEl.dataset.c]?.pad) openPad(ti); return; }
  const L = padLen(track.pad), at = Math.floor((e.clientX - wrapEl.getBoundingClientRect().left + wrapEl.scrollLeft) / state.pxPerBeat / 4) * 4;
  pushUndo();
  track.clips.push({ name: 'Pad', pad: true, start: at, len: L, phase: 0, seed: 1 });
  renderTimeline(); updateStats();
  engine.refreshEvents();
});

// global dismiss for popups
document.addEventListener('click', (e) => {
  if (openPopup && !e.target.closest('.menu-popup') && !e.target.closest('.menu-item')) closePopup();
});

// ---------- transport / control events ----------
$('btn-play').addEventListener('click', () => (state.playing ? stop() : play()));
$('btn-stop').addEventListener('click', () => {
  if (patternPlaying) stopPattern();
  stop(); goToStart();
});
function goToStart() {
  state.playheadBeat = 0; engine.seek(0);
  updatePlayhead(); updateTimeDisplay(); revealPlayhead();
  window.collab?.moved();
}
$('lcd').addEventListener('click', () => {
  showBars = !showBars;
  localStorage.setItem('raku.timeMode', showBars ? 'bars' : 'time');
  updateTimeDisplay();
});
// ---------- recording (mic → a clip on every armed track) ----------
let recSession = null; // { startBeat, targets, peaks, count, views, stereo }

// The microphone is open only while something needs it: an armed track, a
// recording, or the Audio Control window.
let micIsOn = false;
function syncMic() {
  const on = !!recSession || recReady || !!document.querySelector('.audio-modal') ||
    (!document.body.classList.contains('startup') && state.tracks.some((t) => t.armed));
  if (on !== micIsOn) { micIsOn = on; engine.mic(on); invalidate(); meterTarget(); }
}
// undo swaps the track objects, so fall back to the position
const takeRow = ({ track, idx }) => { const i = state.tracks.indexOf(track); return i >= 0 ? i : idx; };
// how long the recording is so far, in beats
const takeBeats = (s) => songTempo().long(s.startBeat, s.count / 2 * 256 / 44100);
// row → target, for every track that takes part
const takeRows = (s) => new Map(s.targets.filter((x) => !x.gone && state.tracks[takeRow(x)]).map((x) => [takeRow(x), x]));
// A track's record dot was switched off (or the track deleted): it stops
// recording right there and keeps what it has. No track left = recording off.
function leaveTake(track, gone) {
  const s = recSession, x = s?.targets.find((q) => !q.gone && state.tracks[takeRow(q)] === track);
  if (x) {
    x.len ??= takeBeats(s); // in beats
    x.gone = gone;
    engine.recordOver(s.targets.filter((q) => q.len === undefined).map((q) => q.track), s.startBeat);
    engine.setTrackParams();
  }
  const left = s ? s.targets.some((q) => q.len === undefined) : state.tracks.some((q) => q.armed && !(gone && q === track));
  if (recReady && !left) recordOff();
}

// The record button switches recording on or off. With the song running it
// records right away; otherwise it waits, and every press of play (or Space)
// records a take until it is switched off again.
let recReady = false;
let countIn = localStorage.getItem('raku.countIn') === 'on'; // 1, 2, 3, 4 before a take
const armedTracks = () => state.tracks.map((track, idx) => ({ track, idx })).filter((x) => x.track.armed);
let hearSelf = localStorage.getItem('raku.hear') === 'on';
function setHearSelf(on) {
  hearSelf = on;
  localStorage.setItem('raku.hear', on ? 'on' : 'off');
  engine.hear(on);
}

async function recordOn() {
  if (!armedTracks().length) {
    flashStatus('Click the dot next to S on a track first, then record');
    document.querySelectorAll('.arm-btn').forEach((b) => {
      if (!REDUCED_MOTION.matches) b.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 380, easing: 'ease-out' });
    });
    return;
  }
  if (!engine.ready()) return flashStatus('No sound device is running. Check Settings > Audio Control');
  let info;
  try { info = await window.localdaw.audioInfo(); } catch (e) { return flashStatus('Close Raku completely and start it again to finish the update'); }
  if (info.input_error) return flashStatus(info.input_error);
  if (recReady) return;
  engine.preview(null);
  recReady = true;
  $('btn-record').classList.add('ready');
  syncMic();
  openRecWindow();
  if (!state.playing) return; // waits for play
  // the song is already running: record from right here
  state.playheadBeat = engine.currentBeat();
  engine.recordOver(armedTracks().map((x) => x.track), state.playheadBeat);
  engine.setTrackParams();
  beginTake();
}
// the window's Stop, or the record button again: the song keeps playing
function recordOff() {
  recReady = false;
  $('btn-record').classList.remove('ready');
  closeRecWindow();
  if (recSession) stopRecording(); else syncMic();
}

function beginTake() {
  // remember the tracks themselves, so adding or removing others mid-take is safe
  const targets = armedTracks();
  if (!targets.length) return flashStatus('No track is set to record. Click the dot next to S on a track');
  recSession = { startBeat: state.playheadBeat, targets, peaks: new Float32Array(1 << 16), count: 0, views: [], stereo: !!audioSettings.in_stereo };
  meterTarget();
  recSession.start = Math.max(performance.now(), engine.countEnd());
  if (recWin) recWin.at = recWin.heardAt = recSession.start;
  state.recording = true;
  $('btn-record').classList.add('active');
  syncMic();
  engine.record(state.playheadBeat);
  placeTake();
  // make sure the clip being recorded can be seen
  revealPlayhead();
  const rowTop = targets[0].idx * ROW_H;
  if (rowTop < wrapEl.scrollTop || rowTop + ROW_H > wrapEl.scrollTop + view.h) glideTo('y', rowTop - view.h / 3);
}

async function stopRecording() {
  const s = recSession;
  if (!s) return;
  recSession = null;
  meterTarget();
  const early = performance.now() < s.start + 150;
  state.recording = false;
  $('btn-record').classList.remove('active');
  const wav = await engine.recordStop(s.stereo);
  syncMic();
  engine.recordOver(null);
  if (wav) await placeSampleClip(wav, takeName(), takeRows(s), s.startBeat, 'wav');
  else if (early) engine.setTrackParams(); // stopped during the count-in: nothing to keep
  else {
    engine.setTrackParams();
    const info = await window.localdaw.audioInfo();
    flashStatus(info.input_error || 'Nothing was recorded: no sound came from the microphone');
  }
  s.views.forEach((v) => v.el.remove());
}
// The little window that stays up while recording is on: time, tracks, and
// your voice sliding by. Gray while it waits for play, red while it records.
let recWin = null; // { el, canvas, time, note, at }
function openRecWindow() {
  closeRecWindow();
  const el = document.createElement('div');
  el.className = 'rec-win';
  el.setAttribute('role', 'status');
  el.innerHTML = `
    <div class="rec-head"><span class="rec-dot"></span><b></b><span class="rec-names"></span><span class="rec-time">0:00.0</span></div>
    <div class="rec-wave"><canvas></canvas><span class="rec-note"></span><span class="rec-count"></span></div>
    <button class="btn" type="button">Stop</button>
    <button class="rec-hear" type="button" title="Armed tracks play your microphone, with their plugins. Use headphones">
      <svg width="13" height="12" viewBox="0 0 13 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M1.5 8V6.2a5 5 0 0 1 10 0V8"/><path d="M1.5 7.5h1.7v3.2H2.5a1 1 0 0 1-1-1zM11.5 7.5H9.8v3.2h.7a1 1 0 0 0 1-1z" fill="currentColor"/></svg>
      <span>Hear yourself</span></button>`;
  el.querySelector('.btn').addEventListener('click', recordOff);
  const hear = el.querySelector('.rec-hear');
  const showHear = () => hear.setAttribute('aria-pressed', String(hearSelf));
  showHear();
  hear.addEventListener('click', () => { setHearSelf(!hearSelf); showHear(); });
  document.body.appendChild(el);
  const rw = el.offsetWidth;
  const area = $('timeline-panel').getBoundingClientRect(); // low in the timeline, out of the way
  const nw = clampPos(area.left + area.width / 2 - rw / 2, innerHeight - area.bottom + 26, rw, el.offsetHeight);
  el.style.left = nw.left + 'px';
  el.style.bottom = nw.bottom + 'px';
  // drag by the head, double-click head to recenter
  makeDraggable(el, el.querySelector('.rec-head'), {
  });
  recWin = { el, title: el.querySelector('b'), names: el.querySelector('.rec-names'), idle: [], next: 0, canvas: el.querySelector('canvas'), time: el.querySelector('.rec-time'), note: el.querySelector('.rec-note'), at: performance.now(), heardAt: performance.now() };
  meterTarget();
}
function closeRecWindow() { if (recWin) { const { el } = recWin; recWin = null; meterTarget(); fadeOut(el); } }
function paintRecWindow() {
  const s = recSession, r = recWin;
  if (!r) return;
  const now = performance.now(), secs = s ? Math.max(0, now - r.at) / 1000 : 0;
  const count = s && now < s.start ? String(Math.max(1, 5 - Math.ceil((s.start - now) / (60000 / songTempo().bpm(s.startBeat))))) : '';
  const digit = r.el.querySelector('.rec-count');
  if (digit.textContent !== count) {
    digit.textContent = count;
    if (count) animate(digit, [{ transform: 'scale(1.5)', opacity: 0.4 }, { transform: 'none', opacity: 1 }], 160);
  }
  r.el.classList.toggle('waiting', !s);
  r.title.textContent = count ? 'Get ready' : s ? 'Recording' : 'Ready to record';
  const names = (s ? s.targets.filter((x) => x.len === undefined) : armedTracks()).map((x) => x.track.name).join(', ');
  r.names.textContent = s ? names : 'Press play or Space to start';
  r.names.title = names;
  // waiting: remember how loud the microphone was, one value per bar
  while (!s && r.next < now) { r.idle.unshift(Math.max(...engine.micLevel())); r.next = Math.max(r.next + 17, now - 100); }
  r.idle.length = Math.min(r.idle.length, 200);
  r.time.textContent = `${Math.floor(secs / 60)}:${(Math.floor(secs % 60 * 10) / 10).toFixed(1).padStart(4, '0')}`;
  const box = r.canvas.parentElement, w = box.clientWidth, h = box.clientHeight;
  const g = fitCanvas(r.canvas, w, h), have = s ? s.count / 2 : 0, per = 3; // one bar = 3 steps = 17 ms
  const newest = Math.floor(have / per);
  g.fillStyle = cssVar(s ? '--red' : '--text-dim');
  for (let i = 0; i * 3 < w; i++) {
    const b = newest - 1 - i;
    let loud = 0;
    if (!s) loud = r.idle[i] || 0;
    else if (b >= 0) for (let k = b * per; k < (b + 1) * per; k++) loud = Math.max(loud, -s.peaks[k * 2], s.peaks[k * 2 + 1]);
    if (i < 6 && loud > 0.002) r.heardAt = now;
    const tall = Math.max(1, Math.sqrt(Math.min(1, loud)) * (h - 4)); // quiet voices still show
    g.globalAlpha = b >= 0 || !s ? 1 - 0.65 * (i * 3 / w) : 0.2;
    g.fillRect(w - 3 - i * 3, (h - tall) / 2, 2, tall);
  }
  g.globalAlpha = 1;
  r.note.textContent = s && now - r.heardAt > 1800 ? 'No sound from your mic. Check Settings > Audio Control' : '';
}
// "Recording 1", "Recording 2" …
function takeName() {
  const names = new Set(projectSounds().map((id) => sampleStore.get(id).name));
  let n = 1;
  while (names.has('Recording ' + n)) n++;
  return 'Recording ' + n;
}

// the clip that grows while you record, on every armed track
function placeTake() {
  const s = recSession;
  s.views.forEach((v) => v.el.remove());
  s.views = [...takeRows(s)].map(([ti, target]) => {
    const el = document.createElement('div');
    el.className = 'clip take';
    el.style.left = share(s.startBeat);
    const cc = trackColor(state.tracks[ti]);
    if (cc) el.style.backgroundColor = cc.clip;
    const canvas = document.createElement('canvas');
    el.appendChild(canvas);
    $('timeline').children[ti].appendChild(el);
    return { el, canvas, target, color: cc?.wave ?? cssVar('--text-dim') };
  });
}
function addTakePeaks(list) {
  const s = recSession;
  if (!s || !list.length) return;
  if (s.count + list.length > s.peaks.length) { const more = new Float32Array(s.peaks.length * 2); more.set(s.peaks); s.peaks = more; }
  s.peaks.set(list, s.count);
  s.count += list.length;
}
function paintTake() {
  const s = recSession, ppb = state.pxPerBeat, x = wrapEl.scrollLeft;
  const T = songTempo(), step = (beats) => T.between(s.startBeat, s.startBeat + beats) * 44100 / 256; // which step of the waveform is there
  const have = s.count / 2, len = Math.max(takeBeats(s), state.playheadBeat - s.startBeat);
  const left = s.startBeat * ppb - x, a = Math.max(0, -left), b = Math.min(len * ppb, view.w - left);
  const w = Math.max(1, b - a), h = ROW_H - 6, mid = h / 2, amp = h / 2 - 3;
  const lo = [], hi = [];
  for (let i = 0; i < w; i++) {
    const p = Math.floor(step((a + i) / ppb));
    if (p >= have) break;
    let l = 0, t = 0;
    for (let k = p, e = Math.min(have, Math.max(p + 1, Math.floor(step((a + i + 1) / ppb)))); k < e; k++) { l = Math.min(l, s.peaks[k * 2]); t = Math.max(t, s.peaks[k * 2 + 1]); }
    lo.push(l); hi.push(t);
  }
  for (const v of s.views) {
    const mine = v.target.len;
    v.el.style.width = Math.min(len, mine ?? len) * ppb + 'px';
    if (mine !== undefined) { const key = ppb + '|' + x; if (v.done === key) continue; v.done = key; v.el.style.boxShadow = 'none'; } // left the take: stands still
    if (b <= a) continue;
    const g = fitCanvas(v.canvas, w, h);
    v.canvas.style.left = a + 'px';
    g.fillStyle = v.color;
    g.beginPath();
    for (let i = 0; i < hi.length; i++) g.lineTo(i, mid - Math.min(1, hi[i]) * amp - 0.5);
    for (let i = lo.length - 1; i >= 0; i--) g.lineTo(i, mid - Math.max(-1, lo[i]) * amp + 0.5);
    g.fill();
  }
}

$('btn-record').addEventListener('click', () => {
  if (recReady) recordOff(); else recordOn();
});
// R: records right away (starts the song too), or stops the recording that is running
async function recordKey() {
  if (recReady && state.playing) return recordOff();
  if (!recReady) await recordOn();
  if (recReady && !state.playing) play();
}
$('btn-record').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const b = e.currentTarget.getBoundingClientRect();
  popup(b.left, b.bottom + 8, [[false, 'No count-in'], [true, 'Count in 1, 2, 3, 4']].map(([on, label]) => ({
    label: (countIn === on ? '✓ ' : '') + label,
    fn: () => { countIn = on; localStorage.setItem('raku.countIn', on ? 'on' : 'off'); },
  })));
});
$('btn-loop').addEventListener('click', () => {
  state.loop = !state.loop;
  $('btn-loop').classList.toggle('on', state.loop);
  engine.setLoop(state.loop, state.loopRange);
  renderRuler();
});
$('btn-metronome').addEventListener('click', () => {
  state.metronome = !state.metronome;
  $('btn-metronome').classList.toggle('on', state.metronome);
  engine.setMetronome(state.metronome);
});
bpmBox();
$('snap-select').addEventListener('change', () => {
  state.snap = $('snap-select').value;
});
$('btn-add-track').addEventListener('click', addTrack);
$('btn-add-pad').addEventListener('click', addPad);

// project rename (double-click title)
$('project-title').addEventListener('dblclick', () => {
  const el = $('project-title');
  const input = document.createElement('input');
  input.value = state.projectName;
  el.replaceChildren(input);
  input.focus(); input.select();
  let done = false;
  const commit = (save) => {
    if (done) return; done = true;
    if (save && input.value.trim()) {
      state.projectName = input.value.trim();
      markDirty();
    }
    renderProjectTitle();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commit(true);
    if (e.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true));
});

function spaceKey() {
  if (state.playing) stop();
  else if (padWin && !recReady) togglePattern(); // a pad is open: its pattern
  else play();
}
// pressed while a plugin's own window is in front
window.localdaw.onSpace?.(() => { if (!document.body.classList.contains('startup') && !document.querySelector('.modal-overlay:not(.closing)')) spaceKey(); });

// ---------- customizable keybinds ----------
// Every app shortcut and every piano-roll typing key is an entry here.
// The effective key can be overridden in Settings → Keybinds (saved to
// localStorage as raku.keybinds / raku.pianoKeys). The first entry whose
// combo matches wins, so two actions on the same key = a conflict, which
// Settings reports and points at both actions.
function parseCombo(str) {
  const c = { key: '', ctrl: false, shift: false, alt: false };
  for (const p of String(str).toLowerCase().split('+')) {
    if (p === 'ctrl') c.ctrl = true;
    else if (p === 'shift') c.shift = true;
    else if (p === 'alt') c.alt = true;
    else c.key = p;
  }
  return c;
}
function comboKey(e) {
  let k = e.key.toLowerCase();
  if (e.key === ' ') k = ' ';
  return k;
}
function comboMatches(e, c) {
  return comboKey(e) === c.key
    && e.ctrlKey === c.ctrl
    && e.shiftKey === c.shift
    && e.altKey === c.alt;
}

let keybindOverrides = {}; // actionId -> combo string (localStorage raku.keybinds)
try { keybindOverrides = JSON.parse(localStorage.getItem('raku.keybinds') || '{}'); } catch (e) {}
let pianoKeyMap = {};      // physical key -> midi note, filled after TYPING_KEYS loads (raku.pianoKeys)
let pianoKeyLabelsOn = localStorage.getItem('raku.pianoKeyLabels') !== 'off'; // default on: show key labels
let capturingId = null;    // app entry id being reassigned
let capturingNote = null;  // piano note being reassigned (visual piano)
let captureBuffer = { ctrl: false, shift: false, alt: false, key: '' }; // combo being built during capture

function applyPreset(name) {
  const p = KB_PRESETS[name];
  if (!p) return;
  keybindOverrides = {};
  pianoKeyMap = { ...p.piano };
  localStorage.setItem('raku.keybinds', JSON.stringify(keybindOverrides));
  localStorage.setItem('raku.pianoKeys', JSON.stringify(pianoKeyMap));
  localStorage.setItem('raku.kbPreset', name);
  kbPreset = name;
}

function computerKeyForNote(note) {
  for (const [key, n] of Object.entries(pianoKeyMap)) if (n === note) return key;
  return null;
}

function effectiveCombo(entry) {
  const ov = keybindOverrides[entry.id];
  return ov ? parseCombo(ov) : entry.default;
}

function kbApp(id, label, def, run) {
  return { id, label, category: 'app', default: parseCombo(def), run: (e) => { e.preventDefault(); run(e); } };
}
function kbPiano(key, note) {
  return {
    id: 'piano:' + key, label: noteName(note),
    category: 'piano', default: { key: key.toLowerCase() }, note,
    run: (e) => { e.preventDefault(); triggerPianoNote(comboKey(e)); }
  };
}
// app commands only; piano entries are appended right after TYPING_KEYS is defined
const KB_ENTRIES = [
  kbApp('playStop', 'Play / stop', ' ', spaceKey),
  kbApp('newProject', 'New project', 'ctrl+n', newProject),
  kbApp('openProject', 'Open project', 'ctrl+o', openProject),
  kbApp('saveProject', 'Save project', 'ctrl+s', () => saveProject(false)),
  kbApp('saveAs', 'Save project as', 'ctrl+shift+s', () => saveProject(true)),
  kbApp('exportAudio', 'Export audio', 'ctrl+e', exportAudio),
  kbApp('undo', 'Undo', 'ctrl+z', undo),
  kbApp('redo', 'Redo', 'ctrl+y', redo),
  kbApp('redoShiftZ', 'Redo (Ctrl+Shift+Z)', 'ctrl+shift+z', redo),
  kbApp('copy', 'Copy', 'ctrl+c', copySelection),
  kbApp('cut', 'Cut', 'ctrl+x', cutSelection),
  kbApp('paste', 'Paste', 'ctrl+v', pasteAtPlayhead),
  kbApp('duplicate', 'Duplicate', 'ctrl+d', duplicateSelection),
  kbApp('addTrack', 'Add track', 'ctrl+t', addTrack),
  kbApp('toggleLoop', 'Loop on/off', 'ctrl+l', () => { state.loop = !state.loop; $('btn-loop').classList.toggle('on', state.loop); engine.setLoop(state.loop, state.loopRange); renderRuler(); }),
  kbApp('deleteBackspace', 'Delete', 'backspace', () => { if (!padWin?.active) deleteSelection(); }),
  kbApp('deleteDel', 'Delete', 'delete', () => { if (!padWin?.active) deleteSelection(); }),
  kbApp('split', 'Split at playhead', 'ctrl+b', splitSelection),
  kbApp('mute', 'Mute track', 'ctrl+m', () => { const t = state.tracks[state.selectedTrack]; if (t) toggleMute(t); }),
  kbApp('solo', 'Solo track', 'alt+s', () => { const t = state.tracks[state.selectedTrack]; if (t) toggleSolo(t); }),
  kbApp('record', 'Record', 'ctrl+r', (e) => { if (!e.repeat && !document.body.classList.contains('startup')) recordKey(); }),
];

let globalKeyHint = null; // small on-screen note label when playing globally (no roll open)
function ensureGlobalKeyHint() {
  if (!globalKeyHint) {
    globalKeyHint = document.createElement('span');
    globalKeyHint.id = 'global-key-hint';
    globalKeyHint.className = 'global-key-hint';
    globalKeyHint.hidden = true;
    const midiPod = $('pod-midi');
    if (midiPod) midiPod.appendChild(globalKeyHint);
  }
  return globalKeyHint;
}

function triggerPianoNote(key) {
  const note = pianoKeyMap[key];
  if (note === undefined) return;
  const target = pianoPlayTarget();
  if (!target) return;
  const global = !(padWin && padWin.active);
  if (!typingDown.get(key)) {
    typingDown.set(key, true);
    engine.hit(target.padId, target.chan.id, note, 0.8, true);
    const el = document.querySelector(`.roll-key[data-key="${note}"]`);
    if (el) el.classList.add('down');
    if (global) {
      const hint = ensureGlobalKeyHint();
      hint.textContent = noteName(note) + ' ' + (computerKeyForNote(note) || '').toUpperCase();
      hint.hidden = false;
    }
  }
}
function releasePianoKey(key) {
  typingDown.delete(key);
  const note = pianoKeyMap[key];
  if (note === undefined) return;
  const target = pianoPlayTarget();
  if (!target) return;
  engine.hit(target.padId, target.chan.id, note, 0, false);
  const el = document.querySelector(`.roll-key[data-key="${note}"]`);
  if (el) el.classList.remove('down');
  const global = !(padWin && padWin.active);
  if (global && typingDown.size === 0 && globalKeyHint) globalKeyHint.hidden = true;
}

function runKeybind(e) {
  for (const entry of KB_ENTRIES) {
    if (comboMatches(e, effectiveCombo(entry))) {
      entry.run(e);
      return true;
    }
  }
  return false;
}

function comboLabel(c) {
  return (c.ctrl ? 'ctrl+' : '') + (c.shift ? 'shift+' : '') + (c.alt ? 'alt+' : '') + c.key.toUpperCase();
}

// save the combo currently being built during capture
function finishCapture() {
  const combo = (captureBuffer.ctrl ? 'ctrl+' : '') + (captureBuffer.shift ? 'shift+' : '') + (captureBuffer.alt ? 'alt+':'') + captureBuffer.key;
  if (capturingId) {
    keybindOverrides[capturingId] = combo;
    localStorage.setItem('raku.keybinds', JSON.stringify(keybindOverrides));
  } else if (capturingNote !== null) {
    pianoKeyMap[captureBuffer.key] = capturingNote;
    localStorage.setItem('raku.pianoKeys', JSON.stringify(pianoKeyMap));
  }
  capturingId = null; capturingNote = null;
  captureBuffer = { ctrl: false, shift: false, alt: false, key: '' };
  showSettings();
}

// find combos used by more than one effective entry → conflicts
function keybindConflicts() {
  const byCombo = {};
  for (const entry of KB_ENTRIES) {
    const c = effectiveCombo(entry);
    const s = (c.ctrl ? 'ctrl+' : '') + (c.shift ? 'shift+' : '') + (c.alt ? 'alt+' : '') + c.key;
    (byCombo[s] = byCombo[s] || []).push(entry);
  }
  return Object.entries(byCombo).filter(([, list]) => list.length > 1);
}

// ---------- keyboard shortcuts ----------
document.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  // while reassigning a keybind: build the combo, then Enter saves, Escape cancels
  if (capturingId || capturingNote !== null) {
    e.preventDefault(); e.stopImmediatePropagation();
    captureBuffer.ctrl = !!e.ctrlKey;
    captureBuffer.shift = !!e.shiftKey;
    captureBuffer.alt = !!e.altKey;
    if (e.key === 'Enter') {
      if (!captureBuffer.key) { capturingId = null; capturingNote = null; showSettings(); return; }
      finishCapture();
      return;
    }
    if (e.key === 'Escape') { capturingId = null; capturingNote = null; captureBuffer = { ctrl: false, shift: false, alt: false, key: '' }; showSettings(); return; }
    const modKeys = ['control', 'shift', 'alt', 'meta'];
    if (modKeys.includes(e.key)) { renderKeybindsList(); renderPianoKeyboard(); return; }
    captureBuffer.key = comboKey(e);
    renderKeybindsList(); renderPianoKeyboard();
    return;
  }
  const k = e.key.toLowerCase();

  // typing keyboard plays the instrument anywhere in the DAW — even while
  // tweaking plugin settings or with the piano roll closed — as long as an
  // instrument plugin exists. Modifiers (ctrl+s, space, …) still fall through
  // to the normal shortcuts below.
  const noMod = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
  if (noMod && pianoKeyMap[k] !== undefined && hasInstrumentPlugin()) {
    triggerPianoNote(k);
    return;
  }

  // a modal is up — don't drive the transport behind it (piano already fired above)
  const overlayOpen = document.querySelector('.modal-overlay:not(.closing)');
  if (overlayOpen) {
    if (e.key === 'Escape' && !overlayOpen.querySelector('.export-bar')) {
      exportCanceled = true;
      closeModal(overlayOpen);
    }
    return;
  }

  if (runKeybind(e)) return;

  if (e.key === 'Escape') {
    if (padPick) return closePadPicker();
    if (typingDown.size > 0) { releaseTypingKeys(); return; } // release sustained notes, don't close pad mid-performance
    if (padWin && !openPopup && !chainWin && !lib && !eqWin) { releaseTypingKeys(); return closePad(); }
    closePopup(); closeChain(); closeLibrary(); closeEq(); state.selectedClip = null; syncTrackUi(); return;
  }
});

// ---------- typing keyboard: note map + keyup release ----------
// FL Studio typing keyboard piano roll mapping (MIDI note numbers):
//   Top row:    Q  W  E  R  T  Y  U  I  O  P   -> C5 D5 E5 F5 G5 A5 B5 C6 D6 E6
//   Number row:  2  3     5  6  7  8  9  0     -> C#5 D#5   F#5 G#5 A#5 C#6 D#6 F6
//   Middle row:  A  S  D  F  G  H  J  K  L     -> C4 D4 E4 F4 G4 A4 B4 C5 D5
//   Bottom row:  Z  X  C  V  B  N  M           -> C3 D3 E3 F3 G3 A3 B3
const TYPING_KEYS = {
  z: 48, x: 50, c: 52, v: 53, b: 55, n: 57, m: 59,
  a: 60, s: 62, d: 64, f: 65, g: 67, h: 69, j: 71, k: 72, l: 74,
  q: 72, w: 74, e: 76, r: 77, t: 79, y: 81, u: 83, i: 84, o: 86, p: 88,
  '2': 73, '3': 75, '5': 78, '6': 80, '7': 82, '8': 85, '9': 87, '0': 89,
};
pianoKeyMap = { ...TYPING_KEYS };
try { pianoKeyMap = { ...TYPING_KEYS, ...JSON.parse(localStorage.getItem('raku.pianoKeys') || '{}') }; } catch (e) {}
KB_ENTRIES.push(...Object.entries(TYPING_KEYS).map(([key, note]) => kbPiano(key, note)));
// alternative piano layouts — three presets for different playing preferences
const LINEAR_KEYS = {
  z: 48, x: 50, c: 52, v: 53, b: 55, n: 57, m: 59,
  a: 60, s: 62, d: 64, f: 65, g: 67, h: 69, j: 71, k: 72, l: 74,
  q: 76, w: 77, e: 79, r: 81, t: 83, y: 84, u: 86, i: 88, o: 89, p: 91
};
const MINIMAL_KEYS = {
  z: 48, x: 50, c: 52, v: 53, b: 55, n: 57, m: 59
};
// keybind presets — snapshots you can switch between (defined here so TYPING_KEYS is loaded)
const KB_PRESETS = {
  'standard': { name: 'Standard', piano: { ...TYPING_KEYS } },
  'linear':   { name: 'Linear',   piano: { ...LINEAR_KEYS } },
  'minimal':  { name: 'Minimal',  piano: { ...MINIMAL_KEYS } }
};
let kbPreset = localStorage.getItem('raku.kbPreset') || 'standard';
const typingDown = new Map(); // keys held by typing keyboard, so keyup always releases

document.addEventListener('keyup', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const k = e.key.toLowerCase();
  if (pianoKeyMap[k] !== undefined && typingDown.get(k)) releasePianoKey(k);
});

// release all typing keys when the window loses focus
addEventListener('blur', () => {
  for (const [k] of typingDown) releasePianoKey(k);
});

function releaseTypingKeys() {
  for (const [k] of typingDown) {
    const note = pianoKeyMap[k];
    typingDown.delete(k);
    const target = pianoPlayTarget();
    if (target) engine.hit(target.padId, target.chan.id, note, 0, false);
    const el = document.querySelector(`.roll-key[data-key="${note}"]`);
    if (el) el.classList.remove('down');
  }
}

// ---------- themes (colors at the top of styles.css) ----------
// the bar above plugin windows is drawn by the engine: tell it the colors
function colorPluginWindows() {
  const hex = (n) => parseInt(cssVar(n).slice(1), 16);
  window.localdaw.rtFxColors?.(['--card', '--text-bright', '--text-dim', '--divider', '--card-on'].map(hex));
}
const THEMES = [['slate', 'Slate Gray'], ['midnight', 'Midnight Black'], ['granite', 'Granite White']];
function showThemes() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = '<div class="modal theme-modal"><h2>Themes</h2><div class="theme-row"></div></div>';
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) closeModal(overlay); });
  const now = () => document.documentElement.dataset.theme;
  overlay.querySelector('.theme-row').append(...THEMES.map(([id, name]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'theme-card';
    b.innerHTML = `<span class="theme-pic" data-theme="${id}" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span></span>`;
    b.lastElementChild.textContent = name;
    b.setAttribute('aria-pressed', String(now() === id));
    b.addEventListener('click', () => {
      if (now() === id) return;
      localStorage.setItem('raku.theme', id);
      const put = () => {
        document.documentElement.dataset.theme = id;
        overlay.querySelectorAll('.theme-card').forEach((c) => c.setAttribute('aria-pressed', String(c === b)));
        view.painted = ''; // draw the grid and displays in the new colors
        document.querySelector('#master-strip .scope canvas')._drawn = false;
        paint(); stepEq(0); refreshPad();
        colorPluginWindows();
      };
      if (document.startViewTransition && !REDUCED_MOTION.matches) document.startViewTransition(put); else put();
    });
    return b;
  }));
  document.body.appendChild(overlay);
}

// ---------- audio control: speakers, microphone, ASIO ----------
var audioSettings = {};
try { audioSettings = JSON.parse(localStorage.getItem('raku.audio') || '{}'); } catch (e) {}

async function showAudioControl() {
  closeLibrary();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal audio-modal">
      <h2>Audio Control</h2>
      <div class="audio-row"><span>System</span>
        <div class="seg" id="au-system"><button type="button" data-asio="">Windows</button><button type="button" data-asio="1">ASIO</button></div></div>
      <div class="audio-row" data-for="asio"><span>Device</span><div class="audio-pair"><select id="au-driver"></select><button class="btn" id="au-panel" type="button">Driver Settings</button></div></div>
      <div class="audio-row"><span>Output</span><select id="au-output"></select></div>
      <div class="audio-row" data-for="windows"><span>Input</span><select id="au-input"></select></div>
      <div class="audio-row"><span id="au-channel-label">Channel</span><select id="au-channel"></select></div>
      <div class="audio-row"><span>Hear yourself</span>
        <div class="seg" id="au-hear"><button type="button" data-on="">Off</button><button type="button" data-on="1">On</button></div></div>
      <div class="audio-row"><span>MIDI in</span><select id="au-midi"></select></div>
      <div class="audio-row"><span>Mic level</span><div class="audio-level"><div></div></div></div>
      <div class="audio-status" role="status"></div>
    </div>`;
  document.body.appendChild(overlay);
  const q = (s) => overlay.querySelector(s);
  let list = { outputs: [], inputs: [], drivers: [] }, info = {}, level = 0;
  const cfg = audioSettings;
  const close = () => closeModal(overlay);
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) close(); });

  const fill = (sel, options, value) => {
    const key = JSON.stringify(options);
    if (sel._key !== key) { sel._key = key; sel.replaceChildren(...options.map(([v, t]) => new Option(t, v))); }
    sel.value = options.some(([v]) => v === value) ? value : options[0]?.[0] ?? '';
    sel.disabled = !options.length;
  };
  let midiDone = false;
  const show = () => {
    const asio = !!cfg.asio;
    overlay.querySelectorAll('#au-hear button').forEach((b) => { const on = !!b.dataset.on === hearSelf; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    overlay.querySelectorAll('#au-system button').forEach((b) => { const on = !!b.dataset.asio === asio; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    overlay.querySelectorAll('[data-for]').forEach((r) => { r.hidden = (r.dataset.for === 'asio') !== asio; });
    fill(q('#au-driver'), list.drivers.map((d) => [d, d]), cfg.driver);
    const pairs = (n) => Array.from({ length: Math.max(1, n >> 1) }, (_, i) => [String(i * 2), `${i * 2 + 1} + ${i * 2 + 2}`]);
    const def = (name) => ['', 'Windows default' + (name ? ` (${name})` : '')];
    fill(q('#au-output'), asio ? pairs(info.asio ? info.outputs : 2) : [def(list.output_default), ...list.outputs.map((d) => [d.id, d.name])], asio ? String(cfg.out_first || 0) : cfg.output || '');
    fill(q('#au-input'), [def(list.input_default), ...list.inputs.map((d) => [d.id, d.name])], cfg.input || '');
    q('#au-channel-label').textContent = asio ? 'Input' : 'Channel';
    const n = Math.max(1, info.inputs || 0, (cfg.in_first || 0) + (cfg.in_stereo ? 2 : 1));
    fill(q('#au-channel'), [...Array.from({ length: n }, (_, i) => [`${i}`, `Input ${i + 1}`]), ...Array.from({ length: n >> 1 }, (_, i) => [`${i * 2}s`, `Inputs ${i * 2 + 1} + ${i * 2 + 2} (stereo)`])], (cfg.in_first || 0) + (cfg.in_stereo ? 's' : ''));
    q('#au-panel').disabled = !info.asio;
    const error = asio && !list.drivers.length && list.ok ? 'No ASIO driver found. Install the one made for your audio interface.' : info.error || info.input_error;
    const st = q('.audio-status');
    st.textContent = error || (info.rate ? `Running at ${+(info.rate / 1000).toFixed(1)} kHz, ${Math.round(info.delay_ms)} ms delay` : 'Starting…');
    st.classList.toggle('bad', !!error);
  };
  const change = (part) => {
    Object.assign(cfg, part);
    localStorage.setItem('raku.audio', JSON.stringify(cfg));
    engine.setAudio({ ...cfg });
    info = {};
    show();
  };
  q('#au-hear').title = 'Armed tracks play your microphone, with their plugins. Use headphones';
  overlay.querySelectorAll('#au-hear button').forEach((b) => b.addEventListener('click', () => { setHearSelf(!!b.dataset.on); show(); }));
  overlay.querySelectorAll('#au-system button').forEach((b) => b.addEventListener('click', () => {
    if (!!b.dataset.asio !== !!cfg.asio) change({ asio: !!b.dataset.asio, driver: cfg.driver || list.drivers[0] || '', in_first: 0, in_stereo: false });
  }));
  q('#au-driver').addEventListener('change', (e) => change({ driver: e.target.value, in_first: 0, in_stereo: false, out_first: 0 }));
  q('#au-output').addEventListener('change', (e) => change(cfg.asio ? { out_first: +e.target.value } : { output: e.target.value }));
  q('#au-input').addEventListener('change', (e) => change({ input: e.target.value, in_first: 0, in_stereo: false }));
  q('#au-channel').addEventListener('change', (e) => change({ in_first: parseInt(e.target.value, 10), in_stereo: e.target.value.endsWith('s') }));
  q('#au-panel').addEventListener('click', () => window.localdaw.audioPanel());
  show();
  syncMic();

  // MIDI in device: enumerated the first time this panel opens, then remembered
  if (!midiDone) {
    midiDone = true;
    try {
      const mids = await midiList();
      const sel = q('#au-midi');
      fill(sel, [['', 'None']].concat(mids.map((d) => [String(d.id), d.name])), cfg.midiIn || '');
      sel.addEventListener('change', (e) => { change({ midiIn: e.target.value || '' }); midiOpen(e.target.value ? Number(e.target.value) : null); });
    } catch (e) {
      q('#au-midi').replaceChildren(new Option('MIDI not available', ''));
    }
  }

  let last = performance.now();
  requestAnimationFrame(function meter(now) {
    if (!overlay.isConnected) return;
    const [l, r] = engine.micLevel();
    level = riseFall(level, loudness(Math.max(l, r)), Math.min(50, now - last)); last = now;
    q('.audio-level div').style.clipPath = `inset(0 ${(100 - level * 100).toFixed(1)}% 0 0)`;
    requestAnimationFrame(meter);
  });
  for (let i = 0; overlay.isConnected && !overlay.classList.contains('closing'); i++) {
    if (i % 5 === 0) { const l = await window.localdaw.audioList(); if (l.ok) list = l; } // plugged in or out meanwhile
    info = await window.localdaw.audioInfo();
    if (document.activeElement?.tagName !== 'SELECT' || !overlay.contains(document.activeElement) || i < 3) show();
    await new Promise((res) => setTimeout(res, 500));
  }
  setTimeout(syncMic, 200); // microphone off again, unless a track is armed
}

// ---------- MIDI input: a keyboard or pad controller playing the open instrument ----------
// Web MIDI, built into Chromium — no native rebuild needed. Notes go straight
// through engine.hit(), so they sound exactly like pressing the piano roll keys:
// a drum sound is transposed by key, an instrument plugin gets note on/off.
let midiAccess = null, midiInput = null;
const midiDown = new Set();   // keys held by MIDI right now, so they always release
let midiWarned = false;       // the "open a piano roll" hint, shown once
let midiLightUntil = 0;       // the control-bar activity dot glows till then

async function midiList() {
  if (!navigator || !navigator.requestMIDIAccess) return [];
  if (!midiAccess) midiAccess = await navigator.requestMIDIAccess();
  const out = [];
  for (const input of midiAccess.inputs.values()) out.push({ id: input.id, name: input.name });
  return out;
}
function midiOpen(id) {
  midiClose();
  if (!midiAccess) return false;
  const input = midiAccess.inputs.get(id);
  if (!input) return false;
  midiInput = input;
  input.onmidimessage = (e) => midiOnMessage(e.data);
  return true;
}
function midiClose() {
  if (midiInput) { try { midiInput.onmidimessage = null; } catch (e) {} midiInput = null; }
  midiAllOff();
}
// every held MIDI key off: closing the instrument, or losing the window
function midiAllOff() {
  const c = rollChan();
  if (c) for (const k of midiDown) engine.hit(padWin.id, c.id, k, 0, false);
  midiDown.clear();
  const el = $('midi-light'); if (el) el.classList.remove('on');
}
// does any pad channel have an instrument plugin loaded?
function hasInstrumentPlugin() {
  for (const t of state.tracks) {
    if (!t?.pad) continue;
    for (const c of t.pad.chans) if (c.plugin) return true;
  }
  return false;
}
// first instrument channel (has a plugin) across all pads — target for global piano
function firstInstrumentChan() {
  for (const t of state.tracks) {
    if (!t?.pad) continue;
    const c = t.pad.chans.find((x) => x.plugin);
    if (c) return { padId: t.pad.id, chan: c };
  }
  return null;
}
// where the typing keyboard plays: the open piano roll's channel, or globally
// the first instrument channel once a plugin + piano roll both exist
function pianoPlayTarget() {
  if (padWin) {
    const c = rollChan();
    if (c) return { padId: padWin.id, chan: c };
  }
  return firstInstrumentChan();
}
function rollChan() {
  if (!padWin) return null;
  const t = padTrack();
  if (!t) return null;
  return t.pad.chans.find((c) => c.id === padWin.roll);
}
function midiOnMessage(data) {
  const [status, key, vel] = data;
  const cmd = status & 0xf0;
  let on;
  if (cmd === 0x90) on = vel > 0;          // note on; velocity 0 means off
  else if (cmd === 0x80) on = false;       // note off
  else return;                             // ignore everything else (CC, pitch bend …)
  const v = Math.max(0, Math.min(1, (vel || 64) / 127));
  const c = rollChan();
  if (!c) {
    if (!midiWarned) { midiWarned = true; flashStatus("MIDI in is open — open a pad's piano roll to play it"); }
  } else {
    engine.hit(padWin.id, c.id, key, v, on);
    if (on) midiDown.add(key); else midiDown.delete(key);   // always track so blur/close always releases
    const k = padWin.el.querySelector(`.roll-key[data-key="${key}"]`);
    if (k) k.classList.toggle('down', on);
  }
  midiLightUntil = performance.now() + 150;
  const el = $('midi-light');
  if (el) {
    el.classList.add('on');
    setTimeout(() => { if (el && performance.now() >= midiLightUntil) el.classList.remove('on'); }, 170);
  }
}

// ---------- boot ----------
engine.setAudio(audioSettings);
engine.hear(hearSelf);
// restore the MIDI input chosen last time (silent when MIDI isn't available here)
(async () => {
  try {
    const saved = audioSettings.midiIn;
    if (saved !== undefined) {
      const list = await midiList();
      if (list.some((d) => String(d.id) === saved)) midiOpen(saved);
    }
  } catch (e) { /* MIDI is not available on this machine — everything else still works */ }
})();
colorPluginWindows();
engine.fxHooks = { state: (uid) => fxStates.get(uid), capture: captureFxStates };
engine.init(state);
engine.onFxError = (name, why) => flashStatus(name + ': ' + why);
engine.onInstrument = instrumentLoaded;
engine.onTick = (d) => {
  if (d.peaks) addTakePeaks(d.peaks);
  if (lib?.playing && !engine.previewing()) { lib.playing = null; showPreview(); }
  if (micIsOn || d.previewing || d.scope) invalidate();
};
engine.onEnded = () => {
  if (recSession) stopRecording();
  state.playing = false;
  $('btn-play').classList.remove('on');
  $('btn-play').innerHTML = PLAY_ICON;
  state.playheadBeat = 0; engine.seek(0);
  updatePlayhead(); updateTimeDisplay(); animateMeters();
};
engine.onStretch = (busy) => flashStatus(busy === null ? 'Close Raku completely and start it again to finish the update' : busy ? 'Stretching…' : 'Stretched');
$('tools').addEventListener('click', (e) => { const b = e.target.closest('.tbtn'); if (b) { setTool(b.dataset.tool); b.blur(); } }); // (so Space still plays)
setTool('pencil');
renderRuler();
renderTimeline();
renderTrackHeaders();
renderMixer();
mixerGrip();
renderProjectTitle();
updateTimeDisplay();
engine.setLoop(state.loop, state.loopRange);

// subtle CPU / RAM corner readout — on only if the Settings toggle is on
if (cpuRamEnabled()) perfShow(true);

// ---------- autosave (silent, every 2 min while dirty — toggle in Settings) ----------
setInterval(async () => {
  if (!state.dirty || !autosaveEnabled() || window.collab?.guest) return;
  if (saving) return;
  try { await writeProject(null); flashStatus('Autosaved'); } catch (err) { flashStatus('Autosave failed: ' + err.message); }
}, 120000);

// main process asks us to save before closing (unsaved-changes guard)
window.localdaw.onRequestSave?.(async () => {
  await window.collab?.leaveNow(); // it is about your own project
  await saveProject();
  if (!state.dirty) window.localdaw.requestClose();
});
// closing with a plugin window still open: did you turn anything in there since the last save?
const editorsUp = new Set();
async function lookAtKnobs() {
  const was = new Map([...editorsUp].map((k) => [k, fxStates.get(k)]));
  if (window.collab?.guest) return;
  await captureFxStates();
  if ([...was].some(([k, s]) => fxStates.get(k) !== s && allSlots().some((f) => f.uid === k))) markDirty();
}
window.localdaw.onLook?.(async () => { try { await lookAtKnobs(); } finally { window.localdaw.looked(); } });

// ---------- window buttons (minimize, maximize, close) ----------
{
  const btns = $('win-btns');
  const showMax = (on) => {
    btns.classList.toggle('max', on);
    const b = btns.querySelector('[data-do="max"]');
    b.title = on ? 'Restore' : 'Maximize';
    b.setAttribute('aria-label', b.title);
  };
  btns.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    b.blur(); // so Space still plays
    window.localdaw.winDo(b.dataset.do);
  });
  window.localdaw.onWinMax(showMax);
  window.localdaw.winState().then(({ maximized }) => {
    btns.hidden = false;
    document.body.classList.add('frameless');
    showMax(maximized);
  }).catch(() => {}); // still the old window until the app is restarted
}

// ===== Raku Studio: version, settings, startup screen =====
// single source of truth: package.json, fetched from the main process
let VERSION_LABEL = '';
(function loadAppVersion() {
  window.localdaw.appVersion?.().then((r) => { if (r.ok) VERSION_LABEL = r.version; }).catch(() => {});
})();

function autosaveEnabled() {
  return localStorage.getItem('raku.autosave') !== 'off';
}
function cpuRamEnabled() {
  return localStorage.getItem('raku.cpuRam') === 'on';
}

// "just now", "3 hours ago", "Dec 24"
function timeAgo(date) {
  const min = (Date.now() - new Date(date)) / 60000, some = (n, what) => `${n} ${what}${n === 1 ? '' : 's'} ago`;
  if (!isFinite(min)) return '';
  if (min < 2) return 'just now';
  if (min < 60) return some(Math.floor(min), 'minute');
  if (min < 24 * 60) return some(Math.floor(min / 60), 'hour');
  if (min < 7 * 24 * 60) return some(Math.floor(min / 1440), 'day');
  return new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// ---------- VST plugin browser ----------
// the folders you picked: only those are scanned
function pluginFolders() {
  try { const l = JSON.parse(localStorage.getItem('raku.vst.customDirs') || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
}
let vstProgress = null;
window.localdaw.onVstProgress?.((p) => vstProgress?.(p));
function showVstBrowser() {
  let vstPlugins = savedPlugins();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal vst-modal';
  modal.innerHTML = `
    <h2>Plugins</h2>
    <div class="vst-toolbar">
      <input class="vst-input" id="vst-search" type="text" placeholder="Filter by name…" />
      <button class="btn" id="vst-rescan" type="button">Scan</button>
    </div>
    <div class="vst-toolbar">
      <input class="vst-input" id="vst-custom-dir" type="text" placeholder="Add a custom folder (e.g. C:\\VST)…" />
      <button class="btn" id="vst-add-dir" type="button">Add Folder</button>
    </div>
    <div class="vst-dirs" id="vst-dirs"></div>
    <div class="vst-list" id="vst-list"></div>
    <div class="vst-status" id="vst-status"></div>
  `;
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  const close = () => { if (scanning) window.localdaw.vstStop(); closeModal(overlay); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  let scanning = false;
  const scanBtn = modal.querySelector('#vst-rescan');
  const dirsEl = modal.querySelector('#vst-dirs');
  const dirInput = modal.querySelector('#vst-custom-dir');
  const listEl = modal.querySelector('#vst-list');
  const statusEl = modal.querySelector('#vst-status');
  const searchEl = modal.querySelector('#vst-search');

  const renderList = () => {
    const q = (searchEl.value || '').toLowerCase();
    const rows = vstPlugins.filter((p) => p.name.toLowerCase().includes(q));
    listEl.innerHTML = '';
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'vst-empty';
      empty.textContent = vstPlugins.length
        ? 'No plugins match that filter.'
        : pluginFolders().length ? 'Press Scan to look for plugins in your folders.' : 'Add the folder your plugins are in, then press Scan.';
      listEl.appendChild(empty);
      return;
    }
    for (const p of rows) {
      const row = document.createElement('div');
      row.className = 'vst-row';
      row.title = p.path;
      const name = document.createElement('span');
      name.className = 'vst-name';
      name.textContent = p.name;
      row.appendChild(name);
      const badge = document.createElement('span');
      badge.className = 'vst-badge ' + 'vst-' + p.type.toLowerCase();
      badge.textContent = p.type;
      row.appendChild(badge);
      if (p.arch === 'x86') {
        const xb = document.createElement('span');
        xb.className = 'vst-badge vst-x86';
        xb.title = "32-bit — won't load in this 64-bit app";
        xb.textContent = '32-bit';
        row.appendChild(xb);
      }
      const pth = document.createElement('span');
      pth.className = 'vst-path';
      pth.textContent = p.path;
      row.appendChild(pth);
      listEl.appendChild(row);
    }
  };
  searchEl.addEventListener('input', renderList);

  // the folders, in one line that scrolls sideways
  const renderDirs = () => {
    const dirs = pluginFolders();
    dirsEl.replaceChildren(...(dirs.length ? dirs : ['']).map((d) => {
      const el = document.createElement('span');
      el.className = 'vst-dir';
      el.textContent = d || 'No folders added yet';
      if (d) {
        const x = document.createElement('button');
        x.type = 'button'; x.textContent = '×'; x.title = 'Remove this folder'; x.setAttribute('aria-label', 'Remove ' + d);
        x.addEventListener('click', () => { setDirs(pluginFolders().filter((o) => o !== d)); });
        el.appendChild(x);
      }
      return el;
    }));
    scanBtn.disabled = !scanning && !dirs.length;
    scanBtn.title = scanBtn.disabled ? 'Add a folder first' : '';
  };
  const setDirs = (dirs) => {
    localStorage.setItem('raku.vst.customDirs', JSON.stringify(dirs));
    renderDirs();
    if (!vstPlugins.length) renderList();
  };
  dirsEl.addEventListener('wheel', (e) => { e.preventDefault(); dirsEl.scrollLeft += e.deltaY || e.deltaX; }, { passive: false });
  dirsEl.addEventListener('pointerdown', (e) => {
    if (e.button || e.target.closest('button') || e.offsetY > dirsEl.clientHeight) return; // (below that: the scrollbar)
    const x0 = e.clientX, from = dirsEl.scrollLeft;
    const move = (ev) => { dirsEl.scrollLeft = from - (ev.clientX - x0); };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  });

  const addFolder = async () => {
    const typed = dirInput.value.trim();
    let picked;
    if (typed) {
      const dir = await window.localdaw.vstFolder(typed);
      if (!dir) { statusEl.textContent = 'There is no such folder'; return; }
      picked = [dir];
      dirInput.value = '';
    } else picked = await window.localdaw.vstPickFolders();
    if (!picked.length) return;
    const dirs = pluginFolders();
    for (const d of picked) if (!dirs.some((o) => o.toLowerCase() === d.toLowerCase())) dirs.push(d);
    setDirs(dirs);
    dirsEl.scrollLeft = dirsEl.scrollWidth; // show the new one
    if (!scanning) statusEl.textContent = '';
  };

  const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const scan = async () => {
    if (scanning) { window.localdaw.vstStop(); return; }
    scanning = true;
    scanBtn.textContent = 'Stop Scanning';
    statusEl.textContent = 'Scanning…';
    const mine = vstProgress = (p) => { statusEl.textContent = `Scanning… ${plural(p.found, 'plugin')} found`; };
    const t0 = performance.now();
    const res = await window.localdaw.vstScan(pluginFolders()).catch((e) => ({ ok: false, error: e.message }));
    if (vstProgress === mine) vstProgress = null;
    scanning = false;
    scanBtn.textContent = 'Scan';
    renderDirs();
    if (!res.ok) { statusEl.textContent = 'Scan failed' + (res.error ? `: ${res.error}` : ''); return; }
    if (res.stopped) { // stopped halfway: nothing you already had gets lost
      const now = new Set(res.plugins.map((p) => p.path.toLowerCase()));
      vstPlugins = [...res.plugins, ...vstPlugins.filter((p) => !now.has(p.path.toLowerCase()))].sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
      statusEl.textContent = `Stopped. ${plural(res.plugins.length, 'plugin')} found so far`;
    } else {
      vstPlugins = res.plugins;
      statusEl.textContent = `${plural(vstPlugins.length, 'plugin')} found in ${plural(res.scanned.length, 'folder')} · ${((performance.now() - t0) / 1000).toFixed(1)} s`;
      if (res.missing.length) statusEl.textContent += ` · not there anymore: ${res.missing.join(', ')}`;
    }
    localStorage.setItem('raku.vst.list', JSON.stringify(vstPlugins)); // the chain window reads this
    renderList();
  };
  scanBtn.addEventListener('click', scan);
  modal.querySelector('#vst-add-dir').addEventListener('click', addFolder);
  dirInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && dirInput.value.trim()) addFolder(); });
  renderDirs();
  renderList();
  if (vstPlugins.length) statusEl.textContent = `${vstPlugins.length} plugins from the last scan`;
}

// ---------- settings & about ----------
// ---------- custom dialogs: Raku's own modals instead of Windows popups ----------
window.localdaw.onDialog?.((d) => {
  const { id, type, title, message, detail, buttons, defaultId = 0, cancelId = null } = d;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const typeColor = type === 'warning' ? 'var(--amber)' : type === 'error' ? 'var(--red)' : type === 'question' ? 'var(--green)' : 'var(--text-bright)';
  const btns = buttons.map((label, i) => {
    const isDefault = i === defaultId;
    const isCancel = cancelId !== null && i === cancelId;
    return `<button type="button" class="btn ${isDefault ? 'btn-default' : ''} ${isCancel ? 'btn-cancel' : ''}" data-idx="${i}">${label}</button>`;
  }).join('');
  overlay.innerHTML = `
    <div class="modal dialog-modal">
      <h2 style="color:${typeColor}">${title}</h2>
      <div class="dialog-message">${message}</div>
      ${detail ? `<div class="dialog-detail">${detail}</div>` : ''}
      <div class="dialog-buttons">${btns}</div>
    </div>`;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) { if (cancelId !== null) answerDialog(cancelId); closeModal(overlay); } });
  document.body.appendChild(overlay);
  const answerDialog = (idx) => { closeModal(overlay); window.localdaw.dialogResponse?.(id, idx); };
  overlay.querySelectorAll('.dialog-buttons button').forEach((b) => {
    b.addEventListener('click', () => answerDialog(Number(b.dataset.idx)));
  });
  // focus the default button
  const defBtn = overlay.querySelector(`.dialog-buttons button[data-idx="${defaultId}"]`);
  if (defBtn) defBtn.focus();
});

// show the about box as a Raku modal
window.localdaw.onAbout?.(showAbout);
function showAbout() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal dialog-modal">
      <h2 style="color:var(--green)">About Raku Studio</h2>
      <div class="dialog-message">Raku Studio v${VERSION_LABEL}</div>
      <div class="dialog-detail">Local-first DAW — your projects never leave your machine.<br>No accounts, no cloud, no subscriptions.</div>
      <div class="dialog-buttons"><button type="button" class="btn btn-default" data-idx="0">OK</button></div>
    </div>`;
  const answerDialog = (idx) => { closeModal(overlay); };
  overlay.querySelectorAll('.dialog-buttons button').forEach((b) => {
    b.addEventListener('click', () => answerDialog(Number(b.dataset.idx)));
  });
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(overlay); });
  document.body.appendChild(overlay);
  overlay.querySelector('.dialog-buttons button').focus();
}

function showSettings() {
  // re-renderable: drop any previous settings overlay so captures refresh cleanly
  document.querySelectorAll('.modal-overlay.settings-overlay').forEach((x) => x.remove());
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay settings-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal settings-modal';
  modal.innerHTML = `
    <h2>Settings</h2>
    <div class="version-badge" title="This build of Raku Studio">
      <span class="vname">Raku Studio</span>
      <span class="vnum">${VERSION_LABEL}</span>
    </div>
    <div class="settings-row">
      <div class="settings-label">Updates</div>
      <div class="settings-field">
        <button class="btn" id="upd-check" type="button">Check for updates</button>
        <div class="upd-status" id="upd-status">Running ${VERSION_LABEL}</div>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">Projects folder</div>
      <div class="settings-field">
        <button class="btn" id="open-pfolder" type="button">Open Folder</button>
        <div class="upd-status">Saved in Documents\\Raku Studio\\Projects</div>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">Autosave</div>
      <div class="settings-field">
        <label class="toggle switch"><input type="checkbox" id="set-autosave" ${autosaveEnabled() ? 'checked' : ''}/><span class="switch-slider"></span> Every 2 minutes while there are unsaved changes</label>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">CPU &amp; RAM</div>
      <div class="settings-field">
        <label class="toggle switch"><input type="checkbox" id="set-cpuram" ${cpuRamEnabled() ? 'checked' : ''}/><span class="switch-slider"></span> Show CPU and RAM usage in the corner</label>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">Piano roll keys</div>
      <div class="settings-field">
        <label class="toggle switch"><input type="checkbox" id="set-pianolabels" ${pianoKeyLabelsOn ? 'checked' : ''}/><span class="switch-slider"></span> Show computer keys on the piano roll keys (e.g. Z plays C3)</label>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">Keybinds</div>
      <div class="settings-field keybind-section">
        <div class="preset-row"><span style="opacity:0.7;font-size:11px">Preset:</span> <span id="kb-preset-wrap"></span></div>
        <div class="piano-wrap"><div id="piano-keyboard"></div></div>
        <div id="keybinds-list"></div>
      </div>
    </div>
    <div class="settings-about">
      Local-first music production. No accounts, no cloud, no telemetry —
      every project lives on your own disk.
    </div>
    <div class="modal-hint">Click anywhere to close</div>`;
  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(overlay); });
  document.body.appendChild(overlay);

  modal.querySelector('#open-pfolder').addEventListener('click', () => window.localdaw.openProjectsFolder());
  const autosaveBox = modal.querySelector('#set-autosave');
  autosaveBox.addEventListener('change', () => {
    localStorage.setItem('raku.autosave', autosaveBox.checked ? 'on' : 'off');
  });
  const cpuramBox = modal.querySelector('#set-cpuram');
  cpuramBox.addEventListener('change', () => {
    localStorage.setItem('raku.cpuRam', cpuramBox.checked ? 'on' : 'off');
    perfShow(cpuramBox.checked); // show / hide the corner counter right away
  });
  const pianolabelsBox = modal.querySelector('#set-pianolabels');
  pianolabelsBox.addEventListener('change', () => {
    pianoKeyLabelsOn = pianolabelsBox.checked;
    localStorage.setItem('raku.pianoKeyLabels', pianoKeyLabelsOn ? 'on' : 'off');
    if (padWin && padWin.active) drawPadWindow(); // redraw the roll with / without labels
  });

  renderKeybindsList();
  const presetWrap = modal.querySelector('#kb-preset-wrap');
  presetWrap.appendChild(renderPresetDropdown());
  renderPianoKeyboard();

  // a new change on GitHub that this copy doesn't have yet is an update
  const updBtn = modal.querySelector('#upd-check');
  const updStatus = modal.querySelector('#upd-status');
  const showUpdate = (res) => {
    if (!res.ok) { updStatus.textContent = 'Could not check. ' + res.reason; return; }
    if (!res.update) { updStatus.textContent = "You're up to date (" + VERSION_LABEL + ')'; return; }
    const u = res.update, line = document.createElement('div'), what = document.createElement('div'), row = document.createElement('div');
    line.className = 'upd-new'; line.textContent = `New update from ${u.by}, ${timeAgo(u.date)}`;
    what.textContent = `“${u.message}” (${u.files} file${u.files === 1 ? '' : 's'} changed)`;
    row.className = 'upd-links';
    const link = document.createElement('button');
    link.className = 'btn link-btn'; link.type = 'button'; link.textContent = 'See Changes';
    link.addEventListener('click', () => window.localdaw.openExternal(u.changes));
    row.appendChild(link);
    updStatus.replaceChildren(line, what, row);
    updBtn.textContent = 'Update Now';
  };
  if (foundUpdate) showUpdate(foundUpdate);
  // ignore clicks faster than 3s apart so GitHub doesn't rate-limit us
  let lastUpdCheck = 0;
  updBtn.addEventListener('click', async () => {
    const now = Date.now();
    if (now - lastUpdCheck < 3000) return;
    lastUpdCheck = now;
    updBtn.disabled = true;
    updStatus.textContent = 'Checking…';
    const res = await lookForUpdate();
    showUpdate(res);
    // one click does it all: look, bring it over, start again
    if (res.ok && res.update) {
      const r = await installUpdate();
      if (r.reason) updStatus.textContent = r.reason;
    }
    updBtn.disabled = false;
  });
}

// render the keybinds list inside Settings. Conflicts are shown inline on the
// actual row (red dot + tooltip), not in a separate list.
function renderKeybindsList() {
  const container = document.getElementById('keybinds-list');
  if (!container) return;
  const conflicts = keybindConflicts();
  const conflicted = new Set();   // entry ids that share a combo
  const conflictWith = new Map(); // entry id -> names of the other entries sharing it
  for (const [combo, list] of conflicts) {
    for (const entry of list) {
      conflicted.add(entry.id);
      const others = list.filter((x) => x.id !== entry.id).map((x) => x.label).join(', ');
      conflictWith.set(entry.id, others);
    }
  }
  container.innerHTML = '';
  for (const entry of KB_ENTRIES.filter((e) => e.category === 'app')) {
    const isConflict = conflicted.has(entry.id);
    const row = document.createElement('div');
    row.className = 'keybind-row' + (isConflict ? ' conflict' : '');
    const label = document.createElement('span');
    label.className = 'keybind-label';
    label.textContent = entry.label;
    if (isConflict) label.title = 'Shares key with: ' + conflictWith.get(entry.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'keybind-btn' + (capturingId === entry.id ? ' capturing' : '') + (isConflict ? ' conflict' : '');
    if (capturingId === entry.id) btn.textContent = 'Press combo, then ⏎';
    else btn.textContent = comboLabel(effectiveCombo(entry));
    btn.dataset.id = entry.id;
    btn.addEventListener('click', () => { capturingId = entry.id; renderKeybindsList(); renderPianoKeyboard(); });
    const cat = document.createElement('span');
    cat.className = 'keybind-cat';
    cat.textContent = 'app';
    row.append(label, btn, cat);
    container.appendChild(row);
  }
}

// visual piano keyboard: shows which computer key plays each note.
// click a key to reassign it (press combo, then ⏎).
function renderPianoKeyboard() {
  const container = document.getElementById('piano-keyboard');
  if (!container) return;
  const conflicts = keybindConflicts();
  const conflictedIds = new Set();
  for (const [, list] of conflicts) for (const e of list) conflictedIds.add(e.id);
  const LO = 48, HI = 84; // C3 … C6
  const whiteKeys = [];
  for (let k = LO; k <= HI; k++) if (!isBlackPiano(k)) whiteKeys.push(k);
  container.innerHTML = '';
  container.style.position = 'relative';
  const whiteWrap = document.createElement('div');
  whiteWrap.className = 'piano-whites';
  for (const k of whiteKeys) {
    const d = document.createElement('div');
    d.className = 'piano-key white';
    d.dataset.note = k;
    const ck = computerKeyForNote(k);
    const label = document.createElement('span');
    label.className = 'piano-key-label';
    label.textContent = ck ? ck.toUpperCase() : '';
    d.appendChild(label);
    const entries = KB_ENTRIES.filter((e) => e.category === 'piano' && e.note === k);
    const conflicted = entries.some((e) => conflictedIds.has(e.id));
    if (conflicted) d.classList.add('conflict');
    if (capturingNote === k) d.classList.add('capturing');
    d.addEventListener('click', () => { capturingNote = k; renderKeybindsList(); renderPianoKeyboard(); });
    whiteWrap.appendChild(d);
  }
  container.appendChild(whiteWrap);
  for (let k = LO; k <= HI; k++) {
    if (!isBlackPiano(k)) continue;
    const below = document.querySelector(`.piano-key.white[data-note="${k - 1}"]`);
    const above = document.querySelector(`.piano-key.white[data-note="${k + 1}"]`);
    if (!below || !above) continue;
    const black = document.createElement('div');
    black.className = 'piano-key black';
    black.dataset.note = k;
    const ck = computerKeyForNote(k);
    black.textContent = ck ? ck.toUpperCase() : '';
    black.style.left = (below.offsetLeft + below.offsetWidth / 2 - 9) + 'px';
    const entries = KB_ENTRIES.filter((e) => e.category === 'piano' && e.note === k);
    const conflicted = entries.some((e) => conflictedIds.has(e.id));
    if (conflicted) black.classList.add('conflict');
    if (capturingNote === k) black.classList.add('capturing');
    black.addEventListener('click', () => { capturingNote = k; renderKeybindsList(); renderPianoKeyboard(); });
    container.appendChild(black);
  }
}

function isBlackPiano(k) { return [1, 3, 6, 8, 10].includes(k % 12); }

// preset dropdown for the keybinds section
function renderPresetDropdown() {
  const sel = document.createElement('select');
  sel.id = 'kb-preset';
  sel.className = 'btn preset-select';
  for (const [id, p] of Object.entries(KB_PRESETS)) {
    const o = document.createElement('option');
    o.value = id; o.textContent = p.name;
    if (id === kbPreset) o.selected = true;
    sel.appendChild(o);
  }
  sel.addEventListener('change', () => { applyPreset(sel.value); renderKeybindsList(); renderPianoKeyboard(); });
  return sel;
}

// ---------- updates ----------
let foundUpdate = null; // the last answer, if there was an update in it
async function lookForUpdate() {
  const res = await window.localdaw.checkUpdates();
  foundUpdate = res.ok && res.update ? res : res.ok ? null : foundUpdate;
  const foot = $('startup-version');
  foot.querySelector('.startup-update')?.remove();
  if (foundUpdate) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'startup-update'; b.textContent = 'New update available';
    b.addEventListener('click', showSettings);
    foot.append(b);
  }
  return res;
}
// Saves your work if you want, puts in the new files and starts Raku again
async function installUpdate() {
  if (window.collab?.guest) return { reason: 'You’re in someone else’s project. Leave it first' };
  if (recSession) return { reason: 'Stop recording first' };
  stop();
  await lookAtKnobs();
  if (state.dirty) {
    const a = await window.localdaw.askSave();
    if (a === 2) return {};
    if (a === 0) { await saveProject(); if (state.dirty) return { reason: 'Not updated, because the project isn’t saved' }; }
  }
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = '<div class="modal export-modal"><h2>Updating Raku</h2><div class="export-bar-wrap"><div class="export-bar"></div><div class="export-shine"></div></div><div class="export-status">Getting the new files…</div></div>';
  document.body.appendChild(overlay);
  const hold = (e) => { e.stopPropagation(); e.preventDefault(); }; // nothing to do but wait
  document.addEventListener('keydown', hold, true);
  updateStep = (at) => { overlay.querySelector('.export-bar').style.width = Math.round(at * 100) + '%'; };
  const r = await window.localdaw.installUpdate().catch((e) => ({ ok: false, reason: e.message }));
  if (r.updated) {
    localStorage.setItem('raku.updated', '1');
    overlay.querySelector('.export-status').textContent = 'Done. Raku starts again…';
    return {};
  }
  document.removeEventListener('keydown', hold, true);
  closeModal(overlay);
  return { reason: r.ok ? 'You’re up to date' : r.reason };
}
let updateStep = null;
window.localdaw.onUpdateStep?.((at) => updateStep?.(at));
// once, a moment after starting. Offline or busy: it just says nothing
setTimeout(async () => {
  await lookForUpdate();
  if (foundUpdate && !document.body.classList.contains('startup')) flashStatus('A new update is on GitHub. See Settings');
}, 2500);

// ---------- startup project screen ----------
function enterWorkspace() {
  document.body.classList.remove('startup'); // both screens cross-fade (styles.css)
  invalidate();
  syncMic();
  // a device that didn't come back since last time
  setTimeout(async () => { const i = await window.localdaw.audioInfo(); if (i.ok && i.error) flashStatus(i.error); }, 1500);
}

// return to the project screen (File menu)
function backToProjects() {
  if (window.collab?.mayLeave() === false) return;
  if (state.dirty && !confirm('Discard unsaved changes?')) return;
  markClean(); // (so it doesn't ask again)
  stop();
  if (recReady) recordOff();
  document.body.classList.add('startup');
  closeLibrary(); closeChain(); closeEq(); releaseTypingKeys(); closePad(); syncMic();
  fillStartupList();
  flashStatus('Pick a project');
}

function fillStartupList() {
  const listEl = document.getElementById('startup-projects');
  if (!listEl) return Promise.resolve();
  return window.localdaw.projectSelector().then((res) => {
    if (!res.ok || !listEl.isConnected) return;
    listEl.replaceChildren();
    const projects = res.projects || [];
    if (!projects.length) {
      listEl.innerHTML = '<div class="startup-empty">No projects yet — start a new one below.</div>';
      return;
    }
    projects.forEach((proj) => {
      const row = document.createElement('div');
      row.className = 'startup-row';
      row.title = proj.path;
      if (proj.thumb) {
        const img = document.createElement('img');
        img.className = 'startup-thumb';
        img.src = proj.thumb;
        img.alt = '';
        row.appendChild(img);
      }
      const name = document.createElement('span');
      name.className = 'startup-row-name';
      name.textContent = proj.name;
      const meta = document.createElement('span');
      meta.className = 'startup-row-meta';
      meta.textContent = proj.modified ? new Date(proj.modified).toLocaleDateString() : '';
      row.append(name, meta);
      row.addEventListener('click', () => openStartupProject(proj.path));
      listEl.appendChild(row);
    });
  });
}

async function openStartupProject(p) {
  const res = await window.localdaw.loadProjectByPath(p);
  if (!res.ok) return flashStatus('Could not open project: ' + (res.error || ''));
  try {
    const data = JSON.parse(res.data);
    const r = await applyProjectData(data, res.path);
    enterWorkspace();
    flashStatus(r.missing
      ? `Opened — warning: ${r.missing} audio clip${r.missing > 1 ? 's' : ''} missing its file`
      : 'Opened ' + res.path.split(/[\\/]/).pop());
  } catch (err) {
    flashStatus('Could not read project: ' + err.message);
  }
}

(function initStartupScreen() {
  const sc = document.getElementById('startup-screen');
  if (!sc) return;
  const vFoot = document.getElementById('startup-version');
  if (vFoot) vFoot.textContent = VERSION_LABEL + (localStorage.getItem('raku.updated') ? ' · Updated' : '');
  localStorage.removeItem('raku.updated');
  // reveal once the window is really on screen and the list is filled, so
  // the opening plays in one go
  const shown = new Promise((r) => { window.localdaw.onShown?.(r); setTimeout(r, 700); });
  Promise.all([shown, Promise.race([fillStartupList(), new Promise((r) => setTimeout(r, 500))])])
    .finally(() => requestAnimationFrame(() => document.body.classList.remove('booting')));

  document.getElementById('startup-new')?.addEventListener('click', () => {
    newProject();
    enterWorkspace();
  });
  document.getElementById('startup-open')?.addEventListener('click', async () => {
    if (await openProject()) enterWorkspace();
  });
  document.getElementById('startup-settings')?.addEventListener('click', showSettings);
})();

