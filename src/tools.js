// ===== Tools for the timeline (the buttons in the top bar) =====
//   Select   drag over empty space to pick several clips
//   Pencil   click an empty spot to put a clip there
//   Paint    drag to put one copy after another (and draw automation by hand)
//   Slice    click to cut; drag up or down to cut several tracks
//   Stretch  drag a clip to make its audio longer or shorter, at the same pitch
// Clips can be moved and trimmed with Select and Pencil.
// (Loaded before renderer.js; everything here runs only once that is up.)

let tool = 'pencil';
function setTool(t) {
  tool = t;
  document.querySelectorAll('#tools .tbtn').forEach((b) => { const on = b.dataset.tool === t; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  $('timeline').dataset.tool = t;
  hideCut();
}

// ---------- several clips at once ----------
const picked = new Set(); // the clips themselves; counts only while state.selectedClip is one of them
const mainClip = () => { const s = state.selectedClip; return s ? state.tracks[s.t]?.clips[s.c] : null; };
function pickedClips() {
  const main = mainClip();
  if (!main) return [];
  if (picked.size < 2 || !picked.has(main)) return [{ t: state.selectedClip.t, clip: main }];
  return state.tracks.flatMap((x, t) => x.clips.filter((c) => picked.has(c)).map((clip) => ({ t, clip })));
}
function pickOnly(clips) {
  picked.clear();
  for (const c of clips) picked.add(c);
  const t = state.tracks.findIndex((x) => x.clips.some((c) => picked.has(c)));
  state.selectedClip = t < 0 ? null : { t, c: state.tracks[t].clips.findIndex((c) => picked.has(c)) };
  if (t >= 0) state.selectedTrack = t;
}
// Shift or Ctrl + click: one more, or one less
function togglePick(t, c) {
  const clip = state.tracks[t].clips[c], now = new Set(pickedClips().map((x) => x.clip));
  if (now.has(clip)) now.delete(clip); else now.add(clip);
  pickOnly(now);
  syncTrackUi();
}

// ---------- what the pencil and the paint brush put down ----------
let brush = null; // { clip, track }: the clip you clicked or added last (never a pattern: those belong to their pad)
function setBrush(clip, track) { if (!clip.pad) brush = { clip, track }; }
function brushFor(track) {
  if (track.pad) return { name: 'Pad', pad: true, start: 0, len: padLen(track.pad), phase: 0, seed: 1 };
  if (brush && (!brush.clip.sample || sampleStore.has(brush.clip.sample))) {
    const c = { ...brush.clip };
    delete c.cid;
    if (!c.sample && !c.gen) { c.gen = brush.track.gen; c.kit = brush.track.kit; } // keeps playing its own instrument
    return c;
  }
  const id = projectSounds().pop();
  if (!id) return null;
  const { name, duration } = sampleStore.get(id);
  return { name, start: 0, len: Math.max(0.25, Math.ceil(songTempo().long(0, duration) * 4 - 1e-3) / 4), sample: id, seed: 1 };
}
const NO_BRUSH = 'Add a sound first (Library), then draw with it here';
const songBeat = (clientX) => Math.max(0, Math.min(TOTAL_BEATS, (clientX - wrapEl.getBoundingClientRect().left + wrapEl.scrollLeft) / state.pxPerBeat));
const songRow = (clientY) => Math.floor((clientY - wrapEl.getBoundingClientRect().top + wrapEl.scrollTop) / ROW_H);
// the start of the grid field that was clicked
function fieldAt(beat) { const u = SNAP_UNITS[state.snap]; return u ? Math.floor(beat / u + 1e-6) * u : beat; }

function pencilDown(e) {
  const ti = songRow(e.clientY), track = state.tracks[ti];
  if (!track) return;
  const c = brushFor(track);
  if (!c) return flashStatus(NO_BRUSH);
  const before = takeSnapshot();
  const from = c.start;
  c.start = Math.min(fieldAt(songBeat(e.clientX)), TOTAL_BEATS - c.len);
  settle(c, from);
  track.clips.push(c);
  renderTimeline(); updateStats();
  beginDrag(e, ti, track.clips.length - 1, 'move', before); // still held: it can be moved right away
}

// ---------- drawing with the button held: box, paint, slice, automation ----------
let stroke = null; // { kind, x, y, x0, y0, before, … }
function startStroke(e, s) {
  view.glides.clear();
  stroke = { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, moved: false, ...s };
  $('timeline').setPointerCapture(e.pointerId);
  invalidate();
}
function stepStroke(dt) {
  const { kind } = stroke;
  if (kind === 'point') return stepPoint();
  if (kind !== 'cut' && (stroke.x !== stroke.x0 || stroke.y !== stroke.y0 || kind === 'line')) edgeScroll(stroke.x, kind === 'line' ? undefined : stroke.y, dt);
  if (kind === 'line') return stepLine();
  if (kind === 'box') return stepBox();
  if (kind === 'paint') return stepPaint();
  if (kind === 'cut') showCut(stroke.x, stroke.y0, stroke.y);
}
function endStroke(e) {
  if (!stroke) return;
  const ok = e.type === 'pointerup', s = stroke;
  if (ok) { s.x = e.clientX; s.y = e.clientY; stepStroke(0); }
  stroke = null;
  hideValueBubble();
  $('sel-box').hidden = true;
  if (s.moved || s.kind !== 'box') { justDragged = true; setTimeout(() => { justDragged = false; }, 0); }
  if (s.kind === 'cut') { hideCut(); if (ok) cutHere(s); return; }
  if (s.kind === 'box') return;
  if (!s.moved) return invalidate();
  if (!ok) return cancelStroke(s);
  pushUndo(s.before);
  if (s.kind === 'paint') { updateStats(); engine.refreshEvents(); return; }
  if (s.fits) tempoDone(s.fits);
  autoChanged();
}
function cancelStroke(s) {
  if (s.kind === 'paint') {
    for (const t of state.tracks) t.clips = t.clips.filter((c) => !s.added.has(c));
    renderTimeline(); engine.refreshEvents();
  } else { s.row.points = JSON.parse(s.before).tracks[s.ti].points; autoChanged(); }
}

// ----- the box that picks clips
function boxDown(e) {
  const add = e.shiftKey || e.ctrlKey;
  startStroke(e, { kind: 'box', beat0: songBeat(e.clientX), top0: e.clientY + wrapEl.scrollTop, had: add ? new Set(pickedClips().map((x) => x.clip)) : new Set() });
}
function stepBox() {
  const s = stroke;
  if (!s.moved && Math.hypot(s.x - s.x0, s.y - s.y0) < 4) return;
  s.moved = true;
  const r = wrapEl.getBoundingClientRect(), beat = songBeat(s.x), a = Math.min(beat, s.beat0), b = Math.max(beat, s.beat0);
  const y0 = s.top0 - wrapEl.scrollTop - r.top, y1 = s.y - r.top, top = Math.min(y0, y1), bottom = Math.max(y0, y1);
  const el = $('sel-box');
  el.hidden = false;
  Object.assign(el.style, { left: a * state.pxPerBeat - wrapEl.scrollLeft + 'px', width: (b - a) * state.pxPerBeat + 'px', top: top + 'px', height: bottom - top + 'px' });
  const clips = new Set(s.had);
  state.tracks.forEach((t, i) => {
    const y = i * ROW_H - wrapEl.scrollTop;
    if (y > bottom || y + ROW_H - 6 < top) return;
    for (const c of t.clips) if (c.start < b && c.start + c.len > a) clips.add(c);
  });
  if (clips.size === picked.size && [...clips].every((c) => picked.has(c)) && (clips.size > 0) === !!state.selectedClip) return;
  pickOnly(clips);
  syncTrackUi();
}

// ----- the paint brush: copies side by side, only where there is room
function paintDown(e) {
  const ti = songRow(e.clientY), track = state.tracks[ti], el = e.target.closest('.clip');
  if (!track) return;
  let from;
  if (el) { // starts on a clip: more of that one, following on from it
    const c = track.clips[+el.dataset.c];
    selectClip(ti, +el.dataset.c);
    from = c.start;
  }
  const c = brushFor(track);
  if (!c) return flashStatus(NO_BRUSH);
  const u = SNAP_UNITS[state.snap], step = u ? Math.max(u, Math.ceil(c.len / u - 1e-3) * u) : c.len;
  startStroke(e, { kind: 'paint', before: takeSnapshot(), pad: track.pad?.id, from: from ?? fieldAt(songBeat(e.clientX)), step, added: new Set(), last: null });
  if (!el) stepPaint();
}
function stepPaint() {
  const s = stroke, ti = songRow(s.y), track = state.tracks[ti];
  if (!track || track.auto || (track.pad?.id || undefined) !== s.pad) { s.last = null; return; } // patterns stay on their pad, sounds off it
  const k = Math.floor((songBeat(s.x) - s.from) / s.step + 1e-6), first = s.last?.ti === ti ? s.last.k : k;
  s.last = { ti, k };
  let fresh = false;
  for (let i = Math.min(first, k); i <= Math.max(first, k); i++) {
    const at = s.from + i * s.step, c = brushFor(track);
    if (at < 0 || at + c.len > TOTAL_BEATS || track.clips.some((x) => x.start < at + c.len - 0.01 && x.start + x.len > at + 0.01)) continue;
    const was = c.start;
    c.start = at;
    settle(c, was);
    track.clips.push(c);
    s.added.add(c);
    s.moved = fresh = true;
  }
  if (fresh) renderTimeline();
}

// ----- the knife
// where a clip would be cut: on the grid, or on a finer one if that falls outside the clip
function cutBeat(beat, clip) {
  const inside = (b) => b > clip.start + 0.03 && b < clip.start + clip.len - 0.03;
  for (let u = SNAP_UNITS[state.snap]; u >= 1 / 32; u /= 2) { const b = Math.round(beat / u) * u; if (inside(b)) return b; }
  return inside(beat) ? beat : null;
}
const clipAt = (ti, beat) => state.tracks[ti]?.clips.findLast((c) => beat >= c.start && beat <= c.start + c.len);
function cutPlan(x, y0, y1) {
  const beat = songBeat(x), row = songRow(y0), a = Math.max(0, Math.min(row, songRow(y1))), b = Math.min(state.tracks.length - 1, Math.max(row, songRow(y1)));
  let at = null;
  for (const ti of [row, ...Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i)]) { const c = clipAt(ti, beat); if (c && at === null) at = cutBeat(beat, c); }
  return { at, a, b };
}
function showCut(x, y0, y1) {
  const { at, a, b } = cutPlan(x, y0, y1), el = $('cut-line');
  el.hidden = at === null;
  if (at === null) { $('snap-hint').style.display = 'none'; return; }
  Object.assign(el.style, { left: at * state.pxPerBeat - wrapEl.scrollLeft + 'px', top: a * ROW_H - wrapEl.scrollTop + 'px', height: (b - a + 1) * ROW_H - 6 + 'px' });
  showSnapHint(at);
}
function hideCut() { $('cut-line').hidden = true; if (!drag) $('snap-hint').style.display = 'none'; }
function cutHere(s) {
  const { at, a, b } = cutPlan(s.x, s.y0, s.y);
  if (at === null) return flashStatus('Click on a clip to cut it');
  pushUndo(s.before);
  picked.clear(); state.selectedClip = null;
  for (let ti = a; ti <= b; ti++) {
    const t = state.tracks[ti];
    for (const c of [...t.clips]) if (at > c.start + 0.03 && at < c.start + c.len - 0.03) splitClip(t, c, at);
  }
  renderTimeline(); updateStats();
  engine.refreshEvents();
}
function splitClip(track, clip, at) {
  const left = at - clip.start;
  const right = { ...clip, start: at, len: clip.len - left, fadeIn: 0 };
  if (clip.sample) right.offsetSec = (clip.offsetSec || 0) + songTempo().between(clip.start, at);
  if (clip.pad) right.phase = (clip.phase || 0) + left;
  clip.len = left;
  if (clip.fadeOut) clip.fadeOut = 0;
  track.clips.splice(track.clips.indexOf(clip) + 1, 0, right);
}

// ----- stretching: the clip, and the spot in the recording where it begins, grow together
const STRETCH_MIN = 0.25, STRETCH_MAX = 4;
function stretchClip(d, start, end) {
  const { clip } = d, was = d.stretch || 1, T = songTempo();
  const s = Math.round(Math.max(STRETCH_MIN, Math.min(STRETCH_MAX, was * T.between(start, end) / T.between(d.start, d.end))) * 10000) / 10000;
  if (s === 1) delete clip.stretch; else clip.stretch = s;
  if (d.offset !== undefined) clip.offsetSec = d.offset * s / was;
  clip.start = start; clip.len = end - start;
}
// how short and how long it can get, in seconds
const stretchLimits = (d) => { const was = d.stretch || 1, secs = songTempo().between(d.start, d.end); return [secs * STRETCH_MIN / was, secs * STRETCH_MAX / was]; };
function unstretch(clip) {
  pushUndo();
  const s = clip.stretch;
  delete clip.stretch;
  clip.len = Math.max(0.03, songTempo().long(clip.start, songTempo().between(clip.start, clip.start + clip.len) / s));
  if (clip.offsetSec) clip.offsetSec /= s;
  renderTimeline();
  engine.refreshEvents();
}

// ---------- the mixer can be made taller ----------
const MIXER_H = 156;
function setMixerHeight(h, save) {
  const most = Math.max(MIXER_H, Math.min(460, innerHeight - 330)), v = Math.round(Math.max(118, Math.min(most, h)));
  const root = document.documentElement.style;
  if (v === MIXER_H) root.removeProperty('--mixer-h'); else root.setProperty('--mixer-h', v + 'px');
  if (save) localStorage.setItem('raku.mixerH', v);
  // windows that sit on top of the mixer come along
  const bottom = innerHeight - $('mixer').getBoundingClientRect().top + 8 + 'px';
  for (const w of [chainWin?.el, eqWin?.el, padSpot ? null : padWin?.el]) if (w && !w._moved) w.style.bottom = bottom;
  invalidate();
}
function mixerGrip() {
  const el = $('mixer-grip');
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const y = e.clientY, h = $('mixer').offsetHeight;
    el.classList.add('held');
    // window-wide, so it keeps working when the mouse leaves the bar
    const move = (ev) => setMixerHeight(h + y - ev.clientY, true);
    const end = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); el.classList.remove('held'); };
    addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end);
  });
  el.addEventListener('dblclick', () => setMixerHeight(MIXER_H, true));
  addEventListener('resize', () => setMixerHeight(+localStorage.getItem('raku.mixerH') || MIXER_H));
  setMixerHeight(+localStorage.getItem('raku.mixerH') || MIXER_H);
}
