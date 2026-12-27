// ===== LocalDAW audio engine v1 (Web Audio) =====
// The single module through which ALL audio flows. When the Rust engine lands,
// it replaces this module behind the same interface.
// Optimization rules: no allocations in the scheduling path, sorted event
// cursors per clip, static node graph, param updates instead of node churn.
(function () {
  'use strict';

  const LOOKAHEAD_S = 0.12; // schedule this far ahead of ctx.currentTime
  const TICK_MS = 25;       // scheduler cadence (4x finer than the horizon)

  let ctx = null;
  let master = null, masterAnalyser = null, scopeAnalyser = null;
  let tracks = [];          // runtime nodes per track: { gain, panner, analyser }
  let stateRef = null;
  let playing = false;
  let uiBeat = 0, uiTime = 0;   // position anchor: musical beat ↔ context time
  let schedUnwrapped = 0;       // scheduler pointer in unwrapped beats
  let timer = null;
  let spb = 0.5;                // seconds per beat
  let bpm = 120;
  let loopOn = false, loopStart = 0, loopLen = 0;
  let metronomeOn = false;
  let masterVol = 1;            // master fader, set from the mixer
  let voices = [];              // scheduled sources, trimmed every tick
  const meterBuf = new Uint8Array(256);
  let onEnded = null;

  // ---- fx bounce-and-play (fallback) ----
  // Normally plugin chains run live on the Rust render thread (see rt below).
  // Bounce mode is only used when the native engine is unavailable: the full
  // mix is rendered offline with the plugins baked in and played back as one
  // buffer through the live master gain (so the master fader + meters still
  // work). Edits invalidate the cache; the next play/seek re-renders.
  let fxMode = false;
  let fxSource = null;
  let fxBounceBuf = null;    // cached bounce buffer (null = needs render)
  let fxRenderSeq = 0;       // discards stale async renders
  let fxPending = false;     // a bounce render is in flight
  let fxPendingBeat = 0;     // where that bounce should start when it lands

  // ---- realtime native engine (WASAPI, main process) ----
  // When available, transport + mixing run in Rust; JS mirrors state over
  // IPC (graph JSON + per-clip PCM uploads + per-track plugin chains) and
  // reads position/meters back from a push stream. Bounce mode is now only
  // the fallback when the native engine is unavailable.
  const rt = { ok: false, alive: false, beat: 0, meters: [], fresh: false, shown: [], mic: [0, 0], scope: null, previewing: false, holdPreview: 0, fxIds: new Map() }; // fxIds: chain slot uid → engine instance id
  let pluginsOk = false; // native plugin host present? (without it, chains are silent)
  let rtProbe = false;
  const rtUploaded = new Set();

  let onFxError = null;
  let onInstrument = null; // (uid, result): an instrument of a pad has loaded, or not
  let onTick = null;   // called with every report from the native engine
  let over = null;     // while recording: { tracks, from } — what is already there falls silent
  let countEnd = 0;    // when the count-in is done and the song starts
  let hearMic = false; // "Hear yourself": armed tracks play the microphone
  let audioCfg = {};   // what was picked in Audio Control
  // the UI keeps each plugin's saved settings; it hands them over through these
  let fxHooks = { state: () => undefined, capture: async () => {} };
  function rtInit() {
    if (rtProbe || !window.localdaw || !window.localdaw.rtStatus) return;
    rtProbe = true;
    window.localdaw.vstAvailable?.().then((r) => { pluginsOk = !!(r && r.ok); }).catch(() => {});
    window.localdaw.rtStatus().then((s) => {
      rt.ok = !!(s && s.ok);
      if (!rt.ok) return;
      window.localdaw.onRtStatus((d) => {
        rt.alive = !!d.alive;
        (d.meters || []).forEach((v, i, all) => {
          if (rt.meters.length !== all.length) rt.meters = all.slice();
          else rt.meters[i] = Math.max(rt.meters[i], v);
        });
        rt.fresh = true;
        rt.mic = d.mic || [0, 0];
        if (d.scope !== undefined) rt.scope = d.scope;
        if (performance.now() > rt.holdPreview) rt.previewing = !!d.previewing;
        syncClock(d);
        if (d.ended && playing && !fxMode) { stopInternal(); if (onEnded) onEnded(); }
        if (onTick) onTick(d);
      });
      window.localdaw.audioSet(audioCfg); // the sound devices picked last time
      // the native engine starts blank — hand it the current transport settings
      window.localdaw.rtSetBpm(bpm);
      sendLoop();
      window.localdaw.rtSetMasterVolume(masterVol);
      window.localdaw.rtSetMetronome(metronomeOn);
      resetFx();
      rtSync();
    }).catch(() => {});
  }

  // Position arrives ~30 times a second; between those the clock runs on by
  // itself and is nudged gently, so the playhead glides instead of hopping.
  // Pads can play their pattern alone: then the engine loops just that, and the
  // song's own loop waits until it is over.
  let patt = null; // id of the pad whose pattern is playing by itself
  let later = 0;   // a start that waits until the last sound has faded
  const padById = (id) => stateRef?.tracks.find((t) => t.pad && t.pad.id === id)?.pad;
  const padBeats = (pad) => pad.bars * 4;
  function lap() {
    const p = patt && padById(patt);
    return p ? { on: true, start: 0, len: padBeats(p) } : { on: loopOn, start: loopStart, len: loopLen };
  }
  const sendLoop = () => { const l = lap(); window.localdaw.rtSetLoop(l.on, l.start, l.len); };

  // the tempo: the song's own, or while one pattern loops by itself just the BPM as set
  let still = null;
  const tempo = () => {
    if (!patt) return songTempo();
    if (still?.bpm !== bpm) still = { bpm, t: new Tempo(bpm) };
    return still.t;
  };
  // the beat `secs` seconds after `beat`, going around in the loop
  function later_(beat, secs) {
    const T = tempo(), l = lap(), end = l.start + l.len, at = T.beat(T.sec(beat) + secs);
    if (!l.on || !(l.len > 0) || beat >= end || at < end) return at;
    return T.beat(T.sec(l.start) + (T.sec(beat) + secs - T.sec(end)) % T.between(l.start, end));
  }
  const clock = { beat: 0, at: 0, hold: 0 };
  function setClock(beat, startsIn = 0) {
    clock.beat = beat;
    clock.at = performance.now() + startsIn;
    if (startsIn) clock.hold = clock.at + 150; // ignore reports from before the jump
  }
  function clockBeat() {
    const run = Math.max(0, performance.now() - clock.at) / 1000, l = lap(), end = l.start + l.len;
    const b = later_(clock.beat, run);
    if (l.on && clock.beat < end && b < clock.beat) setClock(b); // back at the start of the loop
    return b;
  }
  function syncClock(d) {
    if (!playing || !d.playing || performance.now() < clock.hold) return;
    const now = clockBeat(), off = d.beat - now, l = lap();
    if (l.on && Math.abs(off) > l.len / 2) return; // one side has wrapped already
    setClock(Math.abs(off) * 60 / tempo().bpm(now) > 0.12 ? d.beat : now + off * 0.1);
  }

  function rtActive() { return playing && rt.ok && rt.alive && !fxMode; }

  const genOf = (st, c) => c.gen || st.gen; // clips moved from another track keep their instrument
  const kitOf = (st, c) => (c.gen ? c.kit : st.kit);
  // a recording is sent once, whole; trims, fades and volume are just numbers
  function rtClipId(st, c) {
    return c.sample ? 's|' + soundOf(c)
      : ['g', genOf(st, c), kitOf(st, c) || '', c.seed || 1, c.len.toFixed(4), songTempo().flat ? songTempo().bpm(0).toFixed(2) : songTempo().id + '@' + c.start].join('|');
  }

  function rtInterleave(buf) {
    const l = buf.getChannelData(0);
    const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
    const out = new Float32Array(l.length * 2);
    for (let i = 0; i < l.length; i++) { out[i * 2] = l[i]; out[i * 2 + 1] = r[i]; }
    return out;
  }

  // synth clip → rendered offline once per (gen, seed, len, bpm), uploaded
  function renderSynthClipPcm(st, c) {
    const T = songTempo(), frames = Math.max(1, Math.ceil(T.between(c.start, c.start + c.len) * 44100));
    const ac = new OfflineAudioContext(2, frames, 44100);
    const noise = ac.createBuffer(1, 44100, 44100);
    const nd = noise.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    const dest = ac.createGain();
    dest.connect(ac.destination);
    for (const e of clipEvents(genOf(st, c), c, kitOf(st, c))) scheduleEventOffline(e, T.between(c.start, c.start + e.beat), dest, ac, noise);
    return ac.startRendering().then(rtInterleave);
  }

  // hand a recording or drum sound to the native engine, once
  function uploadSound(id) {
    const s = getSound(id), bid = 's|' + id;
    if (!s || rtUploaded.has(bid)) return;
    rtUploaded.add(bid);
    window.localdaw.rtSetBuffer(bid, rtInterleave(s.buffer));
  }
  function uploadRtBuffers() {
    if (!rt.ok || !stateRef) return;
    for (const st of stateRef.tracks) for (const c of st.pad?.chans || []) if (!c.plugin) uploadSound(c.sample);
    for (const st of stateRef.tracks) {
      for (const c of st.clips) {
        if (!c._evs) continue;
        const id = rtClipId(st, c);
        if (rtUploaded.has(id)) continue;
        if (c.sample && !samples.has(soundOf(c))) continue; // still loading, or being stretched
        rtUploaded.add(id);
        const p = c.sample ? Promise.resolve(rtInterleave(samples.get(soundOf(c)).buffer)) : renderSynthClipPcm(st, c);
        p.then((pcm) => window.localdaw.rtSetBuffer(id, pcm)).catch(() => rtUploaded.delete(id));
      }
    }
  }

  function rtSync() {
    if (!rt.ok || !stateRef) return;
    refreshEvents(); // keep _evs current before id computation
    rtSendGraph();
    uploadRtBuffers();
  }

  // enabled plugins of a chain (a track's fx list, or the master's)
  function activeChain(fx) {
    return (Array.isArray(fx) ? fx : []).filter((f) => f && f.path && f.enabled !== false);
  }
  // every chain slot gets its own id, so the same plugin can be used many
  // times with separate settings
  function slotUid(f) {
    if (!f.uid) f.uid = 'f' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return f.uid;
  }
  // forget running plugins that this project doesn't use, and load the rest
  // again with their saved settings (after opening / starting a project)
  function resetFx() {
    rt.fxIds.clear();
    const keep = [...stateRef.tracks.map((t) => t.fx), ...stateRef.tracks.map((t) => t.pad?.chans), stateRef.masterFx]
      .flatMap((fx) => (Array.isArray(fx) ? fx : [])).filter((f) => f && f.path).map(slotUid);
    window.localdaw?.rtFxRetain?.(keep);
  }
  // forget one slot's native instance id after it was unloaded, so the slot can
  // be reloaded later (e.g. undo brings the slot back) instead of staying silent
  function dropFx(uid) {
    rt.fxIds.delete(uid);
  }
  function graphChain(fx, rides) {
    return activeChain(fx).map((f) => ({
      auto_mix: rides?.get('mix:' + f.uid),
      id: rt.fxIds.get(slotUid(f)) || 0,
      bypass: !!f.bypass,
      mix: f.mix ?? 1,
      params: Array.isArray(f.params)
        ? f.params.map((v) => (typeof v === 'number' && isFinite(v) ? Math.max(0, Math.min(1, v)) : 0))
        : [],
    }));
  }

  // a drum sound plays on key 60; every key up or down is a semitone
  const pitchOf = (c) => (c.plugin ? 0 : Math.max(-24, Math.min(24, Math.round(c.pitch) || 0)));
  function padGraph(pad, rides) {
    const len = padBeats(pad);
    return {
      id: pad.id, len,
      chans: pad.chans.map((c) => ({
        id: c.id, plugin: !!c.plugin, inst: c.plugin ? rt.fxIds.get(c.uid) || 0 : 0, buffer: c.plugin ? '' : 's|' + c.sample,
        volume: c.vol ?? 1, pan: Math.max(-1, Math.min(1, (c.pan || 0) / 50)), muted: !!c.muted,
        auto_volume: rides?.get('cvol:' + c.id), auto_pan: rides?.get('cpan:' + c.id), auto_pitch: rides?.get('cpitch:' + c.id),
        notes: c.notes.filter((n) => n.t >= 0 && n.t < len).map((n) => [n.t, n.d, n.k + pitchOf(c), n.v]),
      })),
    };
  }

  // Graph JSON carries the fx chains: {id, bypass, params}. Plugin
  // instances load through the engine (loadFx is idempotent per slot); slots
  // referencing a not-yet-loaded id are skipped by the audio thread, and the
  // graph is re-sent the moment each instance lands.
  function rtSendGraph() {
    if (!rt.ok || !stateRef) return;
    const rides = patt ? new Map() : autoMap(); // automation belongs to the song, not to a pattern by itself
    const tracks = stateRef.tracks.map((st) => {
      return {
        volume: st.volume ?? 1,      // mixer fader
        level: st.level ?? 1,        // slider on the track card
        monitor: hearMic && !!st.armed,
        pan: Math.max(-1, Math.min(1, (st.pan || 0) / 50)),
        muted: !!st.muted,
        soloed: !!st.soloed,
        fx: graphChain(st.fx, rides),
        pad: st.pad ? padGraph(st.pad, rides) : undefined,
        auto_level: rides.get('level:' + st.cid), auto_volume: rides.get('vol:' + st.cid), auto_pan: rides.get('pan:' + st.cid),
      };
    });
    const clips = [];
    for (let ti = 0; ti < stateRef.tracks.length; ti++) {
      const st = stateRef.tracks[ti];
      if (patt) { // only this pattern, nothing else of the song
        if (st.pad?.id === patt) clips.push({ track: ti, start: 0, len: padBeats(st.pad), buffer: '', pad: true, phase: 0 });
        continue;
      }
      for (const c of st.clips) {
        if (c.pad) {
          if (!st.pad) continue;
          const from = over && over.tracks.has(st) ? over.from : Infinity;
          if (c.start < from) clips.push({ track: ti, start: c.start, len: Math.min(c.len, from - c.start), buffer: '', pad: true, phase: c.phase || 0 });
          continue;
        }
        if (!c._evs) continue;
        const cut = over && over.tracks.has(st) && c.start + c.len > over.from;
        if (cut && c.start >= over.from) continue;
        clips.push({
          track: ti, start: c.start, len: cut ? over.from - c.start : c.len, buffer: rtClipId(st, c),
          offset: c.sample ? Math.round((c.offsetSec || 0) * 44100) : 0,
          gain: c.gain ?? 1, fade_in: c.fadeIn || 0, fade_out: cut ? 0 : c.fadeOut || 0,
        });
      }
    }
    window.localdaw.rtSetGraph(JSON.stringify({ tracks, clips, total_beats: stateRef.totalBeats || 256, master_fx: graphChain(stateRef.masterFx, rides), auto_master: rides.get('master:'), auto_bpm: rides.get('bpm:') }));
    for (const fx of [...stateRef.tracks.map((t) => t.fx), stateRef.masterFx]) {
      for (const f of activeChain(fx)) {
        const uid = slotUid(f);
        if (rt.fxIds.has(uid)) continue;
        rt.fxIds.set(uid, 0); // pending
        window.localdaw.rtLoadFx(f.path, uid, fxHooks.state(uid)).then((r) => {
          if (r && r.ok) {
            if (!r.isEffect && onFxError) onFxError(f.name, "it's an instrument. Add it to a pad with + to play it");
            rt.fxIds.set(uid, r.id);
            rtSendGraph();
          } else {
            // keep the 0 so a broken plugin isn't re-tried on every sync
            console.warn('FX load failed: ' + f.name + ' (' + ((r && r.error) || 'unknown') + ')');
            if (onFxError) onFxError(f.name, (r && r.error) || 'could not load');
          }
        }).catch(() => rt.fxIds.delete(uid));
      }
    }
    // instruments on pads
    for (const st of stateRef.tracks) for (const c of st.pad?.chans || []) {
      if (!c.plugin || !c.path || rt.fxIds.has(c.uid)) continue;
      rt.fxIds.set(c.uid, 0); // pending
      window.localdaw.rtLoadFx(c.path, c.uid, fxHooks.state(c.uid), true).then((r) => {
        if (r && r.ok && !r.isEffect) { rt.fxIds.set(c.uid, r.id); rtSendGraph(); }
        onInstrument?.(c.uid, r || { ok: false, error: 'could not load' });
      }).catch(() => rt.fxIds.delete(c.uid));
    }
  }

  // ---- demo sound sources (procedural, zero assets) ----
  let noiseBuf = null; // 1s of white noise, shared by snare + hats

  // ---- imported audio samples ----
  const samples = new Map(); // id -> { buffer, duration, peaks }
  const sampleBytes = new Map(); // id -> byte size of decoded buffer
  const sampleOrder = []; // LRU: least-recently-used first, most-recently-used last
  let sampleSeq = 0;
  const MAX_SAMPLE_BYTES = 512 * 1024 * 1024; // cap decoded-sample memory (512 MB)
  function sampleTouch(id) {
    const i = sampleOrder.indexOf(id);
    if (i >= 0) sampleOrder.splice(i, 1);
    sampleOrder.push(id);
  }
  function sampleBytesOf(buffer) { return buffer.length * buffer.numberOfChannels * 4; }
  function evictSamples() {
    let total = 0;
    for (const id of samples.keys()) total += (sampleBytes.get(id) || 0);
    while (total > MAX_SAMPLE_BYTES && sampleOrder.length) {
      const id = sampleOrder.shift(); // least recently used
      if (samples.has(id)) {
        total -= (sampleBytes.get(id) || 0);
        samples.delete(id);
        sampleBytes.delete(id);
        if (rtUploaded.delete('s|' + id)) window.localdaw.rtSetBuffer?.('s|' + id, new Float32Array(0));
      }
    }
  }

  function addSample(arrayBuffer) {
    ensureCtx();
    return ctx.decodeAudioData(arrayBuffer).then((buffer) => {
      const id = 's' + (++sampleSeq) + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); // also different from the other person's
      samples.set(id, { buffer, duration: buffer.duration, peaks: computePeaks(buffer) });
      sampleBytes.set(id, sampleBytesOf(buffer));
      sampleTouch(id);
      evictSamples();
      return { id, duration: buffer.duration, sampleRate: buffer.sampleRate, channels: buffer.numberOfChannels };
    });
  }

  // re-attach a sample saved with the project, under its stable id
  function restoreSample(id, arrayBuffer) {
    ensureCtx();
    return ctx.decodeAudioData(arrayBuffer).then((buffer) => {
      samples.set(id, { buffer, duration: buffer.duration, peaks: computePeaks(buffer) });
      sampleBytes.set(id, sampleBytesOf(buffer));
      sampleTouch(id);
      evictSamples();
      return { id, duration: buffer.duration };
    });
  }

  // Waveform overview at several zoom levels (64, 256, 1024 … samples per
  // step), so any zoom draws quickly and still shows every peak.
  function computePeaks(buffer) {
    const chans = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const n = buffer.length, levels = [];
    let size = 64, count = Math.ceil(n / size);
    let min = new Float32Array(count), max = new Float32Array(count);
    for (const ch of chans) {
      for (let b = 0, i = 0; b < count; b++) {
        let lo = min[b], hi = max[b];
        for (const end = Math.min(n, i + size); i < end; i++) { const v = ch[i]; if (v < lo) lo = v; else if (v > hi) hi = v; }
        min[b] = lo; max[b] = hi;
      }
    }
    levels.push({ size, min, max });
    while (count > 1024) {
      const c2 = Math.ceil(count / 4), lo = new Float32Array(c2), hi = new Float32Array(c2);
      for (let b = 0; b < count; b++) { const k = b >> 2; if (min[b] < lo[k]) lo[k] = min[b]; if (max[b] > hi[k]) hi[k] = max[b]; }
      size *= 4; count = c2; min = lo; max = hi;
      levels.push({ size, min, max });
    }
    return {
      rate: buffer.sampleRate, length: n,
      // lowest and highest value between samples a and b → lo[at], hi[at]
      range(a, b, loOut, hiOut, at) {
        let lo = 0, hi = 0;
        if (b - a < 64) {
          lo = Infinity; hi = -Infinity;
          for (const ch of chans) {
            for (let i = Math.floor(a), e = Math.min(n - 1, Math.ceil(b)); i <= e; i++) { if (ch[i] < lo) lo = ch[i]; if (ch[i] > hi) hi = ch[i]; }
          }
          if (lo > hi) lo = hi = 0;
        } else {
          let l = levels[0];
          for (const x of levels) if (x.size <= b - a) l = x;
          for (let i = Math.floor(a / l.size), e = Math.min(l.min.length, Math.ceil(b / l.size)); i < e; i++) { if (l.min[i] < lo) lo = l.min[i]; if (l.max[i] > hi) hi = l.max[i]; }
        }
        loOut[at] = lo; hiOut[at] = hi;
      },
    };
  }

  // a sound by id; Raku's own drums are made the first time they are needed
  function getSound(id) {
    if (!samples.has(id) && window.RakuStock?.has(id)) {
      const buffer = window.RakuStock.buffer(id);
      samples.set(id, { buffer, duration: buffer.duration, peaks: computePeaks(buffer) });
      sampleBytes.set(id, sampleBytesOf(buffer));
    }
    sampleTouch(id);
    return samples.get(id);
  }
  // ---- stretched audio ----
  // clip.stretch = how much longer than the recording (0.25 to 4). The engine
  // makes such a copy once; it is kept beside the recording under its own name.
  const making = new Map(), failed = new Set(), copies = [];
  const copyBytes = new Map(); // id → byte size of each stretched copy
  const MAX_STRETCH_BYTES = 256 * 1024 * 1024; // cap total stretch-cache memory (256 MB)
  let onStretch = null; // true: started, false: done, null: the app has to be restarted first
  const soundOf = (c) => (c.stretch && c.stretch !== 1 ? c.sample + '~' + c.stretch : c.sample);
  function makeStretched(c) {
    const id = soundOf(c), from = samples.get(c.sample);
    if (id === c.sample || !from || samples.has(id) || making.has(id) || failed.has(id)) return;
    if (!window.localdaw?.rtStretch) { failed.add(id); onStretch?.(null); return; }
    const slow = setTimeout(() => onStretch?.(true), 500);
    making.set(id, (async () => {
      try {
        await null; // (so the list below knows about it first)
        const r = await window.localdaw.rtStretch(rtInterleave(from.buffer), Math.max(1, Math.round(from.buffer.length * c.stretch)));
        if (!r.ok) throw new Error(r.error);
        const n = r.audio.length / 2, buffer = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: from.buffer.sampleRate });
        const l = buffer.getChannelData(0), right = buffer.getChannelData(1);
        for (let i = 0; i < n; i++) { l[i] = r.audio[i * 2]; right[i] = r.audio[i * 2 + 1]; }
        samples.set(id, { buffer, duration: buffer.duration, peaks: null });
        sampleBytes.set(id, buffer.length * buffer.numberOfChannels * 4);
        sampleTouch(id);
        copyBytes.set(id, buffer.length * buffer.numberOfChannels * 4); // bytes for all channels
        copies.push(id);
        forgetCopies();
        evictSamples();
      } catch (e) { failed.add(id); console.warn('stretch', e); if (/No handler|not a function/.test(e.message)) onStretch?.(null); }
      making.delete(id);
      clearTimeout(slow);
      if (samples.has(id)) { if (performance.now() - t0 > 500) onStretch?.(false); rtSync(); }
    })());
    const t0 = performance.now();
  }
  // copies nobody uses anymore take up memory: keep the last few, for undo
  function forgetCopies() {
    const used = new Set(stateRef.tracks.flatMap((t) => t.clips).map(soundOf));
    const old = copies.filter((id) => !used.has(id));
    // keep the last 6 unused copies, for undo
    for (const id of old.slice(0, Math.max(0, old.length - 6))) dropCopy(id);
    // byte budget: evict oldest unused copies until under the cap
    let total = 0;
    for (const id of copies) total += (copyBytes.get(id) || 0);
    while (total > MAX_STRETCH_BYTES && old.length) {
      const id = old.shift();
      if (!used.has(id) && copies.includes(id)) { dropCopy(id); total -= (copyBytes.get(id) || 0); }
    }
  }
  function dropCopy(id) {
    const i = sampleOrder.indexOf(id);
    if (i >= 0) sampleOrder.splice(i, 1);
    copies.splice(copies.indexOf(id), 1);
    samples.delete(id);
    sampleBytes.delete(id);
    copyBytes.delete(id);
    if (rtUploaded.delete('s|' + id)) window.localdaw.rtSetBuffer('s|' + id, new Float32Array(0));
  }
  // drop one decoded sample from the engine's cache: the UI no longer needs it,
  // freeing its RAM right away instead of waiting for the 512 MB cap
  function dropSample(id) {
    if (!samples.has(id)) return;
    samples.delete(id);
    sampleBytes.delete(id);
    const i = sampleOrder.indexOf(id);
    if (i >= 0) sampleOrder.splice(i, 1);
    if (rtUploaded.delete('s|' + id)) window.localdaw.rtSetBuffer?.('s|' + id, new Float32Array(0));
  }
  // drop every decoded sample (switching to another project)
  function dropAllSamples() {
    for (const id of [...samples.keys()]) dropSample(id);
  }

  // play a pad or a piano key by hand
  function hit(pad, chan, key, vel, on) {
    if (!rt.ok) return;
    const c = padById(pad)?.chans.find((x) => x.id === chan);
    window.localdaw.rtPadHit(pad, chan, key + (c ? pitchOf(c) : 0), vel, on);
  }

  function getWave(id) {
    const s = samples.get(id);
    return s ? s.peaks : null;
  }
  function hasSample(id) {
    return samples.has(id);
  }

  function ensureCtx() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
    ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 44100 }); // same rate as the mixer: audio files are converted once, cleanly
    master = ctx.createGain();
    master.gain.value = masterVol;
    masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 256;
    scopeAnalyser = ctx.createAnalyser();
    scopeAnalyser.fftSize = 4096;
    master.connect(scopeAnalyser);
    master.connect(masterAnalyser);
    masterAnalyser.connect(ctx.destination);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }

  // ---- deterministic event generation for demo clips ----
  function lcg(seed) {
    let s = seed >>> 0;
    return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  }

  function clipEvents(gen, clip, kit) {
    const evs = [];
    const rnd = lcg(clip.seed || 1);
    const push = (beat, dur, type, freq, gain) => evs.push({ beat, dur, type, freq, gain });
    if (gen === 'drums') {
      for (let b = 0; b < clip.len; b += 0.5) {
        const inBar = b % 4;
        if (inBar % 1 === 0) push(b, 0.25, 'kick', 0, 0.9);           // 4-on-floor
        if (inBar === 1 || inBar === 3) push(b, 0.2, 'snare', 0, 0.7); // backbeat
        push(b, inBar === 3.5 ? 0.22 : 0.05, 'hat', 0, inBar % 0.5 === 0 ? 0.35 : 0.22);
      }
    } else if (gen === 'bass') {
      const roots = [55, 55, 65.41, 49]; // A1 A1 C2 G1
      for (let b = 0; b < clip.len; b += 0.5) {
        const bar = Math.floor(b / 4) % 4;
        if (rnd() < 0.2) continue;
        push(b, 0.45, 'bass', roots[bar] * (rnd() < 0.15 ? 2 : 1), 0.55);
      }
    } else if (gen === 'keys') {
      const chords = [[220, 261.63, 329.63], [174.61, 220, 261.63], [261.63, 329.63, 392], [196, 246.94, 293.66]];
      for (let bar = 0; bar < clip.len; bar += 4) {
        for (const f of chords[Math.floor(bar / 4) % 4]) push(bar, 3.6, 'keys', f, 0.14);
      }
    } else if (gen === 'lead') {
      const pent = [440, 523.25, 587.33, 659.25, 783.99];
      for (let b = 0; b < clip.len; b += 0.5) {
        if (rnd() < 0.45) continue;
        push(b, 0.4, 'lead', pent[Math.floor(rnd() * pent.length)], 0.3);
      }
    }
    if (kit) for (const e of evs) e.v = kit;
    evs.sort((a, b2) => a.beat - b2.beat);
    return evs;
  }

  function refreshEvents() {
    if (!stateRef) return;
    for (const st of stateRef.tracks) {
      for (const clip of st.clips) {
        if (clip.stretch) makeStretched(clip);
        // audio clips carry one event at beat 0; missing sample → silent skip
        clip._evs = clip.sample
          ? [{ beat: 0, dur: clip.len, type: 'sample', sampleId: soundOf(clip),
               gain: clip.gain ?? 1, offset: clip.offsetSec || 0,
               fadeIn: clip.fadeIn || 0, fadeOut: clip.fadeOut || 0 }]
          : (genOf(st, clip) ? clipEvents(genOf(st, clip), clip, kitOf(st, clip)) : null);
        clip._cur = 0;
      }
    }
  }

  // ---- graph ----
  function buildGraph() {
    ensureCtx();
    for (const t of tracks) { try { t.gain.disconnect(); t.panner.disconnect(); t.analyser.disconnect(); } catch (e) {} }
    tracks = stateRef.tracks.map(() => {
      const gain = ctx.createGain();
      const panner = ctx.createStereoPanner();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      gain.connect(panner); panner.connect(analyser); analyser.connect(master);
      return { gain, panner, analyser };
    });
    applyParams();
  }

  function applyParams() {
    if (!ctx || !stateRef) return;
    const anySolo = stateRef.tracks.some((t) => t.soloed);
    const now = ctx.currentTime;
    stateRef.tracks.forEach((st, i) => {
      const t = tracks[i]; if (!t) return;
      const audible = !st.muted && (!anySolo || st.soloed);
      t.gain.gain.setTargetAtTime(audible ? st.volume * (st.level ?? 1) : 0, now, 0.01);
      t.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, (st.pan || 0) / 50)), now, 0.01);
    });
  }

  // ---- voices ----
  function env(node, t, peak, dur, attack) {
    node.gain.setValueAtTime(0.0001, t);
    node.gain.exponentialRampToValueAtTime(peak, t + (attack || 0.004));
    node.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  }

  // per-generator sound variants (picked per track, stamped onto events as e.v)
  const DRUM_KITS = {
    classic:  { kickF: 150, kickEnd: 45, kickDecay: 0.28, snareF: 1800, hatF: 8000, hatGain: 1.0,  snareGain: 1.0,  kickGain: 1.0 },
    '808':    { kickF: 120, kickEnd: 38, kickDecay: 0.45, snareF: 900,  hatF: 6800, hatGain: 0.7,  snareGain: 0.8,  kickGain: 1.1 },
    lofi:     { kickF: 130, kickEnd: 42, kickDecay: 0.30, snareF: 1200, hatF: 5200, hatGain: 0.6,  snareGain: 0.85, kickGain: 0.95 },
    acoustic: { kickF: 160, kickEnd: 50, kickDecay: 0.22, snareF: 2100, hatF: 9000, hatGain: 1.1,  snareGain: 0.9,  kickGain: 0.9 },
  };

  // clip volume envelope: clip gain + linear fade in/out (sample clips)
  function applyClipEnv(g, t, durS, e) {
    const peak = e.gain ?? 1;
    const fi = Math.min(durS, e.secs ? e.secs.in : (e.fadeIn || 0) * spb);
    const fo = Math.min(durS - fi, e.secs ? e.secs.out : (e.fadeOut || 0) * spb);
    if (fi > 0 || fo > 0) {
      g.gain.setValueAtTime(fi > 0 ? 0 : peak, t);
      if (fi > 0) g.gain.linearRampToValueAtTime(peak, t + fi);
      if (fo > 0) {
        g.gain.setValueAtTime(peak, t + durS - fo);
        g.gain.linearRampToValueAtTime(0, t + durS);
      }
    } else {
      g.gain.value = peak;
    }
  }

  function playEvent(e, time, track) {
    let src, g, f;
    switch (e.type) {
      case 'kick': {
        const K = DRUM_KITS[e.v] || DRUM_KITS.classic;
        src = ctx.createOscillator(); g = ctx.createGain();
        src.frequency.setValueAtTime(K.kickF, time);
        src.frequency.exponentialRampToValueAtTime(K.kickEnd, time + 0.12);
        env(g, time, e.gain * K.kickGain, K.kickDecay);
        src.connect(g); g.connect(track.gain);
        break;
      }
      case 'snare': {
        const K = DRUM_KITS[e.v] || DRUM_KITS.classic;
        src = ctx.createBufferSource(); src.buffer = noiseBuf;
        f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = K.snareF; f.Q.value = 0.8;
        g = ctx.createGain(); env(g, time, e.gain * K.snareGain, 0.18);
        src.connect(f); f.connect(g); g.connect(track.gain);
        break;
      }
      case 'hat': {
        const K = DRUM_KITS[e.v] || DRUM_KITS.classic;
        src = ctx.createBufferSource(); src.buffer = noiseBuf;
        f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = K.hatF;
        g = ctx.createGain(); env(g, time, e.gain * K.hatGain, e.dur);
        src.connect(f); f.connect(g); g.connect(track.gain);
        break;
      }
      case 'bass':
        src = ctx.createOscillator();
        src.type = e.v === 'sub' ? 'sine' : e.v === 'square' ? 'square' : 'sawtooth';
        src.frequency.value = e.freq;
        f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = e.v === 'sub' ? 300 : 500;
        g = ctx.createGain(); env(g, time, e.gain, e.dur, 0.008);
        src.connect(f); f.connect(g); g.connect(track.gain);
        break;
      case 'keys':
        src = ctx.createOscillator();
        src.type = e.v === 'bright' ? 'square' : 'triangle';
        src.frequency.value = e.freq;
        g = ctx.createGain(); env(g, time, e.gain * (e.v === 'bright' ? 0.7 : 1), e.dur, 0.04);
        src.connect(g); g.connect(track.gain);
        src.start(time); src.stop(time + e.dur + 0.05);
        voices.push({ src, until: time + e.dur + 0.05 });
        return;
      case 'lead':
        src = ctx.createOscillator();
        src.type = e.v === 'soft' ? 'triangle' : 'square';
        src.frequency.value = e.freq;
        f = ctx.createBiquadFilter(); f.type = 'lowpass';
        f.frequency.value = e.v === 'soft' ? 1600 : 2600;
        g = ctx.createGain(); env(g, time, e.gain, e.dur, 0.01);
        src.connect(f); f.connect(g); g.connect(track.gain);
        break;
      case 'sample': {
        const s = samples.get(e.sampleId);
        if (!s) return;
        src = ctx.createBufferSource(); src.buffer = s.buffer;
        g = ctx.createGain();
        src.connect(g); g.connect(track.gain);
        const off = Math.min(e.offset || 0, Math.max(0, s.buffer.duration - 0.01));
        const durS = Math.min(s.buffer.duration - off, e.dur * spb) + 0.02;
        applyClipEnv(g, time, durS, e);
        src.start(time, off); src.stop(time + durS);
        voices.push({ src, until: time + durS });
        return;
      }
      default:
        return;
    }
    src.start(time); src.stop(time + e.dur + 0.08);
    voices.push({ src, until: time + e.dur + 0.08 });
  }

  function click(time, accent) {
    const src = ctx.createOscillator(); const g = ctx.createGain();
    src.frequency.value = accent ? 1568 : 1046;
    env(g, time, accent ? 0.4 : 0.25, 0.04);
    src.connect(g); g.connect(master);
    src.start(time); src.stop(time + 0.06);
    voices.push({ src, until: time + 0.06 });
  }

  // ---- scheduler ----
  // unwrapped beats map linearly to time; the UI wraps identically
  // (currentBeat applies the same firstEnd-offset modulo), so events and
  // playhead stay in sync across loop boundaries without special-casing
  function timeFor(ub) { return uiTime + (ub - uiBeat) * spb; }

  function schedulerTick() {
    const now = ctx.currentTime;
    // trim finished voices (swap-pop, no allocation)
    for (let i = voices.length - 1; i >= 0; i--) {
      if (voices[i].until < now) {
        voices[i] = voices[voices.length - 1];
        voices.pop();
      }
    }
    const horizon = schedUnwrapped + LOOKAHEAD_S / spb;
    const anySolo = stateRef.tracks.some((t) => t.soloed);

    for (let ti = 0; ti < stateRef.tracks.length; ti++) {
      const st = stateRef.tracks[ti];
      const rt = tracks[ti];
      if (!rt || st.muted || (anySolo && !st.soloed)) continue;
      for (const clip of st.clips) {
        const evs = clip._evs;
        if (!evs || !evs.length) continue;
        let i = clip._cur;
        while (i < evs.length && clip.start + evs[i].beat < schedUnwrapped) i++;
        clip._cur = i;
        for (; i < evs.length; i++) {
          const ub = clip.start + evs[i].beat;
          if (ub >= horizon) break;
          playEvent(evs[i], timeFor(ub), rt);
        }
      }
    }

    if (metronomeOn) {
      for (let b = Math.ceil(schedUnwrapped); b < horizon; b++) {
        if (b >= 0) click(timeFor(b), b % 4 === 0);
      }
    }

    schedUnwrapped = horizon;

    const totalBeats = stateRef.totalBeats || Infinity;
    if (!loopOn && schedUnwrapped >= totalBeats) {
      stopInternal();
      if (onEnded) onEnded();
    }
  }

  // ---- transport ----
  // true when any audible track (or the master) has an enabled plugin — only
  // matters when the native engine is down (then such a mix needs a bounce)
  function fxActive() {
    if (!pluginsOk) return false; // no plugin host — nothing to bounce through
    if (activeChain(stateRef.masterFx).length) return true;
    const anySolo = stateRef.tracks.some((t) => t.soloed);
    return stateRef.tracks.some((st) => !st.muted && (!anySolo || st.soloed) && activeChain(st.fx).length);
  }

  function playBounced(beat) {
    if (playing) stopInternal();
    fxMode = true;
    playing = true;
    fxPending = true;
    fxPendingBeat = beat;
    const seq = ++fxRenderSeq;
    Promise.resolve(fxBounceBuf || renderProject(null, { skipMaster: true }))
      .then((buf) => {
        fxBounceBuf = buf;
        if (!playing || seq !== fxRenderSeq) return; // stopped or superseded
        fxPending = false;
        startFxSource(buf, fxPendingBeat);
      })
      .catch(() => {
        if (seq === fxRenderSeq) { fxPending = false; fxMode = false; playing = false; }
      });
  }

  function startFxSource(buf, beat) {
    uiBeat = beat; uiTime = ctx.currentTime + 0.06; // same future-start as play()
    schedUnwrapped = beat;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (loopOn && loopLen > 0) {
      src.loop = true;
      src.loopStart = loopStart * spb;
      src.loopEnd = (loopStart + loopLen) * spb;
    }
    src.onended = () => {
      if (fxSource === src && !loopOn) { stopInternal(); if (onEnded) onEnded(); }
    };
    src.connect(master);
    src.start(uiTime, Math.max(0, beat * spb));
    fxSource = src;
    voices.push({ src, until: Infinity });
  }

  // countIn: this many clicks before the song starts
  function play(beat, countIn = 0) {
    ensureCtx();
    rtInit();
    if (rt.ok && rt.alive) {
      // native path — plugin chains are processed on the Rust render thread
      stopInternal();
      playing = true;
      const wait = countIn * 60 / songTempo().bpm(beat) * 1000;
      const go = () => { later = 0; sendLoop(); rtSync(); window.localdaw.rtPlay(beat, countIn); };
      if (patt) { // the pattern fades out first, then the song starts
        window.localdaw.rtStop();
        patt = null;
        setClock(beat, 100 + wait);
        later = setTimeout(go, 40);
      } else {
        setClock(beat, 60 + wait);
        go();
      }
      countEnd = wait ? clock.at : 0;
      return;
    }
    if (fxActive()) { playBounced(beat); return; } // native engine down — bounce fallback
    if (playing) stopInternal();
    uiBeat = beat; uiTime = ctx.currentTime + 0.06; // slight future start = jitter-free
    schedUnwrapped = beat;
    for (const st of stateRef.tracks) for (const c of st.clips) c._cur = 0;
    playing = true;
    timer = setInterval(schedulerTick, TICK_MS);
  }

  // loop one pad's pattern, without the rest of the song
  function playPattern(id) {
    ensureCtx();
    rtInit();
    if (!rt.ok || !rt.alive) return;
    window.localdaw.rtStop();
    stopInternal();
    playing = true;
    patt = id;
    setClock(0, 100);
    later = setTimeout(() => { later = 0; sendLoop(); rtSync(); window.localdaw.rtPlay(0); }, 40);
  }
  function stopPattern() {
    if (!patt) return;
    window.localdaw.rtStop();
    stopInternal();
    patt = null;
    // give the song back to the engine once the last sound has faded
    later = setTimeout(() => { later = 0; if (!playing) { sendLoop(); rtSendGraph(); } }, 60);
  }

  function stopInternal() {
    if (later) { clearTimeout(later); later = 0; }
    playing = false;
    fxMode = false;
    fxRenderSeq++; // discard any in-flight bounce render
    fxPending = false;
    fxSource = null;
    if (timer) { clearInterval(timer); timer = null; }
    for (const v of voices) { try { v.src.stop(0); } catch (e) {} }
    voices.length = 0;
  }
  function stop() {
    countEnd = 0;
    if (rtActive()) window.localdaw.rtStop();
    stopInternal();
  }

  function seek(beat) {
    if (performance.now() < countEnd) return; // the count-in belongs to one spot
    setClock(beat, 60);
    uiBeat = beat;
    schedUnwrapped = beat;
    for (const st of stateRef.tracks) for (const c of st.clips) c._cur = 0;
    if (fxMode && playing && ctx) {
      // bounce playback: kill the old source and restart at the new offset.
      // A stale bounce may still be mid-render — fxPendingBeat retargets it.
      if (fxSource) { try { fxSource.stop(0); } catch (e) {} fxSource = null; }
      voices.length = 0;
      if (fxPending) fxPendingBeat = beat;
      else if (fxBounceBuf) startFxSource(fxBounceBuf, beat);
      return;
    }
    if (rtActive()) { window.localdaw.rtSeek(beat); return; }
    if (playing && ctx) {
      // scrubbing mid-playback: already-scheduled voices (up to the lookahead
      // horizon + note tails) would keep ringing and double up with the new
      // position — kill them and re-anchor with the same slight future start
      // play() uses, so the next tick schedules from a clean base
      for (const v of voices) { try { v.src.stop(0); } catch (e) {} }
      voices.length = 0;
      uiTime = ctx.currentTime + 0.06;
    } else if (ctx) {
      uiTime = ctx.currentTime;
    }
  }

  function currentBeat() {
    if (rtActive()) return clockBeat();
    if (!playing || !ctx) return uiBeat;
    const pos = uiBeat + (ctx.currentTime - uiTime) / spb;
    const totalBeats = stateRef.totalBeats || Infinity;
    const firstEnd = loopStart + loopLen;
    if (!loopOn || pos < firstEnd) return Math.min(pos, totalBeats);
    return loopStart + ((pos - firstEnd) % loopLen);
  }

  function setBpm(b) {
    setClock(clockBeat()); // same beat, new speed from here
    if (playing && ctx && fxMode) {
      // tempo is baked into the bounce — re-render from the current spot
      const cur = currentBeat();
      stopInternal();
      spb = 60 / b; bpm = b;
      fxBounceBuf = null;
      playBounced(cur);
      return;
    }
    if (playing && ctx) { const cur = currentBeat(); spb = 60 / b; uiBeat = cur; uiTime = ctx.currentTime; schedUnwrapped = cur; }
    else spb = 60 / b;
    bpm = b;
    if (rt.ok) { window.localdaw.rtSetBpm(b); rtSync(); } // tempo-baked clip PCM re-uploads
  }

  function setLoop(on, range) {
    loopOn = on;
    if (range) { loopStart = range.start; loopLen = range.end - range.start; }
    if (fxMode && playing && fxSource) {
      // apply loop changes to the live bounce immediately
      if (loopOn && loopLen > 0) {
        fxSource.loop = true;
        fxSource.loopStart = loopStart * spb;
        fxSource.loopEnd = (loopStart + loopLen) * spb;
      } else {
        fxSource.loop = false;
      }
    }
    if (rt.ok && !patt) sendLoop();
  }

  function invalidateFxBounce() { fxBounceBuf = null; }

  function setMetronome(on) {
    metronomeOn = on;
    if (rt.ok) window.localdaw.rtSetMetronome(on);
  }

  // ---- metering ----
  function trackPeak(analyser) {
    analyser.getByteTimeDomainData(meterBuf);
    let peak = 0;
    for (let i = 0; i < meterBuf.length; i++) {
      const v = Math.abs(meterBuf[i] - 128) / 128;
      if (v > peak) peak = v;
    }
    return peak;
  }

  // loudest level since the last look: left, right of every track, master last
  function takeLevels() {
    if (rt.ok && rt.alive && !fxMode) {
      if (!rt.fresh) return rt.shown; // no news since the last frame
      rt.fresh = false;
      rt.shown = rt.meters.slice();
      rt.meters.fill(0);
      return rt.shown;
    }
    if (!ctx || !playing || !stateRef) return [];
    const m = trackPeak(masterAnalyser);
    return [...stateRef.tracks.flatMap((st, i) => {
      const v = tracks[i] ? trackPeak(tracks[i].analyser) : 0, p = (st.pan || 0) / 50;
      return [v * Math.min(1, 1 - p), v * Math.min(1, 1 + p)];
    }), m, m];
  }
  // the last moments of the master's sound, for the little display (null = silence)
  const scopeBuf = new Float32Array(4096);
  function getScope() {
    if (rt.ok && rt.alive && !fxMode) return rt.scope;
    if (!ctx || !playing) return null;
    scopeAnalyser.getFloatTimeDomainData(scopeBuf);
    return scopeBuf;
  }

  // ---- microphone ----
  function record(beat) { window.localdaw.rtRecord(beat); }
  // ends the take → a WAV file's bytes (24-bit, 44.1 kHz), or null if nothing came in
  async function recordStop(stereo) {
    const r = await window.localdaw.rtRecordStop();
    if (!r.ok || r.sound.length < 4410) return null;
    const ch = stereo ? 2 : 1, n = r.sound.length / 2;
    const ab = new ArrayBuffer(44 + n * ch * 3), v = new DataView(ab), out = new Uint8Array(ab);
    const str = (at, s) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
    str(0, 'RIFF'); v.setUint32(4, ab.byteLength - 8, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, 44100, true); v.setUint32(28, 44100 * ch * 3, true);
    v.setUint16(32, ch * 3, true); v.setUint16(34, 24, true); str(36, 'data'); v.setUint32(40, n * ch * 3, true);
    let at = 44;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < ch; c++) {
        const s = Math.round(Math.max(-1, Math.min(1, r.sound[i * 2 + c])) * 8388607);
        out[at++] = s & 255; out[at++] = (s >> 8) & 255; out[at++] = (s >> 16) & 255;
      }
    }
    return ab;
  }

  // ---- listening to one sound from the library ----
  let previewSrc = null;
  function preview(id) {
    if (previewSrc) { try { previewSrc.stop(); } catch (e) {} previewSrc = null; }
    const s = id && getSound(id);
    if (rt.ok && rt.alive) {
      const bid = 's|' + id;
      if (s && !rtUploaded.has(bid)) { rtUploaded.add(bid); window.localdaw.rtSetBuffer(bid, rtInterleave(s.buffer)); }
      window.localdaw.rtPreview(s ? bid : null);
      rt.previewing = !!s;
      rt.holdPreview = performance.now() + 200;
      return;
    }
    if (!s) return;
    ensureCtx();
    const src = ctx.createBufferSource();
    src.buffer = s.buffer; src.connect(ctx.destination);
    src.onended = () => { if (previewSrc === src) previewSrc = null; };
    src.start(); previewSrc = src;
  }

  function setMasterVolume(v) {
    masterVol = Math.max(0, Math.min(4, v));
    if (ctx) master.gain.setTargetAtTime(masterVol, ctx.currentTime, 0.01);
    if (rt.ok) window.localdaw.rtSetMasterVolume(masterVol);
  }

  // ---- offline export (faster than realtime, with progress) ----
  function scheduleEventOffline(e, t, dest, ac, noise) {
    let src, g, f;
    switch (e.type) {
      case 'kick': {
        const K = DRUM_KITS[e.v] || DRUM_KITS.classic;
        src = ac.createOscillator(); g = ac.createGain();
        src.frequency.setValueAtTime(K.kickF, t);
        src.frequency.exponentialRampToValueAtTime(K.kickEnd, t + 0.12);
        env(g, t, e.gain * K.kickGain, K.kickDecay);
        src.connect(g); g.connect(dest);
        break;
      }
      case 'snare': {
        const K = DRUM_KITS[e.v] || DRUM_KITS.classic;
        src = ac.createBufferSource(); src.buffer = noise;
        f = ac.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = K.snareF; f.Q.value = 0.8;
        g = ac.createGain(); env(g, t, e.gain * K.snareGain, 0.18);
        src.connect(f); f.connect(g); g.connect(dest);
        break;
      }
      case 'hat': {
        const K = DRUM_KITS[e.v] || DRUM_KITS.classic;
        src = ac.createBufferSource(); src.buffer = noise;
        f = ac.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = K.hatF;
        g = ac.createGain(); env(g, t, e.gain * K.hatGain, e.dur);
        src.connect(f); f.connect(g); g.connect(dest);
        break;
      }
      case 'bass':
        src = ac.createOscillator();
        src.type = e.v === 'sub' ? 'sine' : e.v === 'square' ? 'square' : 'sawtooth';
        src.frequency.value = e.freq;
        f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = e.v === 'sub' ? 300 : 500;
        g = ac.createGain(); env(g, t, e.gain, e.dur, 0.008);
        src.connect(f); f.connect(g); g.connect(dest);
        break;
      case 'keys':
        src = ac.createOscillator();
        src.type = e.v === 'bright' ? 'square' : 'triangle';
        src.frequency.value = e.freq;
        g = ac.createGain(); env(g, t, e.gain * (e.v === 'bright' ? 0.7 : 1), e.dur, 0.04);
        src.connect(g); g.connect(dest);
        break;
      case 'lead':
        src = ac.createOscillator();
        src.type = e.v === 'soft' ? 'triangle' : 'square';
        src.frequency.value = e.freq;
        f = ac.createBiquadFilter(); f.type = 'lowpass';
        f.frequency.value = e.v === 'soft' ? 1600 : 2600;
        g = ac.createGain(); env(g, t, e.gain, e.dur, 0.01);
        src.connect(f); f.connect(g); g.connect(dest);
        break;
      case 'sample': {
        const s = samples.get(e.sampleId);
        if (!s) return;
        src = ac.createBufferSource(); src.buffer = s.buffer;
        g = ac.createGain();
        src.connect(g); g.connect(dest);
        const off = Math.min(e.offset || 0, Math.max(0, s.buffer.duration - 0.01));
        const durS = Math.min(s.buffer.duration - off, e.secs ? e.secs.dur : e.dur * spb) + 0.02;
        applyClipEnv(g, t, durS, e);
        src.start(t, off); src.stop(t + durS);
        return;
      }
      default: return;
    }
    src.start(t); src.stop(t + e.dur + 0.08);
  }

  // run planar stereo audio through a plugin chain, in order. A plugin that
  // fails is skipped and the signal continues as it was.
  async function runChainOffline(chain, ch0, ch1, sRate, onProgress, rides) {
    const BLOCK = 65536;
    const frames = ch0.length;
    let cur0 = ch0, cur1 = ch1;
    for (let fi = 0; fi < chain.length; fi++) {
      const entry = chain[fi];
      let id = null;
      try {
        const r = await window.localdaw.fxOfflineLoad(entry.path, fxHooks.state(slotUid(entry)), entry.params);
        if (!r.ok) throw new Error(r.error || 'load failed');
        id = r.id;
        const out0 = new Float32Array(frames), out1 = new Float32Array(frames);
        const late = r.ahead || 0; // RakuTune: play a bit more through it and leave out the start, so it stays in time
        for (let off = 0; off < frames + late; off += BLOCK) {
          const n = Math.min(BLOCK, frames + late - off);
          const audio = new Float32Array(n * 2); // all of the left side, then all of the right
          audio.set(cur0.subarray(off, off + n), 0);
          audio.set(cur1.subarray(off, off + n), n);
          const pr = await window.localdaw.fxOfflineProcess(id, audio, bpm, entry.mix ?? 1, rides.get('mix:' + entry.uid)?.flat(), songTempo().curve.flat());
          if (!pr.ok) throw new Error(pr.error || 'process failed');
          const cut = Math.max(0, late - off);
          if (cut < n) {
            out0.set(pr.audio.subarray(cut, n), off + cut - late);
            out1.set(pr.audio.subarray(n + cut, n * 2), off + cut - late);
          }
          onProgress((fi + (off + n) / (frames + late)) / chain.length);
        }
        cur0 = out0; cur1 = out1;
      } catch (err) {
        console.warn('FX: ' + entry.name + ' failed (' + err.message + ') — using signal up to this point');
        if (onFxError) onFxError(entry.name, err.message);
      } finally {
        if (id !== null) window.localdaw.fxOfflineFree(id);
      }
    }
    return [cur0, cur1];
  }

  // where the last clip ends, rounded up to a full bar
  function contentBeats() {
    let end = 0;
    for (const t of stateRef?.tracks || []) for (const c of t.clips) end = Math.max(end, c.start + c.len);
    return Math.ceil(end / 4 - 1e-6) * 4;
  }

  // one pad track, played by the native engine from start to end
  async function renderPad(st, frames, onProgress, rides) {
    const buf = new AudioBuffer({ length: frames, numberOfChannels: 2, sampleRate: 44100 });
    for (const c of st.pad.chans) if (!c.plugin) uploadSound(c.sample);
    const plugins = {};
    for (const c of st.pad.chans) if (c.plugin && !c.muted) plugins[c.id] = [c.path, fxHooks.state(c.uid) || null];
    const clips = st.clips.filter((c) => c.pad).map((c) => ({ track: 0, start: c.start, len: c.len, buffer: '', pad: true, phase: c.phase || 0 }));
    const r = await window.localdaw.padExportOpen({ pad: padGraph(st.pad, rides), clips, bpm, tempo: songTempo().curve, plugins });
    if (!r.ok) throw new Error(r.error || 'a pad could not be rendered');
    try {
      for (let at = 0; at < frames;) {
        const n = Math.min(65536, frames - at);
        const part = await window.localdaw.padExportRead(r.id, n);
        if (!part.ok) throw new Error(part.error || 'a pad could not be rendered');
        buf.copyToChannel(part.audio.subarray(0, n), 0, at);
        buf.copyToChannel(part.audio.subarray(n, n * 2), 1, at);
        at += n;
        onProgress(at / frames);
      }
    } finally {
      window.localdaw.padExportClose(r.id);
    }
    return buf;
  }

  // lines are straight over the beats. While the tempo glides that is not quite
  // the same over seconds, so they go beat by beat
  function straight(curve) {
    if (songTempo().flat) return curve;
    return curve.flatMap(([t, v], i) => {
      const q = curve[i - 1], n = q ? Math.min(400, Math.ceil((t - q[0]) * 2)) : 0;
      return [...Array.from({ length: Math.max(0, n - 1) }, (_, k) => [q[0] + (t - q[0]) * (k + 1) / n, q[1] + (v - q[1]) * (k + 1) / n]), [t, v]];
    });
  }
  // when and how long an event of a clip is, in seconds
  function timed(e, clip) {
    if (e.type !== 'sample') return e;
    const T = songTempo(), end = clip.start + clip.len;
    return { ...e, secs: { dur: T.between(clip.start, end), in: T.between(clip.start, clip.start + (e.fadeIn || 0)), out: T.between(end - (e.fadeOut || 0), end) } };
  }
  // automation while exporting: the value at sample i, and a Web Audio knob that follows along
  function rideAt(curve) {
    const T = songTempo(), pts = straight(curve).map(([t, v]) => [T.sec(t) * 44100, v]);
    let k = 0;
    return (i) => {
      while (k < pts.length && pts[k][0] <= i) k++;
      const a = pts[k - 1], b = pts[k];
      return !a ? b[1] : !b ? a[1] : a[1] + (b[1] - a[1]) * (i - a[0]) / (b[0] - a[0]);
    };
  }
  function rideKnob(param, curve) {
    param.setValueAtTime(curve[0][1], 0);
    const T = songTempo();
    for (const [t, v] of straight(curve)) if (t > 0) param.linearRampToValueAtTime(v, T.sec(t));
  }

  async function renderProject(onProgress, opts) {
    refreshEvents();
    while (making.size) await Promise.all(making.values()); // stretched audio that isn't ready yet
    const rides = autoMap();
    if (typeof onProgress !== 'function') onProgress = () => {};
    // opts.skipMaster: don't bake the master fader into the render (bounce
    // playback routes through the live master gain so volume/meters stay live)
    const bakeMaster = !(opts && opts.skipMaster);
    const masterFac = bakeMaster ? (masterVol ?? 1) : 1;
    const sRate = 44100;
    const totalBeats = Math.max(1, contentBeats()); // up to the last clip, not all 1,000 bars
    const T = songTempo(), dur = T.sec(totalBeats) + 1.5; // tail for ringing notes
    const frames = Math.ceil(dur * sRate);

    // FX tracks: audible tracks with at least one enabled plugin. If the
    // native engine is unavailable we silently fall back to a dry render.
    const anySolo = stateRef.tracks.some((t) => t.soloed);
    const fxTracks = [];
    stateRef.tracks.forEach((st, ti) => {
      const audible = !st.muted && (!anySolo || st.soloed);
      const chain = activeChain(st.fx);
      if (audible && chain.length) fxTracks.push({ st, chain });
    });
    const masterChain = activeChain(stateRef.masterFx);
    const padTracks = stateRef.tracks.filter((st) => st.pad && !st.muted && (!anySolo || st.soloed) && st.clips.some((c) => c.pad) && st.pad.chans.some((c) => !c.muted && c.notes.length));
    let engineOk = false;
    if ((fxTracks.length || masterChain.length || padTracks.length) && window.localdaw && window.localdaw.vstAvailable) {
      try { engineOk = (await window.localdaw.vstAvailable()).ok; } catch (e) { /* dry fallback */ }
    }
    if (engineOk) await fxHooks.capture(); // knobs as they are right now
    // stage 0 — pads: the engine plays each one through, exactly as you heard it
    const padSound = new Map();
    if (engineOk && padTracks.length) {
      const tell = onProgress, share = 0.3;
      for (let i = 0; i < padTracks.length; i++) {
        padSound.set(padTracks[i], await renderPad(padTracks[i], frames, (p) => tell((i + p) / padTracks.length * share), rides));
      }
      onProgress = (p) => tell(share + p * (1 - share));
    }
    const playPad = (st, ctx2, dest) => {
      if (!padSound.has(st)) return;
      const src = ctx2.createBufferSource();
      src.buffer = padSound.get(st);
      src.connect(dest);
      src.start(0);
    };
    const hasFx = engineOk && fxTracks.length > 0;
    const hasMasterFx = engineOk && masterChain.length > 0;
    // master plugins sit before the master fader: mix at unity, fade afterwards
    const mFac = hasMasterFx ? 1 : masterFac;
    const masterSpan = hasMasterFx ? 0.1 : 0;
    const drySpan = hasFx ? 0.7 - masterSpan : 1 - masterSpan; // dry render takes 70% of the progress bar when FX follow

    // stage 1 — dry mix (fx tracks muted; they render wet separately below)
    const ac = new OfflineAudioContext(2, frames, sRate);
    const noise = ac.createBuffer(1, sRate, sRate);
    const nd = noise.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

    const mGain = ac.createGain(); mGain.gain.value = mFac;
    const rideMaster = bakeMaster && rides.get('master:');
    if (rideMaster && !hasMasterFx) rideKnob(mGain.gain, rideMaster);
    mGain.connect(ac.destination);
    const withFx = new Set(fxTracks.map((x) => x.st));
    const chains = stateRef.tracks.map((st) => {
      const gain = ac.createGain();
      gain.channelCount = 2; gain.channelCountMode = 'explicit'; // mono sounds pan and play as loud as in the app
      const audible = !st.muted && (!anySolo || st.soloed);
      const rVol = rides.get('vol:' + st.cid), rLevel = rides.get('level:' + st.cid), rPan = rides.get('pan:' + st.cid);
      gain.gain.value = (audible && !(hasFx && withFx.has(st))) ? (rVol ? 1 : st.volume) * (rLevel ? 1 : st.level ?? 1) : 0;
      const pan = ac.createStereoPanner();
      pan.pan.value = Math.max(-1, Math.min(1, (st.pan || 0) / 50));
      if (rPan) rideKnob(pan.pan, rPan);
      let last = gain;
      for (const c of [rVol, rLevel]) if (c) { const g = ac.createGain(); rideKnob(g.gain, c); last.connect(g); last = g; }
      last.connect(pan); pan.connect(mGain);
      return gain;
    });

    // schedule everything upfront — offline contexts don't need a lookahead loop
    for (let ti = 0; ti < stateRef.tracks.length; ti++) {
      const st = stateRef.tracks[ti];
      if (!(hasFx && withFx.has(st))) playPad(st, ac, chains[ti]);
      for (const clip of st.clips) {
        const evs = clip._evs || (genOf(st, clip) ? clipEvents(genOf(st, clip), clip, kitOf(st, clip)) : null);
        if (!evs) continue;
        for (const e of evs) {
          const ub = clip.start + e.beat;
          if (ub >= totalBeats) break;
          scheduleEventOffline(timed(e, clip), T.sec(ub), chains[ti], ac, noise);
        }
      }
    }

    // progress: suspend the render at ~40 points, report, resume
    const points = [];
    for (let t = 0.25; t < dur; t += dur / 40) points.push(Math.floor(t * sRate) / sRate);
    for (const pt of points) {
      ac.suspend(pt).then(() => { onProgress(Math.min(drySpan, (pt / dur) * drySpan)); ac.resume(); });
    }
    const buf = await ac.startRendering();
    if (!hasFx && !hasMasterFx) { onProgress(1); return buf; }

    // stage 2 — each fx track renders solo, then runs through its plugin chain,
    // then sums into the dry mix (same master factor as the dry path)
    const dry0 = buf.getChannelData(0), dry1 = buf.getChannelData(1);

    for (let x = 0; hasFx && x < fxTracks.length; x++) {
      const { st, chain } = fxTracks[x];
      const base = drySpan + (x / fxTracks.length) * 0.3;
      const frac = 0.3 / fxTracks.length;

      // solo render of this track
      const tac = new OfflineAudioContext(2, frames, sRate);
      const tnoise = tac.createBuffer(1, sRate, sRate);
      const tnd = tnoise.getChannelData(0);
      for (let i = 0; i < tnd.length; i++) tnd[i] = Math.random() * 2 - 1;
      const tg = tac.createGain(); tg.gain.value = st.level ?? 1;
      if (rides.has('level:' + st.cid)) rideKnob(tg.gain, rides.get('level:' + st.cid));
      tg.connect(tac.destination);
      playPad(st, tac, tg);
      for (const clip of st.clips) {
        const evs = clip._evs || (genOf(st, clip) ? clipEvents(genOf(st, clip), clip, kitOf(st, clip)) : null);
        if (!evs) continue;
        for (const e of evs) {
          const ub = clip.start + e.beat;
          if (ub >= totalBeats) break;
          scheduleEventOffline(timed(e, clip), T.sec(ub), tg, tac, tnoise);
        }
      }
      const tbuf = await tac.startRendering();
      const [cur0, cur1] = await runChainOffline(chain, tbuf.getChannelData(0), tbuf.getChannelData(1), sRate,
        (p) => onProgress(Math.min(1, base + p * frac)), rides);

      // pan and mixer fader come after the plugins, exactly as in playback
      const q = Math.PI / 2, gains = (p, v) => (p === 0 ? [v, 0, 0, v]
        : p < 0 ? [v, Math.cos((p + 1) * q) * v, 0, Math.sin((p + 1) * q) * v]
        : [Math.cos(p * q) * v, 0, Math.sin(p * q) * v, v]);
      const rVol = rides.get('vol:' + st.cid), rPan = rides.get('pan:' + st.cid), rMaster = !hasMasterFx && rideMaster;
      let [ll, rl, lr, rr] = gains(Math.max(-1, Math.min(1, (st.pan || 0) / 50)), st.volume * mFac);
      const vol = rVol ? rideAt(rVol) : () => st.volume, pan = rPan ? rideAt(rPan) : () => Math.max(-1, Math.min(1, (st.pan || 0) / 50)), mas = rMaster ? rideAt(rMaster) : () => mFac;
      const moves = rVol || rPan || rMaster;
      for (let i = 0; i < frames; i++) {
        if (moves && i % 16 === 0) [ll, rl, lr, rr] = gains(pan(i), vol(i) * mas(i));
        dry0[i] += cur0[i] * ll + cur1[i] * rl;
        dry1[i] += cur0[i] * lr + cur1[i] * rr;
      }
    }

    // stage 3 — master chain over the full mix, then the master fader
    if (hasMasterFx) {
      const [m0, m1] = await runChainOffline(masterChain, dry0, dry1, sRate,
        (p) => onProgress(Math.min(1, 1 - masterSpan + p * masterSpan)), rides);
      const fade = rideMaster ? rideAt(rideMaster) : () => masterFac;
      for (let i = 0; i < frames; i++) { const v = fade(i); dry0[i] = m0[i] * v; dry1[i] = m1[i] * v; }
    }

    onProgress(1);
    return buf;
  }

  // 16-bit stereo WAV encoder
  function encodeWav(buffer) {
    const nCh = buffer.numberOfChannels, sRate = buffer.sampleRate, n = buffer.length;
    const bytes = 44 + n * nCh * 2;
    const ab = new ArrayBuffer(bytes);
    const v = new DataView(ab);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, bytes - 8, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, nCh, true); v.setUint32(24, sRate, true);
    v.setUint32(28, sRate * nCh * 2, true); v.setUint16(32, nCh * 2, true);
    v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * nCh * 2, true);
    const chans = [];
    for (let c = 0; c < nCh; c++) chans.push(buffer.getChannelData(c));
    let off = 44;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < nCh; c++) {
        const s = Math.max(-1, Math.min(1, chans[c][i]));
        v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        off += 2;
      }
    }
    return ab;
  }

  // MP3 and M4A: their encoders are only loaded once you use them
  const loading = new Map();
  const need = (file) => {
    if (!loading.has(file)) loading.set(file, new Promise((done, fail) => {
      const s = document.createElement('script');
      s.src = 'vendor/' + file;
      s.onload = done;
      s.onerror = () => { loading.delete(file); s.remove(); fail(new Error(file + ' is missing')); };
      document.head.appendChild(s);
    }));
    return loading.get(file);
  };
  // FLAC: libflac needs its path shim first, then the WASM glue. Both loaded lazily.
  let flacLoading = null;
  function loadFlac() {
    if (!flacLoading) {
      flacLoading = need('flac-path.js').then(() => need('libflac.wasm.js'));
    }
    return flacLoading;
  }
  // left and right from one frame up to another, never louder than full
  const slice = (buffer, from, to) => [0, 1].map((c) => {
    const s = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)).slice(from, to);
    for (let i = 0; i < s.length; i++) if (s[i] > 1) s[i] = 1; else if (s[i] < -1) s[i] = -1;
    return s;
  });
  const MP3_KBPS = 320, M4A_KBPS = 256;
  async function encodeMp3(buffer, onProgress) {
    await need('mp3-encoder.js');
    const enc = await window.WasmMediaEncoder.createEncoder('audio/mpeg', 'vendor/mp3-encoder.wasm');
    enc.configure({ sampleRate: buffer.sampleRate, channels: 2, bitrate: MP3_KBPS, outputSampleRate: buffer.sampleRate });
    const parts = [], n = buffer.length;
    for (let i = 0; i < n; i += 65536) {
      parts.push(enc.encode(slice(buffer, i, Math.min(n, i + 65536))).slice());
      onProgress?.(Math.min(1, (i + 65536) / n));
      await new Promise((r) => setTimeout(r, 0)); // the window stays awake
    }
    parts.push(enc.finalize().slice());
    return new Blob(parts).arrayBuffer();
  }
  async function encodeM4a(buffer, onProgress) {
    await need('mediabunny.js');
    window[Symbol.for('@mediabunny/aac-encoder:workerUrl')] = 'vendor/aac-encoder.worker.js';
    await need('aac-encoder.js');
    const M = window.Mediabunny;
    if (!encodeM4a.ready) { window.MediabunnyAacEncoder.registerAacEncoder(); encodeM4a.ready = true; }
    const out = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new M.BufferTarget() });
    const src = new M.AudioSampleSource({ codec: 'aac', bitrate: M4A_KBPS * 1000 });
    out.addAudioTrack(src);
    await out.start();
    const n = buffer.length, rate = buffer.sampleRate;
    for (let i = 0; i < n; i += 44100) {
      const end = Math.min(n, i + 44100), [l, r] = slice(buffer, i, end), data = new Float32Array((end - i) * 2);
      data.set(l); data.set(r, end - i);
      const part = new M.AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: rate, timestamp: i / rate });
      await src.add(part);
      part.close();
      onProgress?.(end / n);
    }
    await out.finalize();
    return out.target.buffer;
  }

  // FLAC encoder via vendored libflac (WASM). Bit-perfect, ~half the WAV size.
  // Chunked with setTimeout yields so the UI stays responsive + progress works.
  // The WASM encoder is loaded lazily on first FLAC export (see loadFlac).
  async function encodeFlac(buffer, onProgress) {
    await loadFlac();
    if (typeof Flac === 'undefined' || !Flac.isReady()) {
      throw new Error('FLAC encoder not ready');
    }
    return new Promise((resolve, reject) => {
    const nCh = buffer.numberOfChannels, sRate = buffer.sampleRate, n = buffer.length;
      const chans = [];
      for (let c = 0; c < nCh; c++) chans.push(buffer.getChannelData(c));
      const enc = Flac.create_libflac_encoder(sRate, nCh, 16, 5, n, 1, 0);
      if (!enc) { reject(new Error('FLAC encoder create failed')); return; }
      const chunks = [];
      const status = Flac.init_encoder_stream(enc, (data) => chunks.push(data));
      if (status !== 0) { reject(new Error('FLAC init failed (' + status + ')')); return; }

      const FR = 32768; // frames per yield chunk
      const inter = new Int32Array(FR * nCh);
      let i = 0;
      function step() {
        const end = Math.min(n, i + FR);
        let k = 0;
        for (let s = i; s < end; s++) {
          for (let c = 0; c < nCh; c++) {
            const v = chans[c][s];
            inter[k++] = v < 0 ? v * 0x8000 : v * 0x7FFF;
          }
        }
        const frames = end - i;
        const ok = Flac.FLAC__stream_encoder_process_interleaved(
          enc, frames === FR ? inter : inter.subarray(0, frames * nCh), frames);
        if (!ok) { Flac.FLAC__stream_encoder_finish(enc); reject(new Error('FLAC encode failed')); return; }
        i = end;
        if (onProgress) onProgress(i / n);
        if (i < n) { setTimeout(step, 0); return; }
        const fin = Flac.FLAC__stream_encoder_finish(enc);
        if (!fin) { reject(new Error('FLAC finish failed')); return; }
        let total = 0;
        for (const c of chunks) total += c.length;
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { out.set(c, off); off += c.length; }
        resolve(out.buffer);
      }
      setTimeout(step, 0);
    });
  }

  // ---- public API ----
  window.LocalDAWEngine = {
    init(state) { stateRef = state; stateRef.totalBeats = state.totalBeats || 256; buildGraph(); refreshEvents(); rtInit(); rtSync(); },
    syncAll(state) { stateRef = state; buildGraph(); refreshEvents(); applyParams(); rtSync(); },
    refreshEvents() { refreshEvents(); rtSync(); },
    setTrackParams() { applyParams(); rtSendGraph(); }, // volume, pan, plugins — clips are untouched
    resetFx,
    hit, playPattern, stopPattern,
    patternResized() { if (patt && playing) sendLoop(); },
    set onInstrument(fn) { onInstrument = fn; },
    set onStretch(fn) { onStretch = fn; },
    set fxHooks(h) { fxHooks = h; },
    recordOver(tracks, from) { over = tracks ? { tracks: new Set(tracks), from } : null; },
    countEnd: () => countEnd,
    later: later_,
    soundBuffer: (id) => getSound(id)?.buffer,
    record, recordStop, preview, getScope,
    micLevel: () => rt.mic,
    mic: (on) => { if (!on) rt.mic = [0, 0]; window.localdaw.rtMic?.(on); },
    previewing: () => (rt.ok && rt.alive ? rt.previewing : !!previewSrc),
    ready: () => rt.ok && rt.alive,
    hear(on) { hearMic = on; rtSendGraph(); },
    setAudio(cfg) { audioCfg = cfg; if (rt.ok) window.localdaw.audioSet(cfg); },
    set onTick(fn) { onTick = fn; },
    play, stop, seek, currentBeat, setBpm, setLoop, setMetronome, takeLevels,
    renderProject, encodeWav, encodeFlac, encodeMp3, encodeM4a,
    invalidateFx: invalidateFxBounce,
    addSample, restoreSample, dropSample, dropAllSamples, dropFx, hasSample, getWave, contentBeats, setMasterVolume,
    sampleStats: () => {
      let bytes = 0;
      for (const id of samples.keys()) bytes += (sampleBytes.get(id) || 0);
      let copyBytesTotal = 0;
      for (const id of copies) copyBytesTotal += (copyBytes.get(id) || 0);
      return { samples: samples.size, sampleBytes: bytes, stretched: copies.size, stretchedBytes: copyBytesTotal, cap: MAX_SAMPLE_BYTES };
    },
    set onEnded(fn) { onEnded = fn; },
    set onFxError(fn) { onFxError = fn; },
    pluginsReady: () => (window.localdaw?.vstAvailable ? window.localdaw.vstAvailable().then((r) => !!r.ok) : Promise.resolve(false)),
  };
})();
