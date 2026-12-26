// ===== Automation: sliders and dials that move by themselves =====
// Right-click a slider or dial > Automate. It gets its own row under its track:
//   { auto: { k, id }, points: [{ t, v }], … }
// k says what moves, id whose it is (a track, a plugin slot or a pad sound).
// t is in beats, v is the place on the slider (0 to 1), with straight lines in
// between. Such a row sits in state.tracks like any other, but has no sound.
// (Loaded before renderer.js; everything here runs only once that is up.)

const AUTO_KINDS = {
  level: { name: 'Track volume', of: 'cid', unit: 'db' },   // the slider on the track card
  vol: { name: 'Mixer volume', of: 'cid', unit: 'db' },
  pan: { name: 'Pan', of: 'cid', unit: 'pan' },
  master: { name: 'Master volume', of: null, unit: 'db' },
  bpm: { name: 'BPM', of: null, unit: 'bpm' },
  mix: { name: 'mix', of: 'uid', unit: 'mix' },             // the dial of a plugin in a chain
  cvol: { name: 'volume', of: 'id', unit: 'db' },           // a sound on a pad
  cpan: { name: 'pan', of: 'id', unit: 'pan' },
  cpitch: { name: 'pitch', of: 'id', unit: 'pitch' },
};
const AUTO_UNITS = {
  db: {
    real: (v) => dbToVol(DB_TOP * Math.sqrt(v)), steps: 48, // curved like the fader
    text: (v) => (DB_TOP * Math.sqrt(v)).toFixed(1) + ' dB', hint: () => `0 to ${DB_TOP} dB`,
    read: (s) => { const n = parseFloat(s.replace(',', '.')); return isFinite(n) ? (Math.max(0, Math.min(DB_TOP, n)) / DB_TOP) ** 2 : null; },
  },
  pan: {
    real: (v) => v * 2 - 1, steps: 1,
    text: (v) => panText(Math.round(v * 200 - 100) / 2), hint: () => 'Example: 30 L, 30 R or C',
    read: (s) => { const p = readPan(s); return p === null ? null : (p + 50) / 100; },
  },
  mix: {
    real: (v) => v, steps: 1,
    text: (v) => Math.round(v * 100) + '%', hint: () => '0 to 100 %',
    read: (s) => { const n = parseFloat(s.replace(',', '.')); return isFinite(n) ? Math.max(0, Math.min(100, n)) / 100 : null; },
  },
};
// a sound on a pad, in semitones. Each hit takes the pitch of its moment
const PITCH_MOST = 24;
const pitchText = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n) + (Math.abs(n) === 1 ? ' semitone' : ' semitones');
const readPitch = (s) => { const n = parseFloat(s.replace('−', '-').replace(',', '.')); return isFinite(n) ? Math.max(-PITCH_MOST, Math.min(PITCH_MOST, Math.round(n))) : null; };
AUTO_UNITS.pitch = {
  real: (v) => (v * 2 - 1) * PITCH_MOST, steps: 1,
  text: (v) => pitchText(Math.round((v * 2 - 1) * PITCH_MOST)), hint: () => `-${PITCH_MOST} to ${PITCH_MOST} semitones`,
  read: (s) => { const n = readPitch(s); return n === null ? null : (n / PITCH_MOST + 1) / 2; },
};
AUTO_UNITS.bpm = {
  real: (v) => +(BPM_LOW + v * (BPM_HIGH - BPM_LOW)).toFixed(3), steps: 1,
  text: (v) => +AUTO_UNITS.bpm.real(v).toFixed(1) + ' BPM', hint: () => `${BPM_LOW} to ${BPM_HIGH} BPM`,
  read: (s) => { const n = parseFloat(s.replace(',', '.')); return isFinite(n) ? (Math.max(BPM_LOW, Math.min(BPM_HIGH, n)) - BPM_LOW) / (BPM_HIGH - BPM_LOW) : null; },
};
// by hand: whole numbers
const wholeBpm = (row, v) => (row.auto.k === 'bpm' ? (Math.round(AUTO_UNITS.bpm.real(v)) - BPM_LOW) / (BPM_HIGH - BPM_LOW) : v);
const autoUnit = (row) => AUTO_UNITS[AUTO_KINDS[row.auto.k].unit];

