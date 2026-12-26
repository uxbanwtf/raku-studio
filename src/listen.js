// ===== Listening to a recording: where it is silent, and how fast it is =====
// Used by the right-click menu of audio clips: Trim Silence and Set BPM.
// (Loaded before renderer.js; everything here runs only once that is up.)

// ---------- Trim Silence ----------
// Takes away the silence at the start and the end, and longer gaps in between.
// What is left stays exactly where it was in the song.
const GAP = 0.5, BEFORE = 0.03, AFTER = 0.15; // seconds: shortest gap in the middle, and what stays around a sound
const LOOK = 441; // 10 ms
// → [[from, to], …] in seconds of the recording: the parts with sound in them
function soundParts(buffer, from, to) {
  const { sampleRate: rate, length } = buffer, a = Math.max(0, Math.floor(from * rate)), b = Math.min(length, Math.ceil(to * rate));
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i)), n = Math.max(0, Math.ceil((b - a) / LOOK));
  const loud = new Float32Array(n);
  let top = 0;
  for (let k = 0; k < n; k++) {
    let m = 0;
    for (const c of chans) {
      const s = a + k * LOOK, e = Math.min(b, s + LOOK);
      let mean = 0, sum = 0;
      for (let i = s; i < e; i++) mean += c[i];
      mean /= e - s; // (some microphones are a little off center)
      for (let i = s; i < e; i++) sum += (c[i] - mean) ** 2;
      m = Math.max(m, Math.sqrt(sum / (e - s)));
    }
    loud[k] = m; top = Math.max(top, m);
  }
  if (top < 3e-4) return []; // nothing at all
  // silence is what is a little above the noise in the quietest moments, but always far below the sound itself
  const quiet = Float32Array.from(loud).sort()[Math.floor(n * 0.05)];
  const limit = Math.max(top * 0.0018, Math.min(top * 0.02, quiet * 2.5), 1.5e-4);
  const parts = [];
  for (let k = 0; k < n; k++) {
    if (loud[k] <= limit) continue;
    const s = (a + k * LOOK) / rate - BEFORE, e = (a + (k + 1) * LOOK) / rate + AFTER, last = parts[parts.length - 1];
    if (last && s - last[1] < GAP - BEFORE - AFTER) last[1] = e; else parts.push([s, e]);
  }
  return parts.map(([s, e]) => [Math.max(from, s), Math.min(to, e)]).filter(([s, e]) => e - s > 0.03);
}
function trimSilence() {
  const T = songTempo(), todo = [];
  let gone = 0, silent = 0;
  for (const { t, clip } of pickedClips()) {
    const buffer = clip.sample && engine.soundBuffer(clip.sample);
    if (!buffer) continue;
    const k = clip.stretch || 1, off = clip.offsetSec || 0, secs = T.between(clip.start, clip.start + clip.len);
    const from = off / k, to = Math.min(buffer.duration, (off + secs) / k), parts = soundParts(buffer, from, to);
    if (!parts.length) { silent++; continue; }
    const cut = secs - parts.reduce((s, [a, b]) => s + (b - a) * k, 0);
    if (cut < 0.02) continue;
    gone += cut;
    todo.push({ track: state.tracks[t], clip, pieces: parts.map(([a, b], i) => {
      const start = clip.start + T.long(clip.start, a * k - off), c = { ...clip, start, len: T.long(start, (b - a) * k), offsetSec: a * k };
      if (i) { delete c.cid; c.fadeIn = 0; }
      if (i < parts.length - 1) c.fadeOut = 0;
      return c;
    }) });
  }
  if (!todo.length) return flashStatus(silent ? 'There is only silence in there' : 'No silence to take away');
  pushUndo();
  for (const { track, clip, pieces } of todo) track.clips.splice(track.clips.indexOf(clip), 1, ...pieces);
  pickOnly(todo.flatMap((x) => x.pieces));
  renderTimeline(); updateStats();
  engine.refreshEvents();
  const n = todo.reduce((s, x) => s + x.pieces.length, 0);
  flashStatus(`Took away ${gone < 10 ? gone.toFixed(1) : Math.round(gone)} s of silence${n > todo.length ? `. ${n} pieces left, all in their places` : ''}`);
}

// ---------- how fast is it? ----------
const bpmOf = new Map(); // sound id → promise of its tempo (null = no steady beat)
let bpmWorker = null;
let nextBpmId = 0;
const bpmPending = new Map(); // request id → { resolve, reject }

