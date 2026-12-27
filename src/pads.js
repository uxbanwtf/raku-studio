// ===== Pads: the beat maker =====
// A pad is a track that repeats a pattern. track.pad = { id, bars, chans }, and
// each channel is a drum sound or an instrument plugin with its own notes:
//   { id, name, sample, vol, pan, muted, color, notes: [{ t, d, k, v }] }
//   { …, plugin: true, uid, path }
// t and d are in beats, k is the piano key, v how hard it is played.
// (Loaded before renderer.js; everything here runs only once that is up.)

const PAD_COLORS = ['#c46a5a', '#c2954f', '#b3a65a', '#7d9c5a', '#4f9a9a', '#5f8fc9', '#8a7cc0', '#a86f9e'] /* the same calm colors as the tracks */;
const PAD_STEP = 0.25;        // one pad = a sixteenth
const STEPS = 16;             // pads per bar
const MIDDLE_C = 60;
const padLen = (pad) => pad.bars * 4;
const isStep = (n, t) => Math.abs(n.t - t) < 0.01;
const PAD_ICON = '<svg class="pad-mark" width="9" height="9" viewBox="0 0 9 9" fill="currentColor" aria-hidden="true"><rect width="4" height="4" rx="1"/><rect x="5" width="4" height="4" rx="1"/><rect y="5" width="4" height="4" rx="1"/><rect x="5" y="5" width="4" height="4" rx="1"/></svg>';

function newChannel(pad, more) {
  const used = pad.chans.map((c) => c.color);
  const color = PAD_COLORS.findIndex((_, i) => !used.includes(i));
  return { id: newSlotId(), vol: 1, pan: 0, muted: false, color: color < 0 ? pad.chans.length % PAD_COLORS.length : color, notes: [], ...more };
}
function newPad() {
  return { id: newSlotId(), bars: 1, chans: [] }; // empty: you choose the sounds
}
function addPad() {
  pushUndo();
  const names = new Set(state.tracks.map((t) => t.name));
  let k = 1;
  while (names.has('Pad ' + k)) k++;
  const n = state.tracks.length, k0 = songRows().length;
  const start = Math.floor(state.playheadBeat / 4) * 4;
  state.tracks.push({
    name: 'Pad ' + k, color: k0 % TRACK_COLORS.length, volume: 0.8, pan: 0, muted: false, soloed: false, armed: false, fx: [],
    pad: newPad(), clips: [{ name: 'Pad', pad: true, start, len: 16, phase: 0, seed: 1 }],
  });
  state.selectedTrack = n; state.selectedClip = null;
  renderTrackHeaders(); renderTimeline(); renderMixer();
  document.querySelectorAll('#track-headers .track-header')[n]?.classList.add('enter');
  document.querySelectorAll('#mixer-channels .strip')[n]?.classList.add('enter');
  engine.syncAll(state);
  openPad(n);
}
// a copy with its own sounds and settings, to make a variation of a beat
async function duplicatePad(ti) {
  const from = state.tracks[ti];
  await captureFxStates(); // plugin knobs as they are right now
  if (!state.tracks.includes(from)) return;
  pushUndo();
  const t = JSON.parse(JSON.stringify(from));
  delete t.cid; // its automations stay with the first one
  const fresh = (slot) => { const old = slot.uid; slot.uid = newSlotId(); if (fxStates.has(old)) fxStates.set(slot.uid, fxStates.get(old)); };
  t.pad.id = newSlotId();
  for (const c of t.pad.chans) { c.id = newSlotId(); if (c.plugin) fresh(c); }
  for (const f of t.fx || []) fresh(f);
  t.name = from.name + ' copy'; t.armed = false;
  let at = state.tracks.indexOf(from) + 1;
  while (state.tracks[at]?.auto) at++;
  state.tracks.splice(at, 0, t);
  state.selectedTrack = at; state.selectedClip = null;
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  openPad(at);
}

// ---------- the pattern, drawn small on the timeline ----------
const padRevs = new Map(); // pad id → goes up with every change, so its clips are redrawn
const MAX_PAD_REVS = 500; // keep the revision map bounded over long sessions
function padChanged(pad) {
  padRevs.set(pad.id, (padRevs.get(pad.id) || 0) + 1);
  if (padRevs.size > MAX_PAD_REVS) {
    let minKey = null, minVal = Infinity;
    for (const [k, v] of padRevs) { if (v < minVal) { minVal = v; minKey = k; } }
    if (minKey !== null) padRevs.delete(minKey);
  }
  queueTrackParams();
  invalidate();
}
function drawPadClip(g, pad, clip, from, to, ppb, h) {
  const L = padLen(pad), top = 14, room = h - top - 3;
  const phase = (((clip.phase || 0) % L) + L) % L;
  if (L * ppb < 8) { // far away: just show that something is there
    if (pad.chans.some((c) => c.notes.length)) { g.globalAlpha = 0.5; g.fillRect(0, top + room * 0.2, to - from, room * 0.6); g.globalAlpha = 1; }
    return;
  }
  const weight = pad.chans.map((c) => (c.plugin ? 3 : 1)), all = weight.reduce((a, b) => a + b, 0) || 1;
  const end = clip.len * ppb;
  for (let k = Math.floor((from / ppb + phase) / L); ; k++) {
    const x0 = (k * L - phase) * ppb;
    if (x0 >= to) break;
    if (x0 > from && x0 > 1) { g.globalAlpha = 0.45; g.fillRect(crisp(x0 - from), 0, 1, h); g.globalAlpha = 1; }
    let y = top;
    pad.chans.forEach((c, i) => {
      const hh = room * weight[i] / all;
      const keys = c.notes.map((n) => n.k), lo = Math.min(...keys), span = Math.max(1, Math.max(...keys) - lo + 1);
      for (const n of c.notes) {
        if (n.t >= L) continue;
        const x = x0 + n.t * ppb, w = Math.max(1.5, (c.plugin ? Math.min(n.d, L - n.t) : PAD_STEP * 0.75) * ppb - 0.5);
        if (x < -0.01 || x >= end || x + w < from || x > to) continue;
        const t = c.plugin ? Math.max(1.2, hh / span) : Math.min(4, hh * 0.75);
        const ny = c.plugin ? y + (hh - t) * (span > 1 ? 1 - (n.k - lo) / (span - 1) : 0.5) : y + (hh - t) / 2;
        g.fillRect(x - from, ny, Math.min(w, end - x), t);
      }
      y += hh;
    });
  }
}

