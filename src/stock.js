// ===== Raku's own drum sounds =====
// Made with math when the app starts, so there are no files and nothing to
// license. Each one returns [left, right] at 44.1 kHz.
(function () {
  'use strict';
  const SR = 44100, TAU = Math.PI * 2;
  // the same "random" noise every time, so a drum always sounds the same
  const noise = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2147483648 - 1; };
  // standard 2-pole filter
  function filter(type, f, q = 0.707) {
    const w = TAU * f / SR, c = Math.cos(w), a = Math.sin(w) / (2 * q), n = 1 + a;
    const [b0, b1, b2] = type === 'low' ? [(1 - c) / 2, 1 - c, (1 - c) / 2] : type === 'high' ? [(1 + c) / 2, -1 - c, (1 + c) / 2] : [a, 0, -a];
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return (x) => { const y = (b0 * x + b1 * x1 + b2 * x2 + 2 * c * y1 - (1 - a) * y2) / n; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
  }
  function make(seconds, peak, voice) {
    const n = Math.round(seconds * SR);
    const out = [voice(0), voice(1)].map((v) => Float32Array.from({ length: n }, (_, i) => v(i / SR)));
    let top = 0;
    for (const ch of out) for (const x of ch) top = Math.max(top, Math.abs(x));
    const fade = Math.round(0.012 * SR);
    for (const ch of out) for (let i = 0; i < n; i++) ch[i] *= (peak / top) * Math.min(1, (n - i) / fade);
    return out;
  }

  const swell = (t, ms) => Math.min(1, t / (ms / 1000)); // a soft start, so nothing ticks
  const SOUNDS = {
    // a round thump that drops from 165 to 50 Hz. No noise, barely any drive
    kick: () => make(0.42, 0.62, () => {
      let phase = 0;
      return (t) => {
        phase += (50 + 115 * Math.exp(-t / 0.022)) / SR;
        return Math.tanh(1.7 * Math.sin(TAU * phase) * Math.exp(-Math.max(0, t - 0.03) / 0.095)) * swell(t, 0.8);
      };
    }),
    // a short drum tone with soft, even rattle on top
    snare: () => make(0.26, 0.62, (side) => {
      const one = noise(21), two = noise(61 + side * 40), hi = filter('high', 900), lo = filter('low', 7500), lo2 = filter('low', 9500);
      let a = 0, b = 0;
      return (t) => {
        const drop = 1 + 0.25 * Math.exp(-t / 0.01);
        a += 192 * drop / SR; b += 286 * drop / SR;
        const tone = Math.sin(TAU * a) * Math.exp(-t / 0.05) + 0.35 * Math.sin(TAU * b) * Math.exp(-t / 0.03);
        const rattle = lo2(lo(hi(one() * 0.85 + two() * 0.3))) * (0.7 * Math.exp(-t / 0.055) + 0.3 * Math.exp(-t / 0.015));
        return (tone * 0.5 + rattle * 1.9) * swell(t, 0.7);
      };
    }),
    // three quick claps and a short, dry end
    clap: () => make(0.26, 0.56, (side) => {
      const one = noise(99), two = noise(156 + side * 57), mid = filter('band', 1250, 0.9), low = filter('high', 700), top = filter('low', 8000);
      return (t) => {
        let e = 0;
        for (const at of [0, 0.010, 0.020]) if (t >= at) e = Math.max(e, Math.exp(-(t - at) / 0.0045) * swell(t - at, 0.4));
        if (t >= 0.029) e = Math.max(e, 0.8 * Math.exp(-(t - 0.029) / 0.042) * swell(t - 0.029, 0.4));
        return top(low(mid(one() * 0.9 + two() * 0.3))) * e;
      };
    }),
    // bright, tight and short: smooth noise with a little metal in it. The metal
    // is built from pure tones, all below 15 kHz, so nothing whistles
    hat: () => make(0.085, 0.32, (side) => {
      const one = noise(5), two = noise(36 + side * 31), cut = filter('high', 7000), cut2 = filter('high', 6500), top = filter('low', 14000);
      const tones = [];
      for (const f of [205.3, 304.4, 369.6, 522.7, 540, 800]) for (let h = 1; h * f < 15000; h += 2) if (h * f > 6000) tones.push([TAU * f * h, h * f % 6.28]);
      return (t) => {
        let m = 0;
        for (const [w, p] of tones) m += Math.sin(w * t + p);
        return top(cut2(cut((one() * 0.85 + two() * 0.3) + m / Math.sqrt(tones.length) * 0.3))) * Math.exp(-t / 0.019) * swell(t, 0.5);
      };
    }),
  };

  // ---------- building blocks for the kits ----------
  const METAL = [205.3, 304.4, 369.6, 522.7, 540, 800];
  // the ringing part of cymbals: pure tones between two frequencies
  function metal(from, to = 15000, base = METAL) {
    const at = [];
    for (const f of base) for (let h = 1; h * f < to; h += 2) if (h * f > from) at.push(h * f);
    // each tone is a point going round a circle: turning it is far quicker than a sine per sample
    const n = at.length, k = 1 / Math.sqrt(n), x = new Float64Array(n), y = new Float64Array(n), c = new Float64Array(n), s = new Float64Array(n);
    at.forEach((f, i) => { const w = TAU * f / SR; y[i] = Math.sin(f % 6.28); x[i] = Math.cos(f % 6.28); c[i] = Math.cos(w); s[i] = Math.sin(w); });
    return () => {
      let m = 0;
      for (let i = 0; i < n; i++) { const a = x[i], b = y[i]; m += b; x[i] = a * c[i] - b * s[i]; y[i] = a * s[i] + b * c[i]; }
      return m * k;
    };
  }
  // the same noise on both sides with a little of its own, so it is wide but solid
  const wide = (seed, side) => { const a = noise(seed), b = noise(seed * 3 + 17 + side * 41); return () => a() * 0.85 + b() * 0.3; };
  // every voice: (settings) => (side) => (t) => sample
  const kick = ({ from = 160, to = 50, drop = 0.022, hold = 0.03, decay = 0.1, drive = 1.7, click = 0 }) => () => {
    let phase = 0; const n = noise(7), lo = filter('low', 3500), hi = filter('high', 900);
    return (t) => {
      phase += (to + (from - to) * Math.exp(-t / drop)) / SR;
      return (Math.tanh(drive * Math.sin(TAU * phase) * Math.exp(-Math.max(0, t - hold) / decay)) + (click ? click * hi(lo(n())) * Math.exp(-t / 0.004) : 0)) * swell(t, 0.8);
    };
  };
  const snare = ({ f = 190, f2 = f * 1.49, body = 0.05, tone = 0.5, decay = 0.055, rattle = 1.9, high = 900, low = 7500, snap = 0.3 }) => (side) => {
    const n = wide(21, side), hi = filter('high', high), lo = filter('low', low), lo2 = filter('low', low * 1.25);
    let a = 0, b = 0;
    return (t) => {
      const bend = 1 + 0.25 * Math.exp(-t / 0.01);
      a += f * bend / SR; b += f2 * bend / SR;
      const drum = Math.sin(TAU * a) * Math.exp(-t / body) + 0.35 * Math.sin(TAU * b) * Math.exp(-t / (body * 0.6));
      return (drum * tone + lo2(lo(hi(n()))) * rattle * ((1 - snap) * Math.exp(-t / decay) + snap * Math.exp(-t / 0.013))) * swell(t, 0.7);
    };
  };
  const clap = ({ at = [0, 0.010, 0.020], tail = 0.042, mid = 1250, q = 0.9, low = 8000, end = 0.8 }) => (side) => {
    const n = wide(99, side), band = filter('band', mid, q), hi = filter('high', mid * 0.55), top = filter('low', low), last = at[at.length - 1] + 0.009;
    return (t) => {
      let e = 0;
      for (const x of at) if (t >= x) e = Math.max(e, Math.exp(-(t - x) / 0.0045) * swell(t - x, 0.4));
      if (t >= last) e = Math.max(e, end * Math.exp(-(t - last) / tail) * swell(t - last, 0.4));
      return top(hi(band(n()))) * e;
    };
  };
  const hat = ({ decay = 0.019, high = 7000, low = 14000, ring = 0.3, hold = 0 }) => (side) => {
    const n = wide(5, side), a = filter('high', high), b = filter('high', high * 0.93), top = filter('low', low), m = metal(high * 0.85, Math.min(15000, low * 1.07));
    return (t) => top(b(a(n() + m() * ring))) * Math.exp(-Math.max(0, t - hold) / decay) * swell(t, 0.5);
  };
  const cymbal = ({ decay = 0.45, high = 3500, ring = 0.7, ping = 0, low = 13000 }) => (side) => {
    const n = wide(31, side), a = filter('high', high), top = filter('low', low), m = metal(high, 14000, [205.3, 263.1, 304.4, 369.6, 437.9, 522.7, 611.3, 800]);
    return (t) => {
      const e = 0.35 * Math.exp(-t / 0.035) + 0.65 * Math.exp(-t / decay);
      return (top(a(n() * (ping ? 0.35 : 1) + m() * ring)) * e + (ping ? ping * (Math.sin(TAU * 3120 * t) + 0.6 * Math.sin(TAU * 4710 * t)) * Math.exp(-t / 0.06) : 0)) * swell(t, 1.2);
    };
  };
  const tom = ({ f = 110, bend = 0.45, decay = 0.13, skin = 0.12 }) => (side) => {
    let a = 0; const n = wide(43, side), lo = filter('low', 2200);
    return (t) => {
      a += f * (1 + bend * Math.exp(-t / 0.028)) / SR;
      return (Math.tanh(1.3 * Math.sin(TAU * a) * Math.exp(-t / decay)) + 0.18 * Math.sin(TAU * a * 1.58) * Math.exp(-t / (decay * 0.4)) + skin * lo(n()) * Math.exp(-t / 0.016)) * swell(t, 1);
    };
  };
  const rim = ({ f = 480, f2 = 1720, decay = 0.012, tick = 0.35 }) => (side) => {
    const n = wide(77, side), band = filter('band', 2600, 0.8);
    return (t) => (Math.sin(TAU * f * t) * Math.exp(-t / (decay * 1.3)) * 0.7 + Math.sin(TAU * f2 * t) * Math.exp(-t / decay) + tick * band(n()) * Math.exp(-t / 0.006)) * swell(t, 0.5);
  };
  const bell = ({ f = 540, f2 = 800, decay = 0.09 }) => () => {
    const m = [f, f2].flatMap((x) => [1, 3, 5, 7].map((h) => [TAU * x * h, 1 / h])), band = filter('band', 1100, 0.8);
    return (t) => { let s = 0; for (const [w, k] of m) s += k * Math.sin(w * t); return band(s) * (0.4 * Math.exp(-t / 0.012) + 0.6 * Math.exp(-t / decay)) * swell(t, 0.6); };
  };
  const stick = ({ f = 2450, f2 = 0, decay = 0.02 }) => () => (t) => (Math.sin(TAU * f * t) + (f2 ? 0.5 * Math.sin(TAU * f2 * t) : 0)) * Math.exp(-t / decay) * swell(t, 0.6);
  const shake = ({ rise = 12, decay = 0.03, mid = 7200, low = 12000, jingle = 0 }) => (side) => {
    const n = wide(53, side), hi = filter('high', mid * 0.75), lo = filter('low', low), m = jingle ? metal(6500, 13500, [411.7, 497.3, 613.9, 733.1]) : null;
    return (t) => (lo(hi(n())) * Math.exp(-Math.max(0, t - rise / 1000) / decay) + (m ? jingle * m() * Math.exp(-t / (decay * 2)) : 0)) * swell(t, rise);
  };
  // long bass note with a short push at the front
  const bass = ({ f = 49, from = 130, decay = 0.42, drive = 1.4 }) => () => {
    let a = 0; const lo = filter('low', 1800);
    return (t) => { a += (f + (from - f) * Math.exp(-t / 0.014)) / SR; return lo(Math.tanh(drive * Math.sin(TAU * a) * Math.exp(-Math.max(0, t - 0.08) / decay))) * swell(t, 1); };
  };
  // darker and softer, like an old record
  const dusty = (voice, low = 4200) => (side) => { const v = voice(side), a = filter('low', low), b = filter('low', low * 1.3), c = filter('high', 45); return (t) => c(b(a(Math.tanh(v(t) * 1.15)))); };

  // ---------- the kits: [id, name, seconds, voice] ----------
  const KITS = [
    ['classic', 'Classic', [
      ['kick', 'Kick'], ['snare', 'Snare'], ['clap', 'Clap'], ['hat', 'Hi-Hat'],
      ['c.open', 'Open Hat', 0.5, hat({ decay: 0.085, hold: 0.03, high: 6200 })],
      ['c.rim', 'Rim', 0.1, rim({})],
      ['c.tomhi', 'High Tom', 0.6, tom({ f: 172, decay: 0.1 })],
      ['c.tommid', 'Mid Tom', 0.75, tom({ f: 124, decay: 0.12 })],
      ['c.tomlow', 'Low Tom', 0.9, tom({ f: 84, decay: 0.15 })],
      ['c.shaker', 'Shaker', 0.2, shake({})],
      ['c.tamb', 'Tambourine', 0.4, shake({ rise: 2, decay: 0.045, mid: 8000, low: 13000, jingle: 0.5 })],
      ['c.ride', 'Ride', 1.8, cymbal({ decay: 0.33, high: 4500, ring: 0.8, ping: 0.16 })],
      ['c.crash', 'Crash', 2.4, cymbal({ decay: 0.45, high: 2800, ring: 0.45 })],
    ]],
    ['808', '808', [
      ['8.kick', 'Long Kick', 1.6, kick({ from: 120, to: 48, drop: 0.012, hold: 0.05, decay: 0.27, drive: 1.15 })],
      ['8.kick2', 'Short Kick', 0.6, kick({ from: 130, to: 54, drop: 0.013, hold: 0.02, decay: 0.1, drive: 1.2 })],
      ['8.snare', 'Snare', 0.35, snare({ f: 178, f2: 331, body: 0.06, tone: 0.75, decay: 0.05, rattle: 1.3, high: 1400, low: 8500 })],
      ['8.clap', 'Clap', 0.45, clap({ mid: 1050, tail: 0.07, q: 1.1 })],
      ['8.hat', 'Hi-Hat', 0.12, hat({ decay: 0.017, ring: 0.9 })],
      ['8.open', 'Open Hat', 0.7, hat({ decay: 0.12, hold: 0.03, ring: 0.9, high: 6500 })],
      ['8.rim', 'Rim', 0.08, rim({ f: 455, f2: 1667, decay: 0.008, tick: 0.1 })],
      ['8.cowbell', 'Cowbell', 0.6, bell({})],
      ['8.clave', 'Clave', 0.16, stick({})],
      ['8.maracas', 'Maracas', 0.1, shake({ rise: 6, decay: 0.012, mid: 6500 })],
      ['8.congahi', 'High Conga', 0.5, tom({ f: 370, bend: 0.06, decay: 0.075, skin: 0 })],
      ['8.congamid', 'Mid Conga', 0.6, tom({ f: 250, bend: 0.06, decay: 0.09, skin: 0 })],
      ['8.congalow', 'Low Conga', 0.7, tom({ f: 165, bend: 0.06, decay: 0.11, skin: 0 })],
      ['8.cymbal', 'Cymbal', 2, cymbal({ decay: 0.38, high: 4200, ring: 1.3 })],
    ]],
    ['trap', 'Trap', [
      ['t.kick', 'Kick', 0.5, kick({ from: 210, to: 52, drop: 0.018, hold: 0.025, decay: 0.085, drive: 2.2, click: 0.25 })],
      ['t.kick2', 'Hard Kick', 0.5, kick({ from: 260, to: 56, drop: 0.02, hold: 0.045, decay: 0.07, drive: 3.6, click: 0.4 })],
      ['t.bass', '808 Bass', 2.4, bass({})],
      ['t.bass2', 'Dirty 808', 2.4, bass({ drive: 4.5, decay: 0.4 })],
      ['t.snare', 'Snare', 0.35, snare({ f: 215, body: 0.04, tone: 0.45, decay: 0.06, rattle: 2, high: 1300, low: 9500, snap: 0.45 })],
      ['t.snare2', 'Tight Snare', 0.2, snare({ f: 260, body: 0.028, tone: 0.5, decay: 0.028, rattle: 2, high: 1600, low: 10000, snap: 0.5 })],
      ['t.clap', 'Clap', 0.4, clap({ at: [0, 0.008, 0.017, 0.025], mid: 1500, tail: 0.055, low: 9500 })],
      ['t.snap', 'Snap', 0.2, clap({ at: [0, 0.006], mid: 2300, q: 1.8, tail: 0.02, end: 0.9, low: 9000 })],
      ['t.hat', 'Hi-Hat', 0.1, hat({ decay: 0.014, high: 8000 })],
      ['t.hat2', 'Tight Hat', 0.05, hat({ decay: 0.007, high: 8800, ring: 0.5 })],
      ['t.open', 'Open Hat', 0.6, hat({ decay: 0.1, hold: 0.04, high: 7200, ring: 0.5 })],
      ['t.rim', 'Rim', 0.1, rim({ f: 620, f2: 2100, decay: 0.009 })],
      ['t.perc', 'Perc', 0.3, tom({ f: 520, bend: 0.5, decay: 0.045, skin: 0.05 })],
      ['t.crash', 'Crash', 2.4, cymbal({ decay: 0.42, high: 3600, ring: 0.6 })],
    ]],
    ['house', 'House', [
      ['h.kick', 'Kick', 0.6, kick({ from: 230, to: 51, drop: 0.026, hold: 0.05, decay: 0.095, drive: 2.1, click: 0.3 })],
      ['h.kick2', 'Deep Kick', 0.8, kick({ from: 140, to: 44, drop: 0.03, hold: 0.05, decay: 0.14, drive: 1.5 })],
      ['h.snare', 'Snare', 0.4, snare({ f: 200, body: 0.05, tone: 0.55, decay: 0.075, rattle: 1.6, high: 1100, low: 8500 })],
      ['h.clap', 'Clap', 0.5, clap({ at: [0, 0.011, 0.021], mid: 1150, tail: 0.085, end: 0.7 })],
      ['h.hat', 'Hi-Hat', 0.12, hat({ decay: 0.02, high: 7600, ring: 0.6 })],
      ['h.open', 'Open Hat', 0.55, hat({ decay: 0.075, hold: 0.07, high: 6800, ring: 0.6 })],
      ['h.ride', 'Ride', 1.6, cymbal({ decay: 0.28, high: 5200, ring: 1, ping: 0.12 })],
      ['h.rim', 'Rim', 0.08, rim({ f: 540, f2: 1850, decay: 0.01, tick: 0.2 })],
      ['h.tomhi', 'High Tom', 0.5, tom({ f: 190, bend: 0.7, decay: 0.08, skin: 0.06 })],
      ['h.tomlow', 'Low Tom', 0.7, tom({ f: 98, bend: 0.7, decay: 0.12, skin: 0.06 })],
      ['h.shaker', 'Shaker', 0.16, shake({ rise: 16, decay: 0.022, mid: 8000 })],
      ['h.crash', 'Crash', 2.6, cymbal({ decay: 0.5, high: 3200, ring: 0.7 })],
    ]],
    ['lofi', 'Lo-Fi', [
      ['l.kick', 'Kick', 0.45, dusty(kick({ from: 150, to: 58, drop: 0.02, hold: 0.02, decay: 0.075, drive: 1.9, click: 0.15 }), 2600)],
      ['l.kick2', 'Soft Kick', 0.5, dusty(kick({ from: 110, to: 52, drop: 0.025, hold: 0.02, decay: 0.09, drive: 1.2 }), 1200)],
      ['l.snare', 'Snare', 0.3, dusty(snare({ f: 176, body: 0.055, tone: 0.6, decay: 0.05, rattle: 1.7, high: 700 }), 4800)],
      ['l.brush', 'Brush', 0.35, dusty(shake({ rise: 14, decay: 0.05, mid: 2200, low: 6000 }), 5500)],
      ['l.snap', 'Snap', 0.2, dusty(clap({ at: [0, 0.007], mid: 1900, q: 1.6, tail: 0.02, end: 0.8 }), 5000)],
      ['l.rim', 'Rim', 0.1, dusty(rim({ f: 420, f2: 1450, decay: 0.012 }), 4000)],
      ['l.hat', 'Hi-Hat', 0.1, dusty(hat({ decay: 0.016, high: 5200, low: 9000 }), 8000)],
      ['l.open', 'Open Hat', 0.45, dusty(hat({ decay: 0.07, hold: 0.02, high: 4800, low: 9000 }), 7500)],
      ['l.shaker', 'Shaker', 0.18, dusty(shake({ rise: 14, decay: 0.025, mid: 5200, low: 8500 }), 7000)],
      ['l.wood', 'Wood Block', 0.16, dusty(stick({ f: 830, f2: 1290, decay: 0.018 }), 5000)],
      ['l.ride', 'Ride', 1.3, dusty(cymbal({ decay: 0.24, high: 3800, ring: 0.8, ping: 0.2 }), 7000)],
    ]],
  ];
  // how high each one peaks, measured so that every kit sits at the same level
  const PEAK = {'c.open': 0.191, 'c.rim': 0.588, 'c.tomhi': 0.395, 'c.tommid': 0.396, 'c.tomlow': 0.41, 'c.shaker': 0.206, 'c.tamb': 0.19, 'c.ride': 0.232, 'c.crash': 0.278, '8.kick': 0.678, '8.kick2': 0.725, '8.snare': 0.663, '8.clap': 0.451, '8.hat': 0.322, '8.open': 0.232, '8.rim': 0.685, '8.cowbell': 0.435, '8.clave': 0.221, '8.maracas': 0.229, '8.congahi': 0.337, '8.congamid': 0.316, '8.congalow': 0.311, '8.cymbal': 0.298, 't.kick': 0.599, 't.kick2': 0.527, 't.bass': 0.557, 't.bass2': 0.406, 't.snare': 0.652, 't.snare2': 0.771, 't.clap': 0.432, 't.snap': 0.402, 't.hat': 0.301, 't.hat2': 0.415, 't.open': 0.194, 't.rim': 0.59, 't.perc': 0.327, 't.crash': 0.29, 'h.kick': 0.553, 'h.kick2': 0.589, 'h.snare': 0.624, 'h.clap': 0.488, 'h.hat': 0.28, 'h.open': 0.214, 'h.ride': 0.231, 'h.rim': 0.586, 'h.tomhi': 0.419, 'h.tomlow': 0.399, 'h.shaker': 0.197, 'h.crash': 0.311, 'l.kick': 0.826, 'l.kick2': 0.802, 'l.snare': 0.447, 'l.brush': 0.256, 'l.snap': 0.447, 'l.rim': 0.415, 'l.hat': 0.387, 'l.open': 0.211, 'l.shaker': 0.175, 'l.wood': 0.374, 'l.ride': 0.158};
  for (const [, , list] of KITS) for (const [id, , seconds, voice] of list) if (voice) SOUNDS[id] = () => make(seconds, PEAK[id] ?? 0.5, voice);
  const made = new Map();
  window.RakuStock = {
    kits: KITS.map(([id, name, list]) => ({ id: 'raku:' + id, name, sounds: list.map(([k, n]) => ({ id: 'stock:' + k, name: n })) })),
    has: (id) => SOUNDS[String(id).slice(6)] !== undefined && String(id).startsWith('stock:'),
    buffer(id) {
      if (!made.has(id)) {
        const [l, r] = SOUNDS[id.slice(6)]();
        const b = new AudioBuffer({ length: l.length, numberOfChannels: 2, sampleRate: SR });
        b.copyToChannel(l, 0); b.copyToChannel(r, 1);
        made.set(id, b);
      }
      return made.get(id);
    },
  };
})();
