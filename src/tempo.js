// ===== The tempo along the song =====
// Usually the same all the way, but the BPM can be automated (right-click the
// BPM box). Between two points it glides in a straight line over the beats, and
// both directions are exact formulas. (native/src/tempo.rs does the same.)
// Everything that turns beats into seconds or back goes through here.
// (Loaded before the engine; the lower part runs only once the app is up.)

class Tempo {
  // curve: [[beat, bpm], …] in order, empty = not automated
  constructor(bpm, curve = []) {
    this.id = ++Tempo.count;
    this.curve = curve;
    this.flat = curve.every((p) => p[1] === curve[0][1]);
    const parts = this.parts = [{ beat: 0, sec: 0, bpm: curve.length ? curve[0][1] : bpm, slope: 0 }];
    if (!this.flat) curve.forEach(([beat, v], i) => {
      const last = parts[parts.length - 1], next = curve[i + 1], at = Math.max(beat, last.beat);
      parts.push({ beat: at, sec: Tempo.secAt(last, at), bpm: v, slope: next && next[0] - at > 1e-9 ? (next[1] - v) / (next[0] - at) : 0 });
    });
  }
  static secAt(p, beat) {
    const d = beat - p.beat;
    return p.sec + (Math.abs(p.slope) < 1e-9 ? d * 60 / p.bpm : 60 / p.slope * Math.log1p(p.slope * d / p.bpm));
  }
  find(key, v) { // the last part that begins at or before v
    const { parts } = this;
    let a = 0, b = parts.length - 1;
    while (a < b) { const m = (a + b + 1) >> 1; if (parts[m][key] <= v) a = m; else b = m - 1; }
    return parts[a];
  }
  sec(beat) { return Tempo.secAt(this.find('beat', beat), beat); }
  beat(sec) {
    const p = this.find('sec', sec), d = sec - p.sec;
    return p.beat + (Math.abs(p.slope) < 1e-9 ? d * p.bpm / 60 : p.bpm / p.slope * Math.expm1(p.slope * d / 60));
  }
  bpm(beat) { const p = this.find('beat', beat); return p.bpm + p.slope * (beat - p.beat); }
  // how many beats a stretch of `secs` seconds is, starting at `beat`
  long(beat, secs) { return this.flat ? secs * this.parts[0].bpm / 60 : this.beat(this.sec(beat) + secs) - beat; }
  // seconds between two beats
  between(a, b) { return this.flat ? (b - a) * 60 / this.parts[0].bpm : this.sec(b) - this.sec(a); }
}
Tempo.count = 0;

// the song's tempo as it is now (made again only when something changed)
let tempoIs = null;
function songTempo() {
  const row = autoRow('bpm'), points = autoLive(row) ? row.points : null;
  if (!tempoIs || tempoIs.points !== points || tempoIs.bpm !== state.bpm) tempoIs = { points, bpm: state.bpm, t: new Tempo(state.bpm, points ? autoCurve(row) : []) };
  return tempoIs.t;
}

// ---------- audio that plays to its end still does after the tempo changed ----------
// (clips are measured in beats, but audio lasts as many seconds as before)
const soundSecs = (clip) => (sampleStore.get(clip.sample)?.duration ?? 0) * (clip.stretch || 1) - (clip.offsetSec || 0); // from where it starts to its end
const playsOut = (clip, T, start = clip.start) => !!clip.sample && soundSecs(clip) > 0 && T.between(start, start + clip.len) >= soundSecs(clip) - 0.005;
function tempoFits() {
  const T = songTempo(), list = [];
  for (const track of state.tracks) for (const clip of track.clips) {
    if (!playsOut(clip, T)) continue;
    const end = clip.start + clip.len;
    const next = Math.min(...track.clips.filter((c) => c !== clip && c.start >= end - 0.01).map((c) => c.start)); // stays off the next one
    list.push({ clip, next, was: T.long(clip.start, soundSecs(clip)) });
  }
  return list;
}
function refit(list) {
  const T = songTempo();
  let any = false;
  for (const { clip, next, was } of list) {
    const now = T.long(clip.start, soundSecs(clip));
    if (Math.abs(now - was) < 1e-4) continue;
    clip.len = Math.max(0.03, Math.min(now, next - clip.start, TOTAL_BEATS - clip.start));
    any = true;
  }
  return any;
}
// the same for a clip that was put somewhere else, where the tempo is different
function settle(clip, from) {
  const T = songTempo();
  if (!T.flat && playsOut(clip, T, from)) clip.len = Math.max(0.03, T.long(clip.start, soundSecs(clip)));
  return clip;
}

// ---------- the BPM box ----------
const BPM_LOW = 0, BPM_HIGH = 300;
function setBpm(v, fits = null) {
  state.bpm = v;
  if (fits) refit(fits);
  showBpm(); updateTimeDisplay(); renderRuler();
  engine.setBpm(v);
  markDirty();
}
function bpmBox() {
  const el = $('bpm-input');
  const type = {
    hint: `${BPM_LOW} to ${BPM_HIGH} BPM`, value: () => String(+state.bpm.toFixed(2)),
    apply: (s) => { const n = parseFloat(s.replace(',', '.')); if (!isFinite(n)) return false; setBpm(Math.min(BPM_HIGH, Math.max(BPM_LOW, n))); },
  };
  el._auto = {
    k: 'bpm', of: () => state,
    place: (v) => { el.readOnly = true; el.value = AUTO_UNITS.bpm.real(v).toFixed(AUTO_UNITS.bpm.real(v) % 1 ? 1 : 0); },
    show: () => { el.readOnly = false; showBpm(); },
    set: (p) => setBpm(BPM_LOW + p * (BPM_HIGH - BPM_LOW)),
    reset: (120 - BPM_LOW) / (BPM_HIGH - BPM_LOW),
  };
  el.classList.add('can-ride');
  el.addEventListener('pointerdown', (e) => { if (e.button === 0 && autoHeld(el)) { e.preventDefault(); el.blur(); } });
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); controlMenu(e, el, type, () => (state.bpm - BPM_LOW) / (BPM_HIGH - BPM_LOW)); });
  el.addEventListener('change', () => {
    if (autoHeld(el)) { el._at = null; return paintRides(); }
    const v = Math.min(BPM_HIGH, Math.max(BPM_LOW, +el.value || 120));
    if (v !== state.bpm) pushUndo();
    setBpm(v);
  });
}