// ---------- the window ----------
let padWin = null; // { el, id, page, follow, roll, cells, at, active, last }
const PAD_SIZE = { minW: 700, minH: 260, maxW: 1240, maxH: 640 }; // how small and big it can be pulled
let padSpot = null; // where it was last dragged to
const padTrack = () => state.tracks.find((t) => t.pad?.id === padWin?.id);

function closePad() {
  if (!padWin) return;
  const { el } = padWin;
  closePadPicker();
  if (patternPlaying) stopPattern();
  liftKeys();
  if (typeof midiAllOff === 'function') midiAllOff();
  padWin = null;
  document.querySelectorAll('.track-header.pad-open').forEach((x) => x.classList.remove('pad-open'));
  fadeOut(el);
}
function openPad(ti) {
  const track = state.tracks[ti];
  if (!track?.pad) return;
  if (padWin?.id === track.pad.id) { padWin.el.style.zIndex = 880; return; }
  const was = patternPlaying;
  closePad();
  closeChain(); closePopup(); closeLibrary();
  const el = document.createElement('div');
  el.className = 'pad-win';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', track.name);
  document.body.appendChild(el);
  padWin = { el, id: track.pad.id, page: 0, follow: true, roll: null, cells: [], at: -1, active: true, last: 0.5 };
  drawPadWindow();
  // above the mixer, in the middle of the song view (or where you left it)
  const area = $('timeline-panel').getBoundingClientRect(), w = el.offsetWidth;
  const spot = padSpot || { left: area.left + (area.width - w) / 2, bottom: innerHeight - $('mixer').getBoundingClientRect().top + 8 };
  el.style.left = Math.max(12, Math.min(innerWidth - w - 12, spot.left)) + 'px';
  const maxBottom = Math.max(12, innerHeight - el.offsetHeight - 12);
  el.style.bottom = Math.max(12, Math.min(maxBottom, spot.bottom)) + 'px';
  // if a saved or computed spot lands any of it off the visible area, pull it back on screen
  const rr = el.getBoundingClientRect();
  if (rr.left < 8 || rr.top < 8 || rr.right > innerWidth - 8 || rr.bottom > innerHeight - 8) {
    const nw = centerWin(el);
    padSpot = { left: nw.left, bottom: nw.bottom };
  }
  markOpenPad();
  if (was) startPattern();
}
function markOpenPad() {
  document.querySelectorAll('#track-headers .track-header:not(.empty)').forEach((x, i) => x.classList.toggle('pad-open', !!padWin && state.tracks[i]?.pad?.id === padWin.id));
}
// after undo, renaming, opening … : show what is there now
function refreshPad() {
  if (!padWin) return;
  if (!padTrack()) return closePad();
  engine.patternResized(); // undo may have changed how long it is
  if (padWin.roll && !padTrack().pad.chans.some((c) => c.id === padWin.roll)) padWin.roll = null;
  drawPadWindow();
  markOpenPad();
}

function drawPadWindow() {
  const track = padTrack(), { pad } = track, { el } = padWin;
  padWin.page = Math.min(padWin.page, pad.bars - 1);
  const chan = pad.chans.find((c) => c.id === padWin.roll);
  const keep = el.querySelector('.pad-rows')?.scrollTop || 0;
  el.setAttribute('aria-label', track.name);
  el.innerHTML = `
    <div class="pad-head">
      <button class="pad-play" type="button" title="Play this pattern (Space)" aria-label="Play this pattern"></button>
      ${chan ? '<button class="pad-back" type="button" title="Back to the pads"><svg width="7" height="10" viewBox="0 0 7 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.500 1L1.500 5l4 4"/></svg><span></span></button>' : '<b class="pad-title"></b>'}
      <span class="pad-space"></span>
      <span class="pad-pages"></span>
      <span class="pad-label">Bars</span>
      <span class="seg pad-bars"></span>
      <button class="chain-close" type="button" title="Close (Esc)" aria-label="Close">${CLOSE_ICON}</button>
    </div>`.replace('5.500', '5.5').replace('1.500', '1.5');
  if (chan) {
    el.querySelector('.pad-back span').textContent = track.name;
    const b = document.createElement('b');
    b.className = 'pad-title'; b.textContent = chan.name;
    el.querySelector('.pad-back').after(b);
    el.querySelector('.pad-back').addEventListener('click', () => { liftKeys(); padWin.roll = null; drawPadWindow(); });
  } else el.querySelector('.pad-title').textContent = track.name;
  el.querySelector('.pad-play').addEventListener('click', togglePattern);
  el.querySelector('.chain-close').addEventListener('click', closePad);
  el.querySelector('.pad-bars').append(...[1, 2, 4, 8].map((n) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = n;
    b.classList.toggle('on', pad.bars === n);
    b.setAttribute('aria-label', n + (n === 1 ? ' bar' : ' bars'));
    b.addEventListener('click', () => setBars(n));
    return b;
  }));
  if (pad.bars > 1 && !chan) el.querySelector('.pad-pages').append(...Array.from({ length: pad.bars }, (_, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = i + 1;
    b.title = 'Bar ' + (i + 1);
    b.classList.toggle('on', i === padWin.page);
    b.addEventListener('click', () => { padWin.follow = false; showPage(i); });
    return b;
  }));
  const padResize = document.createElement('div');
  padResize.className = 'resize-handle';
  el.appendChild(padResize);
  makeDraggable(el, el.querySelector('.pad-head'), {
    onMove: (left, bottom) => { padSpot = { left, bottom }; },
  });
  makeResizable(el, padResize, { ...PAD_SIZE, onMove: (left, bottom) => { padSpot = { left: +left.replace('px', ''), bottom: +bottom.replace('px', '') }; } });
  padWin.cells = []; padWin.at = -1;
  if (chan) drawRoll(chan, pad); else drawRows(pad);
  const rows = el.querySelector('.pad-rows');
  if (rows) rows.scrollTop = keep;
  showPatternButton();
  paintRides();
}
function showPatternButton() {
  const b = padWin?.el.querySelector('.pad-play');
  if (!b) return;
  b.innerHTML = patternPlaying ? STOP_ICON : PLAY_ICON;
  b.classList.toggle('on', patternPlaying);
}
// keys like Delete mean the timeline only when you last clicked there
document.addEventListener('pointerdown', (e) => {
  if (padWin) padWin.active = padWin.el.contains(e.target);
  if (padPick && !padPick.contains(e.target) && !e.target.closest('.pad-plus, .modal-overlay, .menu-popup')) closePadPicker();
}, true);