function ensureBpmWorker() {
  if (!bpmWorker) {
    bpmWorker = new Worker('bpm-worker.js'); // (beside index.html)
    bpmWorker.onmessage = (e) => {
      const { id, bpm } = e.data || {};
      const pending = bpmPending.get(id);
      if (pending) { pending.resolve(bpm); bpmPending.delete(id); }
    };
    bpmWorker.onerror = (e) => {
      console.warn('bpm worker', e.message);
      for (const p of bpmPending.values()) p.reject(e);
      bpmPending.clear();
    };
  }
  return bpmWorker;
}
function detectBpm(id) {
  if (!bpmOf.has(id)) {
    const buffer = engine.soundBuffer(id);
    if (!buffer) { bpmOf.set(id, Promise.resolve(null)); return bpmOf.get(id); }
    const promise = (async () => {
      const reqId = nextBpmId++;
      const result = await new Promise((resolve, reject) => {
        bpmPending.set(reqId, { resolve, reject });
        // copy channel data so the original AudioBuffer (used for playback) stays intact
        const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => Float32Array.from(buffer.getChannelData(i)));
        ensureBpmWorker().postMessage({ id: reqId, channels, sampleRate: buffer.sampleRate, duration: buffer.duration });
      });
      return result;
    })().catch(() => findBpm(buffer)).catch((e) => { console.warn('bpm', e); return null; }); // without the worker: here, a bit slower
    bpmOf.set(id, promise);
  }
  return bpmOf.get(id);
}
const breathe = () => new Promise((r) => setTimeout(r)); // so the app stays smooth meanwhile
async function findBpm(buffer) {
  if (!buffer || buffer.duration < 1.5) return null;
  // 1. how much new sound there is at every moment (12 ms), in four bands from bass to treble
  const N = 1024, HOP = 512, rate = buffer.sampleRate, fps = rate / HOP;
  const most = Math.min(buffer.length, Math.round(rate * 200)), skip = Math.floor((buffer.length - most) / 2); // the middle of long ones
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const n = Math.floor((most - N) / HOP);
  const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)), re = new Float32Array(N), im = new Float32Array(N);
  const edges = [30, 150, 500, 2500, 11000].map((f) => Math.round(f * N / rate));
  const flux = edges.slice(1).map(() => new Float32Array(n)), before = new Float32Array(N / 2);
  let t0 = performance.now(), peak = 0;
  for (const c of chans) for (let i = 0; i < c.length; i += 16) peak = Math.max(peak, Math.abs(c[i]));
  if (peak < 1e-3) return null;
  const gain = 30 / peak / chans.length;
  for (let k = 0; k < n; k++) {
    const at = skip + k * HOP;
    re.fill(0); im.fill(0);
    for (const c of chans) for (let i = 0; i < N; i++) re[i] += c[at + i];
    for (let i = 0; i < N; i++) re[i] *= win[i] * gain;
    smallFft(re, im);
    for (let b = 0; b < flux.length; b++) {
      let sum = 0;
      for (let i = Math.max(1, edges[b]); i < edges[b + 1]; i++) {
        const m = Math.log1p(Math.hypot(re[i], im[i]));
        if (k) sum += Math.max(0, m - before[i]);
        before[i] = m;
      }
      flux[b][k] = sum / (edges[b + 1] - edges[b]);
    }
    if (performance.now() - t0 > 7) { await breathe(); t0 = performance.now(); }
  }
  // what stands out from its surroundings, every band equally important, bass a bit more
  const env = new Float32Array(n), R = Math.round(fps * 0.4);
  flux.forEach((f, b) => {
    const own = new Float32Array(n);
    let sum = 0, power = 0;
    for (let i = 0; i < Math.min(R, n); i++) sum += f[i];
    for (let i = 0; i < n; i++) {
      if (i + R < n) sum += f[i + R];
      if (i - R - 1 >= 0) sum -= f[i - R - 1];
      own[i] = Math.max(0, f[i] - 1.1 * sum / (Math.min(n - 1, i + R) - Math.max(0, i - R) + 1));
      power += own[i] ** 2;
    }
    // (a band where nothing really happens doesn't count, or a long note would have a beat)
    const k = f.reduce((m, v) => Math.max(m, v), 0) > 0.5 ? [1.4, 1, 1, 0.8][b] / Math.sqrt(power / n) : 0;
    for (let i = 0; i < n; i++) env[i] += own[i] * k;
  });
  let mean = 0;
  for (const v of env) mean += v / n;
  for (let i = 0; i < n; i++) env[i] -= mean;
  await breathe();
  // 2. after how long does it look like itself again? The beat, and 2, 3, 4 beats later too
  const far = Math.min(n - 2, Math.ceil(fps * 60 / 55 * 8)), same = new Float32Array(far + 2);
  for (let lag = 0; lag <= far; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
    same[lag] = s / (n - lag);
    if (performance.now() - t0 > 7) { await breathe(); t0 = performance.now(); }
  }
  if (!(same[0] > 0)) return null;
  const like = (lag) => { // around that spot: people are not machines
    if (lag > far) return null;
    const i = Math.round(lag), w = Math.max(1, Math.round(lag * 0.012));
    let m = -1;
    for (let k = Math.max(0, i - w); k <= Math.min(far, i + w); k++) m = Math.max(m, same[k]);
    return m / same[0];
  };
  let best = null;
  for (let bpm = 55; bpm <= 210; bpm += 0.25) {
    const p = fps * 60 / bpm;
    let s = 0, w = 0;
    for (const [k, weight] of [[1, 1], [2, 1], [3, 0.4], [4, 1.2], [8, 0.8]]) { const v = like(p * k); if (v !== null) { s += v * weight; w += weight; } }
    if (!w) continue;
    s /= w;
    const usual = Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.62) ** 2); // of two that fit, the one people would tap
    if (!best || s * usual > best.score) best = { bpm, score: s * usual, sure: s };
  }
  if (!best || best.sure < 0.07) return null;
  // 3. the exact number: over the whole length even a tiny difference adds up
  const secs = n / fps, step = 60 * 0.08 / secs;
  let top = { v: -1, bpm: best.bpm };
  for (let bpm = best.bpm * 0.982; bpm <= best.bpm * 1.018; bpm += step) {
    let v = 0;
    for (const h of [1, 2, 4]) {
      const a = 2 * Math.PI * bpm / 60 * h / fps, cs = Math.cos(a), sn = Math.sin(a);
      let c = 1, s = 0, x = 0, y = 0;
      for (let i = 0; i < n; i++) { x += env[i] * c; y += env[i] * s; const t = c * cs - s * sn; s = s * cs + c * sn; c = t; }
      v += Math.hypot(x, y);
    }
    if (v > top.v) top = { v, bpm };
    if (performance.now() - t0 > 7) { await breathe(); t0 = performance.now(); }
  }
  let { bpm } = top;
  // a loop is a whole number of bars long, which says it even better
  const whole = buffer.duration * bpm / 60, bars = Math.round(whole / 4) * 4;
  if (buffer.duration < 40 && bars && Math.abs(whole - bars) / whole < 0.012) bpm = bars * 60 / buffer.duration;
  const near = Math.max(0.06, Math.min(0.45, 3 / secs)); // songs are nearly always made at a whole number
  if (Math.abs(bpm - Math.round(bpm)) < near) bpm = Math.round(bpm);
  return +bpm.toFixed(2);
}
function smallFft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, cos = smallFft.cos ||= {}, c = cos[size] ||= Float32Array.from({ length: half }, (_, k) => Math.cos(2 * Math.PI * k / size)), s = cos[-size] ||= Float32Array.from({ length: half }, (_, k) => -Math.sin(2 * Math.PI * k / size));
    for (let at = 0; at < n; at += size) for (let k = 0; k < half; k++) {
      const a = at + k, b = a + half, x = re[b] * c[k] - im[b] * s[k], y = re[b] * s[k] + im[b] * c[k];
      re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
    }
  }
}

