// ===== BPM detection worker =====
// Heavy FFT + autocorrelation runs off the main thread so the UI stays smooth.
// Receives: { id, channels: Float32Array[], sampleRate, duration }
// Posts: { id, bpm: number | null }

const N = 1024, HOP = 512;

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

// how fast is it? Same math as listen.js findBpm, but given raw channel data.
// Runs in this worker so the renderer never blocks during detection.
async function findBpm(channels, sampleRate, duration) {
  if (!channels || channels.length === 0 || channels[0].length < sampleRate * 1.5) return null;
  const rate = sampleRate, fps = rate / HOP;
  const most = Math.min(channels[0].length, Math.round(rate * 200)), skip = Math.floor((channels[0].length - most) / 2);
  const n = Math.floor((most - N) / HOP);
  const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)), re = new Float32Array(N), im = new Float32Array(N);
  const edges = [30, 150, 500, 2500, 11000].map((f) => Math.round(f * N / rate));
  const flux = edges.slice(1).map(() => new Float32Array(n)), before = new Float32Array(N / 2);
  let peak = 0;
  for (const c of channels) for (let i = 0; i < c.length; i += 16) peak = Math.max(peak, Math.abs(c[i]));
  if (peak < 1e-3) return null;
  const gain = 30 / peak / channels.length;
  let t0 = performance.now();
  for (let k = 0; k < n; k++) {
    const at = skip + k * HOP;
    re.fill(0); im.fill(0);
    for (const c of channels) for (let i = 0; i < N; i++) re[i] += c[at + i];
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
    const k = f.reduce((m, v) => Math.max(m, v), 0) > 0.5 ? [1.4, 1, 1, 0.8][b] / Math.sqrt(power / n) : 0;
    for (let i = 0; i < n; i++) env[i] += own[i] * k;
  });
  let mean = 0;
  for (const v of env) mean += v / n;
  for (let i = 0; i < n; i++) env[i] -= mean;
  // 2. after how long does it look like itself again?
  const far = Math.min(n - 2, Math.ceil(fps * 60 / 55 * 8)), same = new Float32Array(far + 2);
  for (let lag = 0; lag <= far; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
    same[lag] = s / (n - lag);
  }
  if (!(same[0] > 0)) return null;
  const like = (lag) => {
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
    const usual = Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.62) ** 2);
    if (!best || s * usual > best.score) best = { bpm, score: s * usual, sure: s };
  }
  if (!best || best.sure < 0.07) return null;
  // 3. the exact number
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
  }
  let { bpm } = top;
  const whole = duration * bpm / 60, bars = Math.round(whole / 4) * 4;
  if (duration < 40 && bars && Math.abs(whole - bars) / whole < 0.012) bpm = bars * 60 / duration;
  const near = Math.max(0.06, Math.min(0.45, 3 / secs));
  if (Math.abs(bpm - Math.round(bpm)) < near) bpm = Math.round(bpm);
  return +bpm.toFixed(2);
}

self.onmessage = (e) => {
  const { id, channels, sampleRate, duration } = e.data || {};
  findBpm(channels, sampleRate, duration).then(
    (bpm) => self.postMessage({ id, bpm }),
    () => self.postMessage({ id, bpm: null })
  );
};