// longer: the new bars are empty. shorter: undo brings back what was cut off
function setBars(n) {
  const { pad } = padTrack();
  if (n === pad.bars) return;
  pushUndo();
  const old = padLen(pad);
  if (n > pad.bars) for (const c of pad.chans) c.notes = c.notes.filter((x) => x.t < old);
  pad.bars = n;
  padChanged(pad);
  engine.patternResized();
  drawPadWindow();
}
function showPage(i) {
  if (i === padWin.page) return;
  padWin.page = i;
  padWin.el.querySelectorAll('.pad-pages button').forEach((b, k) => b.classList.toggle('on', k === i));
  const { pad } = padTrack();
  padWin.cells.forEach((row) => row.cells?.forEach((cell, s) => lightCell(cell, row.chan(), (i * STEPS + s) * PAD_STEP)));
  padWin.cells.forEach((row) => row.strip && drawStrip(row.strip, row.chan(), pad));
}

// ---------- rows: controls on the left, pads on the right ----------
function drawRows(pad) {
  const { el } = padWin;
  const rows = document.createElement('div');
  rows.className = 'pad-rows';
  pad.chans.forEach((c) => rows.appendChild(padRow(c)));
  if (!pad.chans.length) {
    const d = document.createElement('div');
    d.className = 'pad-empty';
    d.innerHTML = '<b>This pad is empty</b><span>Click + to pick a drum kit, a sound or an instrument</span>';
    rows.appendChild(d);
  }
  const foot = document.createElement('div');
  foot.className = 'pad-foot';
  const plus = document.createElement('button');
  plus.type = 'button'; plus.className = 'pad-plus'; plus.textContent = '+';
  plus.classList.toggle('open', !!padPick);
  plus.title = 'Add drums or an instrument'; plus.setAttribute('aria-label', plus.title);
  plus.addEventListener('click', () => (padPick ? closePadPicker() : openPadPicker(plus)));
  const hint = document.createElement('span');
  hint.className = 'pad-hint';
  hint.textContent = pad.chans.length ? 'Click or drag across the pads. Right-click takes one away.' : 'You can also drop sound files here.';
  foot.append(plus, hint);
  el.append(rows, foot);
}
function padRow(c0) {
  const id = c0.id;
  const chan = () => (padWin && padTrack())?.pad.chans.find((c) => c.id === id) || c0; // undo swaps the objects
  const row = document.createElement('div');
  row.className = 'pad-row' + (c0.muted ? ' off' : '');
  row.dataset.chan = id;
  row.style.setProperty('--c', PAD_COLORS[c0.color % PAD_COLORS.length]);

  const led = document.createElement('button');
  led.type = 'button'; led.className = 'pad-led';
  led.title = 'On / off'; led.setAttribute('aria-label', c0.name + ' on / off');
  led.addEventListener('click', () => { pushUndo(); const c = chan(); c.muted = !c.muted; row.classList.toggle('off', c.muted); padChanged(padTrack().pad); });

  const name = document.createElement('button');
  name.type = 'button'; name.className = 'pad-name';
  name.textContent = c0.name;
  name.title = c0.plugin ? 'Open ' + c0.name : 'Listen to ' + c0.name;
  name.addEventListener('click', () => (chan().plugin ? openFxUi(chan()) : engine.hit(padWin.id, id, MIDDLE_C, 1, true)));

  // volume and pan dials
  const vol = document.createElement('button');
  vol.type = 'button'; vol.className = 'knob pad-knob';
  const showVol = () => vol.style.setProperty('--at', volToPos(chan().vol));
  vol.title = 'Volume' + DRAG_HINT; vol.setAttribute('aria-label', c0.name + ' volume');
  showVol();
  attachDrag(vol, { axis: 'y', travel: () => 90, auto: { k: 'cvol', of: chan, place: (v) => vol.style.setProperty('--at', v), show: showVol }, ...volumeControl(() => ({ get volume() { return chan().vol; }, set volume(v) { chan().vol = v; } }), showVol, 1) });
  const pan = document.createElement('button');
  pan.type = 'button'; pan.className = 'knob pad-knob pan';
  const placePan = (p) => { pan.style.setProperty('--at', p); pan.style.setProperty('--lo', Math.min(0.5, p)); pan.style.setProperty('--hi', Math.max(0.5, p)); };
  const showPan = () => placePan((chan().pan + 50) / 100);
  const setPan = (v) => { chan().pan = Math.max(-50, Math.min(50, v)); showPan(); queueTrackParams(); };
  pan.title = 'Pan' + DRAG_HINT; pan.setAttribute('aria-label', c0.name + ' pan');
  showPan();
  attachDrag(pan, {
    axis: 'y', travel: () => 90, reset: 0.5, text: () => panText(chan().pan),
    auto: { k: 'cpan', of: chan, place: placePan, show: showPan },
    get: () => (chan().pan + 50) / 100, set: (p) => { const v = Math.round(p * 200 - 100) / 2; setPan(Math.abs(v) < 2.5 ? 0 : v); },
    type: { hint: 'Example: 30 L, 30 R or C', value: () => panText(chan().pan), apply: (s) => { const v = readPan(s); if (v === null) return false; setPan(v); } },
  });

  // pitch: only for sounds, an instrument has its own keys
  let pitch = null;
  if (!c0.plugin) {
    pitch = document.createElement('button');
    pitch.type = 'button'; pitch.className = 'knob pad-knob pan pitch';
    const placePitch = (p) => { pitch.style.setProperty('--at', p); pitch.style.setProperty('--lo', Math.min(0.5, p)); pitch.style.setProperty('--hi', Math.max(0.5, p)); };
    const showPitch = () => placePitch(((chan().pitch || 0) / PITCH_MOST + 1) / 2);
    let soon = 0;
    const setPitch = (n) => {
      const c = chan();
      if (n === (c.pitch || 0)) return;
      c.pitch = n;
      showPitch(); queueTrackParams();
      // hear it, once the hand rests for a moment
      clearTimeout(soon);
      soon = setTimeout(() => { if (padWin && !patternPlaying && !state.playing) engine.hit(padWin.id, id, MIDDLE_C, 1, true); }, 110);
    };
    pitch.title = 'Pitch' + DRAG_HINT; pitch.setAttribute('aria-label', c0.name + ' pitch');
    showPitch();
    attachDrag(pitch, {
      axis: 'y', travel: () => 150, reset: 0.5, text: () => pitchText(chan().pitch || 0),
      auto: { k: 'cpitch', of: chan, place: placePitch, show: showPitch },
      get: () => ((chan().pitch || 0) / PITCH_MOST + 1) / 2, set: (p) => setPitch(Math.round((p * 2 - 1) * PITCH_MOST)),
      type: { hint: AUTO_UNITS.pitch.hint(), value: () => String(chan().pitch || 0), apply: (s) => { const n = readPitch(s); if (n === null) return false; setPitch(n); } },
    });
  }

  const del = document.createElement('button');
  del.type = 'button'; del.className = 'pad-del';
  del.title = 'Remove'; del.setAttribute('aria-label', 'Remove ' + c0.name);
  del.innerHTML = CLOSE_ICON;
  del.addEventListener('click', () => removeChannel(id));

  const side = document.createElement('div');
  side.className = 'pad-side';
  side.append(led, name, ...(pitch ? [pitch] : []), vol, pan, del);
  side.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    popup(e.clientX, e.clientY, [
      { label: 'Rename', fn: () => typeValue(name, { hint: 'Name', value: () => chan().name, apply: (s) => { if (!s.trim()) return false; chan().name = s.trim().slice(0, 40); setTimeout(refreshPad); } }) },
      ...(c0.plugin ? [{ label: 'Open ' + c0.name, fn: () => openFxUi(chan()) }] : []),
      { label: c0.plugin ? 'Clear Notes' : 'Clear Pads', fn: () => { pushUndo(); chan().notes = []; padChanged(padTrack().pad); drawPadWindow(); } },
      null,
      { label: 'Delete', fn: () => removeChannel(id) },
    ]);
  });
  row.appendChild(side);

  const deck = document.createElement('div');
  deck.className = 'pad-deck';
  if (c0.plugin) {
    const strip = document.createElement('button');
    strip.type = 'button'; strip.className = 'pad-strip';
    strip.title = 'Write a melody'; strip.setAttribute('aria-label', 'Write a melody for ' + c0.name);
    strip.appendChild(document.createElement('canvas'));
    strip.addEventListener('click', () => { closePadPicker(); padWin.roll = id; drawPadWindow(); });
    deck.appendChild(strip);
    padWin.cells.push({ chan, strip });
    requestAnimationFrame(() => padWin && strip.isConnected && drawStrip(strip, chan(), padTrack().pad));
  } else {
    const cells = Array.from({ length: STEPS }, (_, s) => {
      const b = document.createElement('div');
      b.className = 'pad' + (Math.floor(s / 4) % 2 ? ' alt' : '');
      b.dataset.step = s;
      lightCell(b, c0, (padWin.page * STEPS + s) * PAD_STEP);
      return b;
    });
    deck.append(...cells);
    deck.addEventListener('pointerdown', paintPads);
    deck.addEventListener('contextmenu', (e) => e.preventDefault());
    padWin.cells.push({ chan, cells });
  }
  row.appendChild(deck);
  return row;
}
const lightCell = (cell, chan, t) => cell.classList.toggle('lit', chan.notes.some((n) => isStep(n, t)));
// "30 L", "R 30", "-30", "C" → -50 … 50
function readPan(s) {
  const n = parseFloat((s.match(/-?\d+([.,]\d+)?/) || [])[0]?.replace(',', '.'));
  const v = /^\s*(c|0*$)/i.test(s) ? 0 : (/l/i.test(s) ? -Math.abs(n) : /r/i.test(s) ? Math.abs(n) : n);
  return isFinite(v) ? Math.max(-100, Math.min(100, v)) / 2 : null;
}