// ---------- whose it is ----------
// → { track, thing }: the track it belongs to (none for the master), and what it moves
function autoHome({ k, id }) {
  if (k === 'master' || k === 'bpm') return { track: null, thing: state };
  const of = AUTO_KINDS[k]?.of;
  if (!of || !id) return null;
  if (of === 'cid') { const t = state.tracks.find((x) => x.cid === id && !x.auto); return t ? { track: t, thing: t } : null; }
  for (const t of state.tracks) {
    const x = (of === 'uid' ? t.fx : t.pad?.chans)?.find((y) => y[of] === id);
    if (x) return { track: t, thing: x };
  }
  const x = of === 'uid' && state.masterFx.find((y) => y.uid === id);
  return x ? { track: null, thing: x } : null;
}
const autoRow = (k, id) => state.tracks.find((t) => t.auto && t.auto.k === k && (!AUTO_KINDS[k].of || (!!id && t.auto.id === id)));
const autoLive = (row) => !!row && !row.muted && row.points?.length > 0;
function autoName(row) {
  const home = autoHome(row.auto), { name, of } = AUTO_KINDS[row.auto.k];
  return of === 'uid' || of === 'id' ? `${home?.thing.name || ''} ${name}`.trim() : name;
}
const autoOwner = (row) => { const h = autoHome(row.auto); return h?.track ? h.track.name : row.auto.k === 'bpm' ? 'Song' : 'Master'; };
const rowColor = (track) => (track.auto ? autoHome(track.auto)?.track?.color ?? track.color : track.color);
// rows that can hold clips
const songRows = () => state.tracks.flatMap((t, i) => (t.auto ? [] : [i]));
// the row a sound goes to when you aim at an automation: the track above it
function soundRow(i) {
  if (!state.tracks[i]?.auto) return i;
  const home = autoHome(state.tracks[i].auto)?.track;
  return home ? state.tracks.indexOf(home) : songRows().pop() ?? -1;
}

// ---------- values ----------
function autoAt(points, beat) {
  let a = null;
  for (const p of points) {
    if (p.t > beat) return a ? a.v + (p.v - a.v) * (beat - a.t) / (p.t - a.t) : p.v;
    a = p;
  }
  return a ? a.v : 0;
}
// for the engine: [beat, value] in its own numbers. Fader moves are curved, so
// long ones are cut into short straight pieces.
const autoCurves = new WeakMap(); // (points are never changed in place, always replaced)
function autoCurve(row) {
  let c = autoCurves.get(row.points);
  if (c) return c;
  const { real, steps } = autoUnit(row);
  c = [];
  const put = (t, v) => c.push([+t.toFixed(5), +real(v).toPrecision(6)]);
  row.points.forEach((p, i) => {
    const q = row.points[i - 1];
    if (q) {
      const n = Math.ceil(Math.abs(p.v - q.v) * steps);
      for (let k = 1; k < n; k++) put(q.t + (p.t - q.t) * k / n, q.v + (p.v - q.v) * k / n);
    }
    put(p.t, p.v);
  });
  autoCurves.set(row.points, c);
  return c;
}
// everything that moves by itself right now: 'kind:id' → curve
function autoMap() {
  const m = new Map();
  for (const t of state.tracks) if (t.auto && autoLive(t)) m.set(`${t.auto.k}:${t.auto.id || ''}`, autoCurve(t));
  return m;
}