// the line in the menu: listens right away, and a click sets the song to it
function bpmRow(t, clip) {
  const el = document.createElement('div');
  el.className = 'menu-row disabled';
  el.textContent = 'Detecting BPM…';
  detectBpm(clip.sample).then((own) => {
    if (own === null) { el.textContent = 'No steady beat to detect'; return; }
    const bpm = Math.round(own / (clip.stretch || 1) * 100) / 100; // stretched audio is slower
    if (bpm < BPM_LOW || bpm > BPM_HIGH) { el.textContent = `Its BPM is ${bpm}`; return; }
    el.textContent = 'Set BPM to ' + bpm;
    el.classList.remove('disabled');
    el.addEventListener('click', () => { closePopup(); bpmFromClip(bpm, clip); });
  });
  return { custom: el };
}
function bpmFromClip(bpm, clip) {
  if (autoLive(autoRow('bpm'))) return flashStatus('The BPM is automated. Right-click the BPM box to turn that off first');
  const track = state.tracks.find((x) => x.clips.includes(clip));
  if (!track) return;
  if (bpm === state.bpm) return flashStatus(`The song is already at ${bpm} BPM`);
  pushUndo();
  const T = songTempo(), r = bpm / state.bpm;
  // pieces of this same recording (cut, or trimmed) keep playing as one
  const zero = (c) => T.sec(c.start) - (c.offsetSec || 0);
  const mine = track.clips.filter((c) => c.sample === clip.sample && (c.stretch || 1) === (clip.stretch || 1) && Math.abs(zero(c) - zero(clip)) < 0.02);
  const first = Math.min(...mine.map((c) => c.start)), fits = tempoFits().filter((f) => !mine.includes(f.clip));
  for (const c of mine) { c.start = first + (c.start - first) * r; c.len *= r; }
  setBpm(bpm, fits);
  renderTimeline();
  engine.refreshEvents();
  flashStatus(`BPM set to ${bpm}`);
}