// left button lights pads (or puts them out, if you started on a lit one),
// right button always puts them out; hold and drag to do many
function paintPads(e) {
  const first = e.target.closest('.pad');
  if (!first || (e.button !== 0 && e.button !== 2)) return;
  e.preventDefault();
  const undo = takeSnapshot();
  const on = e.button === 0 && !first.classList.contains('lit');
  let changed = false;
  const paint = (cell) => {
    if (!cell || !padWin?.el.contains(cell) || cell.classList.contains('lit') === on) return;
    const { pad } = padTrack(), chan = pad.chans.find((c) => c.id === cell.closest('.pad-row').dataset.chan);
    const t = (padWin.page * STEPS + +cell.dataset.step) * PAD_STEP;
    chan.notes = chan.notes.filter((n) => !isStep(n, t));
    if (on) chan.notes.push({ t, d: PAD_STEP, k: MIDDLE_C, v: 1 });
    cell.classList.toggle('lit', on);
    changed = true;
    padChanged(pad);
    if (on && !patternPlaying && !state.playing) engine.hit(pad.id, chan.id, MIDDLE_C, 1, true);
  };
  paint(first);
  const move = alongTheWay(e, (x, y) => paint(document.elementFromPoint(x, y)?.closest?.('.pad')));
  const end = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end);
    if (changed) pushUndo(undo);
  };
  addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end);
}
// the melody of an instrument, small
function drawStrip(strip, chan, pad) {
  const canvas = strip.firstChild, w = strip.clientWidth, h = strip.clientHeight;
  if (!w) return;
  const g = fitCanvas(canvas, w, h), L = padLen(pad), notes = chan.notes.filter((n) => n.t < L);
  g.fillStyle = `rgba(${cssVar('--wash')}, 0.08)`;
  for (let b = 1; b < pad.bars * 4; b++) g.fillRect(crisp(b / L * w), 0, 1, h);
  if (!notes.length) {
    g.fillStyle = cssVar('--text-dim'); g.font = '11px Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('Click to write a melody', w / 2, h / 2);
    return;
  }
  const lo = Math.min(...notes.map((n) => n.k)) - 2, hi = Math.max(...notes.map((n) => n.k)) + 2, step = (h - 6) / (hi - lo + 1);
  g.fillStyle = PAD_COLORS[chan.color % PAD_COLORS.length];
  for (const n of notes) g.fillRect(n.t / L * w + 1, 3 + (hi - n.k) * step, Math.max(2, Math.min(n.d, L - n.t) / L * w - 2), Math.max(2, Math.min(5, step - 1)));
}