// ---------- adding and removing ----------
function autoRedraw() {
  renderTrackHeaders(); renderTimeline(); renderMixer();
  engine.syncAll(state);
  if (chainWin) renderChainList();
  refreshPad();
  paintRides();
}
function automate(k, thing, v) {
  const of = AUTO_KINDS[k].of;
  pushUndo();
  if (of && !thing[of]) thing[of] = of === 'cid' ? window.RakuSync.rid() : newSlotId();
  const auto = of ? { k, id: thing[of] } : { k };
  const home = autoHome(auto);
  let at = state.tracks.length;
  if (home?.track) {
    at = state.tracks.indexOf(home.track) + 1;
    while (state.tracks[at]?.auto && autoHome(state.tracks[at].auto)?.track === home.track) at++;
  }
  const row = {
    name: AUTO_KINDS[k].name, color: home?.track?.color ?? (k === 'bpm' ? 2 : 4), volume: 0.8, pan: 0, muted: false, soloed: false, armed: false,
    clips: [], fx: [], auto, points: [{ t: 0, v: Math.max(0, Math.min(1, v)) }],
  };
  state.tracks.splice(at, 0, row);
  autoPick = null;
  state.selectedTrack = at; state.selectedClip = null;
  autoRedraw();
  document.querySelectorAll('#track-headers .track-header')[at]?.classList.add('enter');
  showAuto(row);
  flashStatus('Click on its line to add points and drag them');
}
function showAuto(row) {
  const i = state.tracks.indexOf(row), top = i * ROW_H;
  if (i < 0) return;
  selectTrack(i);
  if (top < wrapEl.scrollTop || top + ROW_H * 1.4 > wrapEl.scrollTop + view.h) glideTo('y', top - view.h / 2);
}
function deleteAuto(row) {
  pushUndo();
  const fits = row.auto.k === 'bpm' && tempoFits();
  const keep = state.tracks[state.selectedTrack], i = state.tracks.indexOf(row);
  state.tracks.splice(i, 1);
  autoPick = null;
  state.selectedTrack = Math.max(0, keep === row ? i - 1 : state.tracks.indexOf(keep));
  state.selectedClip = null;
  if (fits) refit(fits);
  autoRedraw();
}
const autoSwitch = (row) => ({ label: row.muted ? 'Turn Automation On' : 'Turn Automation Off', fn: () => toggleMute(row) });
// a track, plugin or pad sound is gone: its automations go too
function dropOrphans() {
  if (!state.tracks.some((t) => t.auto && !autoHome(t.auto))) return false;
  const sel = state.tracks[state.selectedTrack], at = state.selectedClip && state.tracks[state.selectedClip.t];
  state.tracks = state.tracks.filter((t) => !t.auto || autoHome(t.auto));
  const i = state.tracks.indexOf(sel);
  state.selectedTrack = i >= 0 ? i : Math.max(0, Math.min(state.selectedTrack, state.tracks.length - 1));
  if (at) { const t = state.tracks.indexOf(at); state.selectedClip = t >= 0 ? { t, c: state.selectedClip.c } : null; }
  return true;
}

// ---------- sliders and dials that can be automated ----------
// el._auto = { k, of: () => the thing, place: (v) => show it at v, show: () => show its own value }
const autoOf = (el) => { const a = el._auto; return a && autoRow(a.k, AUTO_KINDS[a.k].of ? a.of()?.[AUTO_KINDS[a.k].of] : ''); };
function controlMenu(e, el, type, get) {
  const row = autoOf(el);
  const auto = el._auto;
  const canReset = (el._reset != null && el._set) || (auto && auto.reset != null && auto.set);
  const resetVal = el._reset != null ? el._reset : (auto ? auto.reset : null);
  const setFn = el._set || (auto ? auto.set : null);
  popup(e.clientX, e.clientY, row ? [
    { label: 'Show Automation', fn: () => showAuto(row) },
    autoSwitch(row),
    ...(autoLive(row) ? [] : [{ label: 'Type a Value…', fn: () => typeValue(el, type) }]),
    canReset ? { label: 'Reset', fn: () => { pushUndo(); setFn(resetVal); } } : null,
    null,
    { label: 'Delete Automation', fn: () => deleteAuto(row) },
  ] : [
    { label: 'Automate', fn: () => automate(auto.k, auto.of(), get()) },
    canReset ? { label: 'Reset', fn: () => { pushUndo(); setFn(resetVal); } } : null,
    { label: 'Type a Value…', fn: () => typeValue(el, type) },
  ]);
}
// true while it moves by itself, so your hand can't
function autoHeld(el) {
  if (!autoLive(autoOf(el))) return false;
  flashStatus('This is automated. Change its line on the timeline, or right-click to turn that off');
  return true;
}
let ridesOn = false;
function paintRides() {
  const any = state.tracks.some((t) => t.auto);
  if (!any && !ridesOn) return;
  ridesOn = any;
  const beat = state.playheadBeat;
  for (const el of document.querySelectorAll('.can-ride')) {
    if (!el._auto.of()) continue; // its track is gone, and it is about to be redrawn
    const row = autoOf(el), on = autoLive(row) && !patternPlaying;
    if (on) {
      const v = autoAt(row.points, beat);
      if (el._at !== v) { el._at = v; el._auto.place(v); }
      const c = TRACK_COLORS[rowColor(row)].clip;
      if (el._riding !== c) { el._riding = c; el.classList.add('riding'); el.style.setProperty('--ride', c); }
    } else if (el._riding) { el._riding = el._at = null; el.classList.remove('riding'); el._auto.show(); }
  }
  for (const el of document.querySelectorAll('#track-headers .auto')) {
    const row = state.tracks[+el.dataset.track];
    if (!row?.auto) continue;
    const put = (sel, s) => { const x = el.querySelector(sel); if (x.textContent !== s) x.textContent = s; };
    put('.track-name', autoName(row)); put('.auto-of', autoOwner(row));
    put('.auto-read', row.points.length ? autoUnit(row).text(autoAt(row.points, beat)) : '');
  }
}