async function removeChannel(id) {
  const { pad } = padTrack();
  const i = pad.chans.findIndex((c) => c.id === id);
  if (i < 0) return;
  pushUndo();
  const [c] = pad.chans.splice(i, 1);
  if (c.plugin) { await unloadFx(c.uid); window.localdaw.rtFxEditorClose(c.uid); } // free the instrument's native RAM
  if (padWin.roll === id) padWin.roll = null;
  if (dropOrphans()) { renderTrackHeaders(); renderTimeline(); renderMixer(); engine.syncAll(state); }
  padChanged(pad);
  drawPadWindow();
}
function addDrum(sample, name) { addDrums([{ id: sample, name }]); }
// one sound, or a whole kit in one go (and one undo)
function addDrums(sounds) {
  const { pad } = padTrack();
  pushUndo();
  const added = sounds.map((s) => { const c = newChannel(pad, { name: s.name, sample: s.id }); pad.chans.push(c); return c; });
  padChanged(pad);
  engine.refreshEvents(); // hands the sounds over
  drawPadWindow();
  showLastRow();
  if (added.length === 1) engine.hit(pad.id, added[0].id, MIDDLE_C, 1, true);
}
const freshInstruments = new Set(); // just added: open their window once they are up
function addInstrument(p) {
  const { pad } = padTrack();
  pushUndo();
  const c = newChannel(pad, { name: p.name, plugin: true, uid: newSlotId(), path: p.path });
  pad.chans.push(c);
  freshInstruments.add(c.uid);
  padChanged(pad);
  flashStatus('Loading ' + p.name + '…');
  engine.refreshEvents();
  drawPadWindow();
  showLastRow();
}
// the engine tells how loading an instrument went
function instrumentLoaded(uid, r) {
  const isNew = freshInstruments.delete(uid);
  const track = state.tracks.find((t) => t.pad?.chans.some((c) => c.uid === uid)), chan = track?.pad.chans.find((c) => c.uid === uid);
  if (!chan) return;
  const problem = !r.ok ? r.error : r.isEffect ? 'this one is an effect, not an instrument. Add it with the + in the mixer' : '';
  if (!problem) { if (isNew) { flashStatus(chan.name + ' is ready'); if (r.hasEditor) openFxUi(chan); } return; }
  flashStatus(chan.name + ': ' + problem);
  if (!isNew) return;
  track.pad.chans.splice(track.pad.chans.indexOf(chan), 1); // it can't play, so it doesn't stay
  if (padWin?.roll === chan.id) padWin.roll = null;
  padChanged(track.pad);
  refreshPad();
}
function showLastRow() {
  const rows = padWin.el.querySelector('.pad-rows');
  if (!rows) return;
  rows.scrollTop = rows.scrollHeight;
  if (rows.lastElementChild) animate(rows.lastElementChild, [{ opacity: 0, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'none' }], 200);
}
// sound files dropped on the window, or picked with "Add a File"
async function addFilesToPad(files) {
  const id = padWin?.id;
  for (const f of files) {
    flashStatus('Loading ' + f.name + '…');
    const sound = await storeSound(f.data, f.name, f.ext);
    if (!sound) continue;
    if (padWin?.id !== id) return;
    state.library.push(sound);
    addDrum(sound, f.name);
    flashStatus('Added ' + f.name);
  }
}

// ---------- your own drum kits: folders on this computer ----------
// Raku only remembers where they are. A sound is read when you listen to it or
// add it, and what you add is saved inside the project.
const kits = {
  paths() { try { return JSON.parse(localStorage.getItem('raku.kits') || '[]'); } catch (e) { return []; } },
  remember(list) { localStorage.setItem('raku.kits', JSON.stringify(list)); },
  found: new Map(),  // folder → { name, total, groups } or { name, error }
  loaded: new Map(), // file → the sound's id
};
const folderName = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
// look into the folders that were not looked into yet
async function readKits(done) {
  await Promise.all(kits.paths().filter((p) => !kits.found.has(p)).map(async (p) => {
    const r = await window.localdaw.kitScan(p).catch((e) => ({ ok: false, error: e.message }));
    kits.found.set(p, r.ok ? r.kit : { name: folderName(p), error: true, total: 0, groups: [] });
    done();
  }));
}
async function pickKit() {
  const r = await window.localdaw.kitPick().catch(() => ({ ok: false, error: 'close Raku and start it again first' }));
  if (!r.ok) { flashStatus('Could not open that folder: ' + r.error); return null; }
  let last = null;
  for (const k of r.kits) {
    if (!k.total) { flashStatus(`No sounds in ${k.name}. If it is a zip file, unzip it first`); continue; }
    kits.found.set(k.path, k);
    if (!kits.paths().includes(k.path)) kits.remember([...kits.paths(), k.path]);
    last = k;
  }
  if (last) flashStatus(`Added ${last.name} (${last.total} sound${last.total === 1 ? '' : 's'})`);
  return last;
}
// a file from a kit → the id of its sound (read once, then kept)
async function kitSound(file) {
  const known = kits.loaded.get(file.path);
  if (known && sampleStore.has(known) && engine.hasSample(known)) return known;
  const r = await window.localdaw.kitRead(file.path).catch((e) => ({ ok: false, error: e.message }));
  if (!r.ok) { flashStatus('Could not read ' + file.name + '. Was it moved?'); return null; }
  const id = await storeSound(new Uint8Array(r.data).buffer, file.name, file.path.match(/\.([a-z0-9]+)$/i)[1].toLowerCase());
  if (id) kits.loaded.set(file.path, id);
  return id;
}

// ---------- + : what can be added ----------
let padPick = null;
const padPickOpen = new Set(['inst']); // the drop-downs that are open
const MANY = 200;                      // rows shown at once in a search
function closePadPicker() {
  if (!padPick) return;
  const el = padPick;
  padPick = null;
  engine.preview(null);
  document.querySelector('.pad-plus')?.classList.remove('open');
  fadeOut(el);
}
function openPadPicker(anchor) {
  const el = document.createElement('div');
  el.className = 'pad-pick';
  el.innerHTML = `<div class="chain-head"><input class="chain-search" type="text" placeholder="Search all sounds" spellcheck="false" aria-label="Search all sounds" /></div>
    <div class="chain-plugins"></div>
    <div class="pad-pick-foot"><button class="btn" type="button" title="Choose a folder with drum sounds on this computer">Add a Drum Kit</button><button class="btn" type="button" title="Add sound files to this pad">Add a File</button></div>`;
  document.body.appendChild(el);
  padPick = el;
  anchor.classList.add('open');
  // next to the +, so the sounds you add stay in sight
  const a = anchor.getBoundingClientRect(), w = el.offsetWidth;
  el.style.left = Math.max(12, Math.min(innerWidth - w - 12, a.right + 10)) + 'px';
  el.style.bottom = Math.max(12, innerHeight - a.bottom) + 'px';
  el.style.maxHeight = Math.max(260, Math.min(a.bottom, innerHeight - 12) - 12) + 'px';
  el.style.transformOrigin = '0 100%';
  const search = el.querySelector('input'), list = el.querySelector('.chain-plugins');
  let more = false;

  const make = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (tag === 'button') x.type = 'button'; if (text !== undefined) x.textContent = text; return x; };
  const title = (text) => make('div', 'pad-pick-title', text);
  const note = (text) => make('div', 'chain-empty', text);
  // a line you click to add something
  const item = (name, small, fn) => {
    const b = make('button', 'chain-plugin');
    b.append(make('span', '', name), make('small', '', small));
    b.addEventListener('click', fn);
    return b;
  };
  // a drum sound: { name, info, get } where get() gives the id of the sound
  let turn = 0;
  const sound = (s) => {
    const row = make('div', 'pad-sound'), hear = make('button', 'pad-hear');
    hear.innerHTML = PLAY_ICON; hear.title = 'Listen'; hear.setAttribute('aria-label', 'Listen to ' + s.name);
    hear.addEventListener('click', async () => {
      const mine = ++turn, id = await s.get();
      if (id && mine === turn && padPick === el) engine.preview(id); // the last one clicked wins
    });
    const add = item(s.name, s.info || '', async () => {
      if (add.busy) return;
      add.busy = true;
      const pad = padWin?.id, id = await s.get();
      add.busy = false;
      if (!id || padWin?.id !== pad) return;
      engine.preview(null);
      if (!RakuStock.has(id) && !state.library.includes(id)) state.library.push(id);
      addDrum(id, s.name);
      flashStatus('Added ' + s.name);
    });
    add.title = 'Add ' + s.name;
    row.append(hear, add);
    return row;
  };
  // a drop-down; what is inside is only built when it is open
  const drop = (key, name, count, fill, menu) => {
    const box = make('div', 'pick-section'), head = make('button', 'pick-head'), body = make('div', 'pick-body'), inner = make('div');
    head.innerHTML = '<svg width="8" height="8" viewBox="0 0 8 8"><path d="M2 1l3.5 3L2 7" fill="none" stroke="currentColor" stroke-width="1.4"/></svg><span></span><small></small>';
    head.querySelector('span').textContent = name; head.querySelector('small').textContent = count;
    head.title = name;
    body.appendChild(inner);
    const show = () => {
      const on = padPickOpen.has(key);
      box.classList.toggle('open', on);
      head.setAttribute('aria-expanded', String(on));
      inner.replaceChildren(...(on ? fill() : []));
    };
    head.addEventListener('click', () => { if (!padPickOpen.delete(key)) padPickOpen.add(key); show(); });
    if (menu) head.addEventListener('contextmenu', (e) => { e.preventDefault(); popup(e.clientX, e.clientY, menu); });
    show();
    box.append(head, body);
    return box;
  };
  const stockSound = (s) => ({ name: s.name, get: async () => s.id });
  const fileSound = (f) => ({ name: f.name, get: () => kitSound(f) });
  const ownSound = (id) => ({ name: sampleStore.get(id).name, info: lengthText(sampleStore.get(id).duration), get: async () => id });
  const instrument = (p) => item(p.name, p.type, () => { closePadPicker(); addInstrument(p); });
  const browse = () => { const b = make('button', 'btn pick-scan', 'Browse Plugins'); b.addEventListener('click', () => { closePadPicker(); showVstBrowser(); }); return b; };

  const draw = () => {
    if (padPick !== el) return;
    const q = search.value.trim().toLowerCase();
    const mine = kits.paths().map((p) => ({ path: p, ...(kits.found.get(p) || { name: folderName(p), wait: true, total: 0, groups: [] }) }));
    const plugins = savedPlugins().filter((p) => p.arch === 'x64');
    const isInst = (p) => kindsOf(p).includes('Instruments');
    const parts = [];
    if (q) {
      // every word has to be somewhere in the sound's name, its folder or its kit
      const words = q.split(/\s+/), hit = (...where) => { const all = where.join(' ').toLowerCase(); return words.every((x) => all.includes(x)); };
      let left = MANY, cut = false;
      const group = (name, items, build) => {
        if (!items.length) return;
        if (items.length > left) cut = true;
        const some = items.slice(0, left);
        left -= some.length;
        if (some.length) parts.push(title(name), ...some.map(build));
      };
      for (const k of mine) group(k.name, k.groups.flatMap((g) => g.files.filter((f) => hit(f.name, g.name, k.name))), (f) => sound(fileSound(f)));
      for (const k of RakuStock.kits) group(k.name, k.sounds.filter((s) => hit(s.name, k.name)), (s) => sound(stockSound(s)));
      group('Your Sounds', projectSounds().filter((id) => hit(sampleStore.get(id).name)), (id) => sound(ownSound(id)));
      group('Instruments', plugins.filter((p) => isInst(p) && hit(p.name)), instrument);
      group('Other Plugins', plugins.filter((p) => !isInst(p) && hit(p.name)), instrument);
      if (cut) parts.push(note('There are more. Keep typing to narrow it down.'));
      if (!parts.length) parts.push(note('Nothing matches that search.'));
      list.replaceChildren(...parts);
      return;
    }
    parts.push(title('Drum Kits'));
    for (const k of mine) {
      parts.push(drop(k.path, k.name, k.wait ? '…' : k.error ? 'not found' : k.total, () => {
        if (k.wait) return [note('Looking for sounds…')];
        if (k.error) return [note('This folder was moved or deleted. Right-click it to take it off the list.')];
        if (k.groups.length === 1) return k.groups[0].files.map((f) => sound(fileSound(f)));
        return k.groups.flatMap((g) => (g.name ? [drop(k.path + '\n' + g.name, g.name, g.files.length, () => g.files.map((f) => sound(fileSound(f))))] : g.files.map((f) => sound(fileSound(f)))));
      }, [
        { label: 'Refresh', fn: () => { kits.found.delete(k.path); draw(); readKits(draw); } },
        { label: 'Remove from List', fn: () => { kits.remember(kits.paths().filter((p) => p !== k.path)); kits.found.delete(k.path); draw(); } },
      ]));
    }
    for (const k of RakuStock.kits) {
      parts.push(drop(k.id, k.name, k.sounds.length, () => [
        item('+ Add the whole kit', '', () => { addDrums(k.sounds); flashStatus('Added ' + k.name); }),
        ...k.sounds.map((s) => sound(stockSound(s))),
      ]));
    }
    const own = projectSounds();
    if (own.length) parts.push(title('In This Project'), drop('own', 'Your Sounds', own.length, () => own.map((id) => sound(ownSound(id)))));
    const inst = plugins.filter(isInst), rest = plugins.filter((p) => !isInst(p));
    parts.push(title('Plugins'), drop('inst', 'Instruments', inst.length, () => (inst.length ? inst.map(instrument)
      : plugins.length ? [note('None found. Right-click a plugin in the mixer’s list to mark it as an instrument.')]
        : [note('Scan for your plugins once and your instruments show up here.'), browse()])));
    if (rest.length) {
      if (more) parts.push(title('Other Plugins'), ...rest.map(instrument));
      else {
        const b = make('button', 'chain-plugin more', `Show ${rest.length} other plugin${rest.length === 1 ? '' : 's'}`);
        b.addEventListener('click', () => { more = true; draw(); });
        parts.push(b);
      }
    }
    const at = list.scrollTop;
    list.replaceChildren(...parts);
    list.scrollTop = at;
  };
  draw();
  readKits(draw);
  search.addEventListener('input', () => { list.scrollTop = 0; draw(); });
  search.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') closePadPicker();
    if (e.key === 'Enter' && search.value.trim()) list.querySelector('.chain-plugin')?.click();
  });
  const [kitBtn, fileBtn] = el.querySelectorAll('.pad-pick-foot .btn');
  kitBtn.addEventListener('click', async () => {
    const k = await pickKit();
    if (!k || padPick !== el) return;
    padPickOpen.add(k.path);
    search.value = '';
    draw();
    [...list.querySelectorAll('.pick-head')].find((h) => h.title === k.name)?.scrollIntoView({ block: 'start' });
  });
  fileBtn.addEventListener('click', async () => {
    closePadPicker();
    const res = await window.localdaw.importAudio(true);
    if (res.ok) addFilesToPad(res.files.map((f) => ({ ...f, data: new Uint8Array(f.data).buffer })));
    else if (res.error) flashStatus('Could not open that file: ' + res.error);
  });
  search.focus({ preventScroll: true });
}