// its card, left of the row
function autoCard(track, ti) {
  const el = document.createElement('div');
  el.className = 'track-header auto';
  el.dataset.track = ti;
  el.innerHTML = '<div class="track-title-row"><button type="button" class="track-dot" aria-label="Automation on / off"></button><div class="track-name"></div></div><div class="auto-line"><span class="auto-of"></span><span class="auto-read"></span></div>';
  el.style.setProperty('--ride', TRACK_COLORS[rowColor(track)].clip);
  el.title = 'Automation of ' + autoOwner(track);
  el.querySelector('.track-name').textContent = autoName(track);
  el.querySelector('.track-dot').addEventListener('click', (e) => { e.stopPropagation(); toggleMute(track); });
  el.addEventListener('click', () => { autoPick = null; selectTrack(ti); invalidate(); });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    selectTrack(ti);
    popup(e.clientX, e.clientY, [autoSwitch(track), null, { label: 'Delete Automation', fn: () => deleteAuto(track) }]);
  });
  return el;
}

// ---------- the line on the timeline ----------
const LANE_PAD = 6;
let autoPick = null; // { row, point } last touched; Delete takes that point away, never the row
// the part of the range a row shows: everything, but for the BPM only what is
// near its line, so there is room to aim (it stays put while you draw)
function laneView(row) {
  if (row.auto.k !== 'bpm' || !row.points.length) return [0, 1];
  // BPM always shows the full 40–300 range so you can drag anywhere in it
  if (row.auto.k === 'bpm') return [0, 1];
  if (stroke?.row === row && stroke.view) return stroke.view;
  const v = row.points.map((p) => p.v), room = 25 / (BPM_HIGH - BPM_LOW);
  return [Math.max(0, Math.min(...v) - room), Math.min(1, Math.max(...v) + room)];
}
const laneY = (v, [lo, hi]) => LANE_PAD + (1 - (v - lo) / (hi - lo)) * (ROW_H - 6 - LANE_PAD * 2);
function paintLanes(x, ppb) {
  const top = wrapEl.scrollTop, h = ROW_H - 6;
  for (const l of view.lanes) {
    const rowTop = l.t * ROW_H - top, { track } = l;
    if (rowTop > view.h || rowTop < -ROW_H) continue;
    const mine = autoPick?.row === track ? autoPick.point : null, see = laneView(track);
    const key = [x, ppb, view.w, devicePixelRatio, track.muted, rowColor(track), document.documentElement.dataset.theme, l.hot, see].join('|');
    if (l.key === key && l.points === track.points && l.mine === mine) continue;
    Object.assign(l, { key, points: track.points, mine });
    const g = fitCanvas(l.canvas, view.w, h), color = TRACK_COLORS[rowColor(track)].clip, pts = track.points;
    if (!pts.length) continue;
    const px = (p) => p.t * ppb - x;
    let a = 0, b = pts.length - 1; // only what is on screen, and one more to each side
    while (a < b && px(pts[a + 1]) < -8) a++;
    while (b > a && px(pts[b - 1]) > view.w + 8) b--;
    g.globalAlpha = track.muted ? 0.35 : 1;
    const line = new Path2D();
    line.moveTo(0, laneY(px(pts[a]) > 0 ? (a ? autoAt(pts, x / ppb) : pts[0].v) : pts[a].v, see));
    if (px(pts[a]) <= 0) line.moveTo(px(pts[a]), laneY(pts[a].v, see));
    for (let i = a; i <= b; i++) line.lineTo(px(pts[i]), laneY(pts[i].v, see));
    if (px(pts[b]) < view.w) line.lineTo(view.w, laneY(pts[b].v, see));
    const under = new Path2D(line);
    under.lineTo(Math.max(view.w, px(pts[b])), h); under.lineTo(Math.min(0, px(pts[a])), h); under.closePath();
    g.save(); g.globalAlpha *= 0.2; g.fillStyle = color; g.fill(under); g.restore();
    g.strokeStyle = color; g.lineWidth = 1.5; g.lineJoin = 'round'; g.stroke(line);
    let last = -99;
    for (let i = a; i <= b; i++) {
      const at = px(pts[i]), big = pts[i] === mine || i === l.hot;
      if (!big && at - last < 7) continue; // many close together: a few dots say enough
      last = at;
      g.beginPath(); g.arc(at, laneY(pts[i].v, see), big ? 4.5 : 3.2, 0, 7);
      g.fillStyle = big ? cssVar('--text-bright') : color; g.fill();
    }
    g.globalAlpha = 1;
  }
}
// what is under the mouse in such a row
function laneSpot(e, ti) {
  const r = wrapEl.getBoundingClientRect(), row = state.tracks[ti];
  const x = e.clientX - r.left, y = e.clientY - r.top + wrapEl.scrollTop - ti * ROW_H;
  const see = laneView(row);
  let point = -1, best = 9;
  row.points.forEach((p, i) => {
    const d = Math.hypot(p.t * state.pxPerBeat - wrapEl.scrollLeft - x, laneY(p.v, see) - y);
    if (d < best) { best = d; point = i; }
  });
  let v = Math.max(0, Math.min(1, see[0] + (see[1] - see[0]) * (1 - (y - LANE_PAD) / (ROW_H - 6 - LANE_PAD * 2))));
  if (AUTO_KINDS[row.auto.k].unit === 'pan' && Math.abs(v - 0.5) < 0.04) v = 0.5; // the middle is easy to find
  return { row, point, v, beat: Math.max(0, Math.min(TOTAL_BEATS, (x + wrapEl.scrollLeft) / state.pxPerBeat)) };
}
// between its neighbors, never on top of one
function putPoint(row, i, t, v) {
  const lo = i ? row.points[i - 1].t + 0.01 : 0, hi = i < row.points.length - 1 ? row.points[i + 1].t - 0.01 : TOTAL_BEATS;
  const p = { t: Math.max(lo, Math.min(hi, t)), v };
  row.points = row.points.map((q, k) => (k === i ? p : q));
  autoPick = { row, point: p };
  return p;
}
function addPoint(row, t, v) {
  let i = row.points.findIndex((p) => p.t > t);
  if (i < 0) i = row.points.length;
  row.points = [...row.points.slice(0, i), { t, v }, ...row.points.slice(i)];
  return i;
}
function removePoint(row, point) {
  pushUndo();
  const fits = row.auto.k === 'bpm' && tempoFits();
  row.points = row.points.filter((p) => p !== point);
  autoPick = { row, point: null };
  if (fits) tempoDone(fits);
  autoChanged();
}
// the tempo is different now: audio still plays to its end, and everything is redrawn
function tempoDone(fits) {
  refit(fits);
  renderTimeline();
  updateTimeDisplay();
  engine.refreshEvents();
}
function autoChanged() { queueTrackParams(); paintRides(); invalidate(); }