// ---------- playing just the pattern ----------
let patternPlaying = false;
function startPattern() {
  if (!padWin) return;
  if (!engine.ready()) return flashStatus('No sound device is running. Check Settings > Audio Control');
  if (state.playing) stop(true);
  padWin.follow = true;
  patternPlaying = true;
  engine.playPattern(padWin.id);
  showPatternButton();
  invalidate();
}
function stopPattern() {
  patternPlaying = false;
  engine.stopPattern();
  showPatternButton();
  invalidate();
}
const togglePattern = () => (patternPlaying ? stopPattern() : startPattern());

// every frame: light up the column that is playing
function stepPads() {
  if (!padWin) return false;
  const track = padTrack();
  if (!track) return false;
  const L = padLen(track.pad);
  let beat = null;
  if (patternPlaying) beat = engine.currentBeat() % L;
  else if (state.playing) {
    const p = state.playheadBeat, c = track.clips.find((x) => x.pad && p >= x.start && p < x.start + x.len);
    if (c) beat = (((p - c.start + (c.phase || 0)) % L) + L) % L;
  }
  const line = padWin.el.querySelector('.roll-line');
  if (line) {
    line.style.visibility = beat === null ? 'hidden' : 'visible';
    if (beat !== null) line.style.transform = `translateX(${beat * padWin.beatPx}px)`;
  }
  const step = beat === null ? -1 : Math.floor(beat / PAD_STEP + 0.02);
  if (step !== padWin.at) {
    padWin.at = step;
    const page = Math.floor(step / STEPS);
    if (step >= 0 && padWin.follow && !padWin.roll && page < track.pad.bars) showPage(page);
    const col = step >= 0 && page === padWin.page ? step % STEPS : -1;
    for (const row of padWin.cells) row.cells?.forEach((cell, s) => cell.classList.toggle('now', s === col));
  }
  return patternPlaying;
}

// ---------- piano roll ----------
const KEY_H = 15, KEY_LO = 24, KEY_HI = 107, KEYS_W = 56; // C1 … B7
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const isBlack = (k) => [1, 3, 6, 8, 10].includes(k % 12);
const noteName = (k) => NOTE_NAMES[k % 12] + (Math.floor(k / 12) - 1);

// keys that are down because of the mouse: always let go again
let downKey = null; // { chan, key }
function pressKey(chan, key) {
  if (downKey?.chan === chan && downKey.key === key) return;
  liftKeys();
  downKey = { pad: padWin.id, chan, key };
  engine.hit(padWin.id, chan, key, 0.8, true);
  padWin.el.querySelector(`.roll-key[data-key="${key}"]`)?.classList.add('down');
}
function liftKeys() {
  if (!downKey) return;
  engine.hit(downKey.pad, downKey.chan, downKey.key, 0, false);
  padWin?.el.querySelector('.roll-key.down')?.classList.remove('down');
  downKey = null;
}
addEventListener('blur', () => { liftKeys(); if (typeof midiAllOff === 'function') midiAllOff(); });

function drawRoll(chan0, pad) {
  const id = chan0.id, chan = () => padTrack()?.pad.chans.find((c) => c.id === id) || chan0;
  const { el } = padWin, L = padLen(pad), rows = KEY_HI - KEY_LO + 1;
  const wrap = document.createElement('div');
  wrap.className = 'roll';
  wrap.style.setProperty('--c', PAD_COLORS[chan0.color % PAD_COLORS.length]);
  const keys = document.createElement('div');
  keys.className = 'roll-keys';
  const showLabels = typeof pianoKeyLabelsOn === 'undefined' ? true : pianoKeyLabelsOn;
  for (let k = KEY_HI; k >= KEY_LO; k--) {
    const d = document.createElement('div');
    d.className = 'roll-key' + (isBlack(k) ? ' black' : '');
    d.dataset.key = k;
    const isC = k % 12 === 0;
    let html = '';
    if (showLabels) {
      const ck = typeof computerKeyForNote === 'function' ? computerKeyForNote(k) : null;
      if (ck) html = `<span class="rk-key">${ck.toUpperCase()}</span>${isC ? ' <span class="rk-note">' + noteName(k) + '</span>' : ''}`;
      else if (isC) html = `<span class="rk-note">${noteName(k)}</span>`;
    } else if (isC) {
      html = `<span class="rk-note">${noteName(k)}</span>`;
    }
    d.innerHTML = html;
    keys.appendChild(d);
  }
  const grid = document.createElement('div');
  grid.className = 'roll-grid';
  const line = document.createElement('div');
  line.className = 'roll-line';
  wrap.append(keys, grid);
  const foot = document.createElement('div');
  foot.className = 'pad-foot';
  const openBtn = document.createElement('button');
  openBtn.type = 'button'; openBtn.className = 'btn'; openBtn.textContent = 'Open ' + chan0.name;
  openBtn.addEventListener('click', () => openFxUi(chan()));
  const hint = document.createElement('span');
  hint.className = 'pad-hint';
  hint.textContent = 'Click to add a note, drag to move it, pull its end to make it longer. Right-click deletes.';
  foot.append(openBtn, hint);
  el.append(wrap, foot);

  const bw = padWin.beatPx = Math.max(52, (wrap.clientWidth - KEYS_W - 12) / L);
  grid.style.width = L * bw + 'px'; grid.style.height = rows * KEY_H + 'px';
  // rows darker behind the black keys; lines for sixteenths, beats and bars
  const octave = Array.from({ length: 12 }, (_, i) => { const c = isBlack(KEY_HI - i) ? 'var(--grid-bg)' : 'var(--field)'; return `${c} ${i * KEY_H}px ${(i + 1) * KEY_H - 1}px, var(--grid-beat) ${(i + 1) * KEY_H - 1}px ${(i + 1) * KEY_H}px`; }).join(', ');
  const cols = (px, color) => `repeating-linear-gradient(to right, ${color} 0 1px, transparent 1px ${px}px)`;
  grid.style.backgroundImage = [cols(bw * 4, 'rgba(var(--wash), 0.24)'), cols(bw, 'rgba(var(--wash), 0.11)'), cols(bw / 4, 'rgba(var(--wash), 0.04)'), `repeating-linear-gradient(to bottom, ${octave})`].join(', ');

  const place = (d, n) => {
    d.style.left = n.t * bw + 'px'; d.style.top = (KEY_HI - n.k) * KEY_H + 'px';
    d.style.width = Math.max(4, Math.min(n.d, L - n.t) * bw - 1) + 'px';
    d.textContent = n.d * bw > 26 ? noteName(n.k) : '';
  };
  const drawNotes = () => {
    grid.replaceChildren(...chan().notes.filter((n) => n.t < L && n.k >= KEY_LO && n.k <= KEY_HI).map((n) => {
      const d = document.createElement('div');
      d.className = 'roll-note'; d._note = n;
      place(d, n);
      return d;
    }), line);
  };
  drawNotes();
  // start where the music is
  const notes = chan0.notes.filter((n) => n.t < L), mid = notes.length ? notes.reduce((a, n) => a + n.k, 0) / notes.length : 65;
  wrap.scrollTop = padWin.rollTop?.id === id ? padWin.rollTop.y : (KEY_HI - mid) * KEY_H - wrap.clientHeight / 2;
  wrap.addEventListener('scroll', () => { if (padWin) padWin.rollTop = { id, y: wrap.scrollTop }; }, { passive: true });

  // the piano: hold and slide
  keys.addEventListener('pointerdown', (e) => {
    const k = e.target.closest('.roll-key');
    if (!k || e.button !== 0) return;
    e.preventDefault();
    pressKey(id, +k.dataset.key);
    watchPointer((ev) => { const q = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('.roll-key'); if (q) pressKey(id, +q.dataset.key); }, liftKeys);
  });

  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 2) return;
    e.preventDefault();
    const undo = takeSnapshot();
    const spot = (ev) => { const r = grid.getBoundingClientRect(); return { beat: (ev.clientX - r.left) / bw, key: Math.max(KEY_LO, Math.min(KEY_HI, KEY_HI - Math.floor((ev.clientY - r.top) / KEY_H))) }; };
    if (e.button === 2) { // erase, also by dragging
      let changed = false;
      const wipe = (x, y) => {
        const d = document.elementFromPoint(x, y)?.closest?.('.roll-note');
        if (!d || !grid.contains(d)) return;
        const c = chan();
        c.notes = c.notes.filter((n) => n !== d._note);
        d.remove(); changed = true;
        padChanged(padTrack().pad);
      };
      wipe(e.clientX, e.clientY);
      return watchPointer(alongTheWay(e, wipe), () => { if (changed) pushUndo(undo); });
    }
    const snap = (b) => Math.floor(b / PAD_STEP + 1e-6) * PAD_STEP;
    let d = e.target.closest('.roll-note'), changed = false;
    const at = spot(e);
    if (!d) {
      const t = Math.max(0, Math.min(L - PAD_STEP, snap(at.beat)));
      const n = { t, d: Math.min(padWin.last, L - t), k: at.key, v: 0.8 };
      chan().notes.push(n);
      d = document.createElement('div');
      d.className = 'roll-note enter'; d._note = n;
      place(d, n); grid.appendChild(d);
      changed = true;
      padChanged(padTrack().pad);
    }
    const n = d._note, from = { t: n.t, d: n.d, k: n.k };
    const resize = !d.classList.contains('enter') && e.clientX > d.getBoundingClientRect().right - 8;
    d.classList.remove('enter');
    d.classList.add('held');
    grid.style.cursor = resize ? 'ew-resize' : 'grabbing';
    const quiet = () => patternPlaying || state.playing; // while it plays you hear the note anyway
    if (!resize && !quiet()) pressKey(id, n.k);
    watchPointer((ev) => {
      const p = spot(ev), move = Math.round((p.beat - at.beat) / PAD_STEP) * PAD_STEP;
      const old = [n.t, n.d, n.k].join();
      if (resize) n.d = Math.max(PAD_STEP, Math.min(L - n.t, from.d + move));
      else {
        n.t = Math.max(0, Math.min(L - Math.min(n.d, L), from.t + move));
        n.k = Math.max(KEY_LO, Math.min(KEY_HI, from.k + p.key - at.key));
        if (n.k !== downKey?.key && !quiet()) pressKey(id, n.k);
      }
      if ([n.t, n.d, n.k].join() === old) return;
      changed = true;
      place(d, n);
      padChanged(padTrack().pad);
    }, () => {
      liftKeys();
      d.classList.remove('held'); grid.style.cursor = '';
      padWin && (padWin.last = n.d);
      // two notes on the same key at the same moment would be one too many
      const c = chan(), twin = c.notes.filter((q) => q !== n && q.k === n.k && isStep(q, n.t));
      if (twin.length) { c.notes = c.notes.filter((q) => !twin.includes(q)); padChanged(padTrack().pad); drawNotes(); }
      if (changed) pushUndo(undo);
    });
  });
}
// a fast mouse jumps: visit every spot between where it was and where it is
function alongTheWay(start, visit) {
  let x = start.clientX, y = start.clientY;
  return (ev) => {
    const n = Math.max(1, Math.ceil(Math.hypot(ev.clientX - x, ev.clientY - y) / 7));
    for (let i = 1; i <= n; i++) visit(x + (ev.clientX - x) * i / n, y + (ev.clientY - y) * i / n);
    x = ev.clientX; y = ev.clientY;
  };
}
// follow the mouse until the button is let go, wherever it is
function watchPointer(move, done) {
  const end = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); done(); };
  addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end);
}