function laneDown(e, ti) {
  state.selectedClip = null; state.selectedTrack = ti; syncTrackUi();
  if (tool === 'slice' || tool === 'stretch') return;
  const s = laneSpot(e, ti), before = takeSnapshot(), view = laneView(s.row), fits = s.row.auto.k === 'bpm' ? tempoFits() : null;
  if (tool === 'paint') { startStroke(e, { kind: 'line', row: s.row, ti, before, view, fits, base: s.row.points, drawn: new Map() }); return stepStroke(0); }
  let i = s.point;
  const fresh = i < 0;
  if (fresh) {
    i = addPoint(s.row, s.beat, s.v);
    putPoint(s.row, i, snapBeats(s.beat), wholeBpm(s.row, s.v));
  } else autoPick = { row: s.row, point: s.row.points[i] };
  const p = s.row.points[i];
  // grabbed a little beside its middle: it doesn't hop there
  startStroke(e, { kind: 'point', row: s.row, ti, i, before, view, fits, fresh, dt: fresh ? 0 : p.t - s.beat, dv: fresh ? 0 : p.v - s.v, moved: fresh });
  if (fresh) stepStroke(0);
  autoChanged();
}
function stepPoint() {
  const s = laneSpot({ clientX: stroke.x, clientY: stroke.y }, stroke.ti);
  if (!stroke.moved) {
    if (Math.hypot(stroke.x - stroke.x0, stroke.y - stroke.y0) < 3) return;
    stroke.moved = true;
  }
  const p = putPoint(stroke.row, stroke.i, snapBeats(Math.max(0, s.beat + stroke.dt)), wholeBpm(stroke.row, Math.max(0, Math.min(1, s.v + stroke.dv))));
  bubbleAt(p, stroke);
  autoChanged();
}
function bubbleAt(p, { ti, row }) {
  const r = wrapEl.getBoundingClientRect();
  const left = r.left + p.t * state.pxPerBeat - wrapEl.scrollLeft, top = r.top + ti * ROW_H - wrapEl.scrollTop + Math.max(-8, Math.min(ROW_H, laneY(p.v, laneView(row)))) - 4;
  showValueBubble({ getBoundingClientRect: () => ({ left, top, width: 0 }) }, autoUnit(row).text(p.v));
}
// the paint brush draws the line by hand, and leaves everything beside it as it was
function stepLine() {
  const s = laneSpot({ clientX: stroke.x, clientY: stroke.y }, stroke.ti), ppb = state.pxPerBeat;
  stroke.grid ||= 0.0625 * doubled(0.0625, 3 / ppb);
  const g = stroke.grid, k = Math.min(Math.floor(TOTAL_BEATS / g), Math.round(s.beat / g)), from = stroke.last || { k, v: s.v };
  const n = Math.abs(k - from.k);
  for (let i = 0; i <= n; i++) stroke.drawn.set(from.k + Math.sign(k - from.k) * i, from.v + (s.v - from.v) * (n ? i / n : 1));
  stroke.last = { k, v: s.v };
  const keys = [...stroke.drawn.keys()].sort((a, b) => a - b), lo = keys[0] * g, hi = keys.at(-1) * g, { base } = stroke;
  const left = base.filter((p) => p.t < lo - 0.01), right = base.filter((p) => p.t > hi + 0.01);
  if (left.length) left.push({ t: lo - 0.01, v: autoAt(base, lo - 0.01) });
  if (right.length) right.unshift({ t: hi + 0.01, v: autoAt(base, hi + 0.01) });
  stroke.row.points = [...left, ...thin(keys.map((i) => ({ t: i * g, v: stroke.drawn.get(i) })), 0.008 * (stroke.view[1] - stroke.view[0])), ...right];
  stroke.moved = true;
  autoPick = { row: stroke.row, point: null };
  bubbleAt({ t: k * g, v: s.v }, stroke);
  autoChanged();
}
// leave out points that a straight line passes through anyway
function thin(p, off = 0.008) {
  const keep = new Set([0, p.length - 1]), todo = [[0, p.length - 1]];
  while (todo.length) {
    const [a, b] = todo.pop();
    let far = off, at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(p[i].v - (p[a].v + (p[b].v - p[a].v) * (p[i].t - p[a].t) / (p[b].t - p[a].t)));
      if (d > far) { far = d; at = i; }
    }
    if (at > 0) { keep.add(at); todo.push([a, at], [at, b]); }
  }
  return p.filter((_, i) => keep.has(i));
}
function typePoint(ti, i) {
  const row = state.tracks[ti], p = row.points[i], unit = autoUnit(row);
  autoPick = { row, point: p };
  bubbleAt(p, { ti, row });
  const spot = document.getElementById('value-bubble').getBoundingClientRect();
  typeValue({ getBoundingClientRect: () => ({ left: spot.left, top: spot.top, bottom: spot.bottom + 12, width: spot.width }) }, {
    hint: unit.hint(), value: () => unit.text(p.v),
    apply: (s) => {
      const v = unit.read(s), k = row.points.indexOf(p);
      if (v === null || k < 0) return false;
      const fits = row.auto.k === 'bpm' && tempoFits();
      putPoint(row, k, p.t, v);
      if (fits) tempoDone(fits);
      autoChanged();
    },
  });
  invalidate();
}
function laneMenu(e, ti) {
  const { row, point } = laneSpot(e, ti), p = row.points[point];
  selectTrack(ti);
  if (p) autoPick = { row, point: p };
  invalidate();
  popup(e.clientX, e.clientY, p ? [
    { label: 'Type a Value…', fn: () => { const i = row.points.indexOf(p); if (i >= 0) typePoint(state.tracks.indexOf(row), i); } },
    { label: 'Delete Point', sc: 'Del', fn: () => removePoint(row, p) },
  ] : [autoSwitch(row), null, { label: 'Delete Automation', fn: () => deleteAuto(row) }]);
}
// the point under the mouse lights up
function laneHover(e) {
  const el = e.target.closest?.('.auto-row'), ti = el ? +el.dataset.track : -1;
  let changed = false;
  for (const l of view.lanes) {
    const hot = l.t === ti && tool !== 'paint' && state.tracks[ti]?.auto ? laneSpot(e, ti).point : -1;
    if (l.hot !== hot) { l.hot = hot; changed = true; }
  }
  if (changed) invalidate();
}
