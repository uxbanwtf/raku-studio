// ===== Collaborate: two people in one project =====
// net.js is the line between the computers, sync.js keeps both copies the same,
// and this file ties them to the app: the pop-up, the purple outline, the other
// person's mouse, sounds that travel along, and recording side by side.
//
// Shared: everything that is saved in the project, and play, stop, jumps and the
// loop, so you both hear the song at the same spot (each computer plays its own copy).
// Your own: metronome, zoom, solo, the record dots, a pad's pattern.
(function () {
  'use strict';
  const { Line, newCode, readCode } = window.RakuNet;
  const { Peer } = window.RakuSync;
  const VERSION = 5; // goes up when the two sides could no longer understand each other
  const THEIR_MOUSE = '<svg width="17" height="21" viewBox="0 0 17 21"><path d="M1.5 1.5v15.2l4.1-3.8 2.7 6.2 2.9-1.3-2.7-6 5.6-.4z" fill="#7f5af6" stroke="#150b33" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  const WHY = {
    nobody: 'Nobody is hosting with that code. Check the code, and make sure their Raku is still open.',
    full: 'There are already 2 people in that project.',
    offline: 'Raku can’t get online. Check your internet, or whether a firewall blocks it.',
    blocked: 'Found them, but your two networks won’t let you connect. Try another network on one side, like a phone hotspot.',
    version: 'You both need the same version of Raku.',
  };

  let line = null, peer = null;   // the connection, and the syncing on top of it
  let role = null;                // 'host' | 'guest' | null
  let code = '';
  let phase = '';                 // host: waiting | together | lost. guest: joining | opening | together | lost
  let own = null;                 // guest: their own project, back when they leave
  let inbox = [], draining = false, holds = 0, down = false;
  let them = { armed: [], rec: null }, told = '', thereAt = null; // the other person: record dots, take, mouse
  let timer = null, lastCheck = 0, lastWant = 0, joinError = '';
  const log = [];                 // everything they changed, so undo only takes back your own changes
  const shared = new Map();       // plugin settings as both know them: slot → text
  const knownSlots = new Set(), myPlugins = new Set(), missing = new Set();
  const editors = new Map();      // plugin windows that are open here → settings as last seen
  const infos = new Map();        // names of sounds that are still on their way
  const coming = new Map();       // sound id → how much of it is here (0..1)
  const nowhere = new Set();      // sounds the other person doesn't have either
  const together = () => phase === 'together';

  // ---------- the project, the way sync.js wants to see it ----------
  const slots = () => allSlots();
  const doc = {
    get tracks() { return state.tracks; },
    get masterFx() { return state.masterFx; },
    get library() { return state.library; },
    get name() { return state.projectName; }, set name(v) { state.projectName = v; },
    get bpm() { return state.bpm; }, set bpm(v) { state.bpm = v; },
    get master() { return state.masterVolume; }, set master(v) { state.masterVolume = v; },
    fxStates: shared,
    sound: (id) => sampleStore.get(id) || infos.get(id),
    learn: (id, s) => infos.set(id, { name: String(s.name ?? infos.get(id)?.name ?? 'Audio').slice(0, 200), ext: /^[a-z0-9]{1,8}$/i.test(s.ext || '') ? s.ext : infos.get(id)?.ext || 'wav' }),
    isInstrument: (uid) => state.tracks.some((t) => t.pad?.chans.some((c) => c.uid === uid)),
    plugin: pluginHere,
  };
  // A plugin they added: find the same one on this computer. Only plugins from
  // your own list are ever loaded, never just any file they name.
  function pluginHere(slot, path) {
    const file = (p) => p.split(/[\\/]/).pop().toLowerCase(), list = savedPlugins();
    const same = STOCK_PLUGINS.some((p) => p.path === path) ? path : [...myPlugins].find((p) => p.toLowerCase() === path.toLowerCase()) || list.find((p) => p.path.toLowerCase() === path.toLowerCase())?.path
      || list.find((p) => file(p.path) === file(path))?.path;
    slot.path = same || '';
    if (same === path) delete slot.rpath; else slot.rpath = path;
    if (!same && path) missing.add(slot);
  }
  // before every comparison: new slots bring their settings along
  function noteSlots() {
    for (const f of slots()) {
      if (f.path && !f.rpath) myPlugins.add(f.path);
      if (knownSlots.has(f.uid)) continue;
      knownSlots.add(f.uid);
      if (fxStates.has(f.uid) && !shared.has(f.uid)) shared.set(f.uid, fxStates.get(f.uid));
    }
  }
  const flush = () => { noteSlots(); peer.flush(); };

  // ---------- not while your hands are on something ----------
  // Changes from the other side wait until you let go of the mouse, so nothing
  // moves away under it. Your own changes go out all the time.
  addEventListener('pointerdown', () => { down = true; }, true);
  for (const e of ['pointerup', 'pointercancel']) addEventListener(e, () => { down = false; }, true);
  addEventListener('blur', () => { down = false; });
  addEventListener('pointermove', (e) => { if (!e.buttons) down = false; }, true);
  const busy = () => down || holds > 0 || !!drag || !!stroke || !!document.querySelector('.track-name input, .strip-label input, #project-title input, .type-box:not(.closing), .export-bar');

  // ---------- their changes are in: show them ----------
  function applied(did) {
    if (role === 'host') { markDirty(); if (dropOrphans()) did.home = true; } // what they did has to be saved too
    const listChanged = did.home || did.clipList;
    if (listChanged) closePopup(); // an open menu may point at something that moved
    if (did.p) {
      if ('bpm' in did.p) {
        engine.setBpm(state.bpm);
        if (document.activeElement !== $('bpm-input')) showBpm();
        updateTimeDisplay(); renderRuler(); invalidate();
      }
      if ('master' in did.p) { engine.setMasterVolume(state.masterVolume); renderMasterStrip(); }
      if ('name' in did.p) renderProjectTitle();
    }
    for (const uid of did.gone) { window.localdaw.rtFxEditorClose(uid); editors.delete(uid); knownSlots.delete(uid); }
    for (const uid of did.states) {
      const s = shared.get(uid), slot = slots().find((f) => f.uid === uid);
      if (!s || !slot) continue;
      fxStates.set(uid, s);
      delete slot.params;
      if (!slot.path || !did.old?.has(uid)) continue; // the engine loads new ones with these settings
      window.localdaw.rtLoadFx(slot.path, uid, s, !!slot.plugin)
        .then(() => editors.has(uid) && window.localdaw.rtFxState(uid)).then((r) => { if (r?.ok && editors.has(uid)) editors.set(uid, r.state); }).catch(() => {});
    }
    const pads = [...did.chans].filter((t) => t.pad);
    for (const t of pads) padRevs.set(t.pad.id, (padRevs.get(t.pad.id) || 0) + 1);

    if (did.home || did.look) {
      renderTrackHeaders(); renderTimeline(); renderMixer();
      engine.syncAll(state);
    } else {
      if (did.clipList || did.sounds) renderTimeline();
      else if (did.clips.size) {
        for (const v of view.clips) if (did.clips.has(v.clip)) { v.el.style.left = share(v.clip.start); v.el.style.width = share(v.clip.len); }
        invalidate();
      }
      if (did.fx) renderMixer(); else if (did.mix) showMix();
      if (did.clipList || did.clips.size || pads.length || did.fx) engine.refreshEvents();
      if (did.mix) engine.setTrackParams();
      if (pads.length) invalidate();
    }
    if (chainWin) {
      const t = chainWin.target;
      if (t.type === 'track') t.idx = state.tracks.indexOf(t.track);
      if (t.type === 'track' && t.idx < 0) closeChain(); else if (did.fx) renderChainList();
    }
    if (padWin && (did.home || did.look || pads.some((t) => t.pad.id === padWin.id))) keepScroll(refreshPad);
    if (did.sounds) refreshLibrary();
    if (chainWin && did.home && !did.fx) renderChainList(); // its dials may be automated now
    paintRides(); invalidate(); updateTimeDisplay();
    updateStats();
    if (missing.size) {
      const names = [...new Set([...missing].map((f) => f.name))].join(', ');
      missing.clear();
      flashStatus(`${names} isn’t on this computer, so you won’t hear it here`);
    }
  }
  // faders and buttons move in place, so a button you are about to click stays
  function showMix() {
    const strips = document.querySelectorAll('#mixer-channels .strip:not(.empty)'), cards = document.querySelectorAll('#track-headers .track-header:not(.empty)');
    state.tracks.forEach((t, i) => {
      const s = strips[i], c = cards[i];
      if (s) { s.querySelector('.fader-thumb').style.bottom = volToPos(t.volume) * 100 + '%'; s.querySelector('.pan-thumb').style.left = 50 + (t.pan || 0) + '%'; }
      c?.querySelector('.mini-slider.vol')?.style.setProperty('--pos', volToPos(t.level ?? 1) * 100 + '%');
    });
    syncTrackUi();
  }
  function keepScroll(fn) {
    const r = padWin.el.querySelector('.roll'), at = r && [r.scrollLeft, r.scrollTop];
    fn();
    const now = at && padWin?.el.querySelector('.roll');
    if (now) [now.scrollLeft, now.scrollTop] = at;
  }
  // what you had selected stays selected, wherever it is now
  function take(m) {
    const track = state.tracks[state.selectedTrack], sel = state.selectedClip, clip = sel && state.tracks[sel.t]?.clips[sel.c];
    const old = new Set(slots().map((f) => f.uid)), before = peer.applied;
    peer.applied = (did) => {
      did.old = old;
      const i = state.tracks.indexOf(track);
      state.selectedTrack = i >= 0 ? i : Math.max(0, Math.min(state.selectedTrack, state.tracks.length - 1));
      const t = clip ? state.tracks.findIndex((x) => x.clips.includes(clip)) : -1;
      state.selectedClip = t >= 0 ? { t, c: state.tracks[t].clips.indexOf(clip) } : null;
      for (const s of recSession?.targets || []) if (!s.gone && !state.tracks.includes(s.track)) leaveTake(s.track, true);
      applied(did);
    };
    noteSlots();
    try { peer.receive(m); } finally { peer.applied = before; }
  }

  // ---------- messages ----------
  async function drain() {
    if (draining || !peer) return;
    draining = true;
    try {
      while (inbox.length && peer && !busy()) {
        const m = inbox.shift();
        if (m.t === 'sync' && role === 'host') {
          if (!m.again) { // someone new: every plugin says how it is set right now
            await captureFxStates();
            if (!peer || !line) return;
            shared.clear(); knownSlots.clear();
          }
          flush(); noteSlots();
          peer.sendAll();
          loopKey = theirLoop = null; // the host's loop counts
          setPhase('together');
          tellMe(true);
          if (state.playing && !m.again) sayWhere(true); // they come in while the song is on
        } else if (TRANSPORT.has(m.t)) transport(m);
        else if (m.t === 'all' && phase !== 'together') {
          const fresh = !own;
          if (fresh) enterTheirs();
          take(m);
          loopKey = loopNow();
          if (fresh) { state.selectedTrack = 0; state.selectedClip = null; syncTrackUi(); }
          setPhase('together');
          tellMe(true);
        } else take(m);
      }
      wantSounds();
    } catch (e) {
      console.error('collab', e);
      if (role === 'guest') line?.send({ t: 'again' });
    } finally { draining = false; }
  }
  function message(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') {
      if (m.v !== VERSION) { line.send({ t: 'version' }); if (role === 'guest') ended('version'); }
    } else if (m.t === 'version') { if (role === 'guest') ended('version'); }
    else if (m.t === 'bye') { if (role === 'guest') ended('ended'); else { flashStatus('They left your project'); line.release(); } }
    else if (m.t === 'me') {
      them.armed = Array.isArray(m.armed) ? m.armed.filter((x) => typeof x === 'string') : [];
      them.rec = m.rec && Array.isArray(m.rec.ids) && isFinite(m.rec.start) ? { start: +m.rec.start, ids: m.rec.ids, len: 0 } : null;
      // both clicked the same dot in the same moment: the host keeps it
      if (role === 'guest') state.tracks.forEach((t) => { if (t.armed && them.armed.includes(t.cid)) setArmed(t, false); });
      marks(); drawn();
    } else if (m.t === 'want') {
      const ids = Array.isArray(m.ids) ? m.ids : [], none = [];
      for (const id of ids) { const s = sampleStore.get(id); if (s && s.bytes) line.sendSound({ id, name: s.name, ext: s.ext }, s.bytes); else none.push(id); } // we don't have its bytes anymore: tell them to stop asking
      if (none.length) line.send({ t: 'none', ids: none });
    } else if (m.t === 'none') { for (const id of Array.isArray(m.ids) ? m.ids : []) { nowhere.add(id); coming.delete(id); } }
    else if (TRANSPORT.has(m.t) && together()) transport(m);
    else inbox.push(m);
  }

  // ---------- sounds travel by themselves, as files ----------
  function wantSounds() {
    if (!together() || line?.state !== 'open') return;
    const used = [...state.library, ...state.tracks.flatMap((t) => [...t.clips, ...(t.pad?.chans || [])]).map((c) => c.sample)];
    const ids = [...new Set(used)].filter((id) => typeof id === 'string' && !id.startsWith('stock:') && !nowhere.has(id) && !engine.hasSample(id));
    const fresh = ids.filter((id) => !coming.has(id));
    if (fresh.length) { for (const id of fresh) coming.set(id, 0); line.send({ t: 'want', ids: fresh }); lastWant = performance.now(); showProgress(); }
    else if (ids.length && performance.now() - lastWant > 20000) { for (const id of ids) coming.delete(id); } // got lost: ask again
  }
  function progress(meta, share) { lastWant = performance.now(); if (coming.has(meta.id)) { coming.set(meta.id, share); showProgress(); } }
  async function sound(meta, bytes) {
    const { id } = meta;
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id) || !coming.has(id) || engine.hasSample(id)) { coming.delete(id); return; }
    const info = { name: String(meta.name || 'Audio').slice(0, 200), ext: /^[a-z0-9]{1,8}$/i.test(meta.ext || '') ? meta.ext : 'wav' };
    try {
      const s = await engine.restoreSample(id, bytes.buffer.slice(0));
      sampleStore.set(id, { bytes: bytes.buffer, ...info, duration: s.duration });
    } catch (e) { flashStatus('Could not read ' + info.name); return; } // stays in the list, so it is not asked for again
    coming.delete(id);
    showProgress();
    if (busy()) { const later = setInterval(() => { if (!busy()) { clearInterval(later); soundIn(); } }, 100); } else soundIn();
  }
  function soundIn() { renderTimeline(); engine.refreshEvents(); refreshLibrary(); if (padWin) keepScroll(refreshPad); }
  let progressAt = 0;
  function showProgress() {
    const parts = [...coming.values()];
    if (!parts.length) { if (progressAt) { progressAt = 0; flashStatus('All sounds are here'); } return; }
    if (performance.now() - progressAt < 400) return;
    progressAt = performance.now();
    flashStatus(`Getting ${parts.length === 1 ? 'a sound' : parts.length + ' sounds'} from them… ${Math.round(parts.reduce((a, b) => a + b, 0) / parts.length * 100)}%`);
  }

  // ---------- playing together ----------
  // Whoever pressed play last sets the pace: now and then they say where they are,
  // and the other side catches up if it drifted. Somebody who is recording is never
  // moved, stopped or looped by the other person.
  let far = false;                       // right now it is the other person who presses the buttons
  let pace = false, movedAt = 0, saidAt = 0, startLater = 0;
  let loopKey = null, theirLoop = null, trips = [], pingAt = 0;
  const TRANSPORT = new Set(['go', 'at', 'halt', 'loop', 'ping', 'pong']);
  const lag = () => (trips.length ? Math.min(...trips) / 2 : 40); // ms from there to here
  const loopNow = () => JSON.stringify([state.loop, state.loopRange.start, state.loopRange.end]);
  const START = 60; // the engine needs this many ms to begin somewhere
  function sayWhere(run) {
    const wait = Math.max(0, engine.countEnd() - performance.now()); // counting in: they start when you do
    shareLoop();
    line.send({ t: 'go', b: run ? engine.currentBeat() : state.playheadBeat, run: !!run, wait: wait > 1 ? wait : 0 });
    pace = true; movedAt = 0; saidAt = performance.now();
  }
  function played() { if (!far && together()) sayWhere(false); }
  function stopped() { clearTimeout(startLater); if (!far && together()) line.send({ t: 'halt' }); movedAt = 0; }
  function moved() { if (!far && together() && state.playing) movedAt = performance.now(); }
  function shareLoop() {
    const k = loopNow();
    if (k === loopKey || busy()) return;
    loopKey = k;
    line.send({ t: 'loop', on: state.loop, start: state.loopRange.start, end: state.loopRange.end });
  }
  function takeLoop() {
    if (!theirLoop || recSession || busy()) return;
    const { on, start, end } = theirLoop;
    theirLoop = null;
    if (!(start >= 0) || !(end > start) || end > TOTAL_BEATS) return;
    state.loop = !!on; state.loopRange = { start, end };
    loopKey = loopNow();
    $('btn-loop').classList.toggle('on', state.loop);
    engine.setLoop(state.loop, state.loopRange);
    renderRuler();
  }
  // where they are by the time this gets here
  function theirBeat(b, extra) {
    const at = engine.later(b, (lag() + extra) / 1000);
    return Math.max(0, Math.min(TOTAL_BEATS, at));
  }
  function jump(at) { state.playheadBeat = at; engine.seek(at); updatePlayhead(); updateTimeDisplay(); }
  function transport(m) {
    if (m.t === 'ping') return line.send({ t: 'pong', s: m.s });
    if (m.t === 'pong') { const ms = performance.now() - m.s; if (ms >= 0 && ms < 5000) { trips.push(ms); if (trips.length > 5) trips.shift(); } return; }
    if (m.t === 'loop') { theirLoop = m; return takeLoop(); }
    if (m.t === 'at' && pace && role === 'host') return; // both think they lead: the host does
    if (m.t !== 'halt') pace = false;
    if (recSession || document.querySelector('.export-bar')) return;
    if (m.t === 'halt') {
      clearTimeout(startLater);
      if (state.playing) { far = true; try { stop(); } finally { far = false; } }
      return;
    }
    if (typeof m.b !== 'number' || !isFinite(m.b)) return;
    if (m.t === 'at') {
      if (!state.playing || scrub) return;
      const at = theirBeat(m.b, 0), off = Math.abs(engine.currentBeat() - at);
      if (state.loop && off > (state.loopRange.end - state.loopRange.start) / 2) return; // one of us is just past the end of the loop
      if (off / songTempo().bpm(at) * 60 > 0.12) jump(theirBeat(m.b, START));
      return;
    }
    clearTimeout(startLater);
    const go = (at) => {
      const t0 = performance.now();
      far = true;
      try {
        if (state.playing) jump(at);
        else { state.playheadBeat = at; play(); followPaused = true; } // your view stays where you are working
        const late = performance.now() - t0; // the first time, waking the sound up can take a moment
        if (late > 80) jump(theirBeat(at, late + START - lag()));
      } finally { far = false; }
    };
    if (m.wait > 0 && m.wait < 20000) startLater = setTimeout(() => { if (together() && !recSession) go(m.b); }, Math.max(0, m.wait - lag() - START));
    else go(theirBeat(m.b, m.run ? START : 0));
  }
  function keepPace(now) {
    if (now - pingAt > 2000) { pingAt = now; line.send({ t: 'ping', s: now }); }
    takeLoop();
    if (!theirLoop) shareLoop();
    if (!state.playing) return;
    if (movedAt && (!scrub || now - saidAt > 250)) sayWhere(true);
    else if (pace && now - saidAt > 2000 && now > engine.countEnd()) { saidAt = now; line.send({ t: 'at', b: engine.currentBeat() }); }
  }

  // ---------- who is recording where ----------
  function tellMe(always) {
    if (line?.state !== 'open' || !together()) return;
    const rec = recSession && recSession.targets.some((x) => x.len === undefined)
      ? { start: recSession.startBeat, ids: recSession.targets.filter((x) => x.len === undefined).map((x) => x.track.cid) } : null;
    const m = { t: 'me', armed: state.tracks.filter((t) => t.armed && t.cid).map((t) => t.cid), rec }, s = JSON.stringify(m);
    if (!always && s === told) return;
    told = s;
    line.send(m);
  }
  function marks() {
    document.querySelectorAll('#track-headers .track-header:not(.empty)').forEach((el, i) => {
      const on = together() && them.armed.includes(state.tracks[i]?.cid), b = el.querySelector('.arm-btn');
      b?.classList.toggle('theirs', on);
      if (b) b.title = on ? 'The other person records on this track' : 'Record on this track';
    });
  }
  // the take they are recording right now, growing on your screen
  function drawn() {
    document.querySelectorAll('.their-take').forEach((x) => x.remove());
    if (!together() || !them.rec) return;
    const rows = $('timeline').children;
    for (const id of them.rec.ids) {
      const i = state.tracks.findIndex((t) => t.cid === id);
      if (i < 0 || !rows[i]) continue;
      const el = document.createElement('div');
      el.className = 'their-take';
      el.textContent = 'Recording…';
      el.style.left = share(them.rec.start);
      el.style.width = share(Math.max(0.05, them.rec.len));
      rows[i].appendChild(el);
    }
  }

  // ---------- the other person's mouse ----------
  // Their window has another size, zoom and scroll place, so what is sent is not
  // "x, y" but what the mouse points at: a beat on a track, a spot on a button …
  function whereIs(e) {
    const el = e.target instanceof Element ? e.target : null;
    const part = (box) => { const r = box.getBoundingClientRect(); return { x: +((e.clientX - r.left) / r.width).toFixed(4), y: +((e.clientY - r.top) / r.height).toFixed(4) }; };
    if (!el) return { a: 'win', ...part(document.documentElement) };
    const pad = el.closest('.pad-win');
    if (pad && padWin) {
      const row = el.closest('.pad-row');
      return row ? { a: 'pad', id: padWin.id, c: row.dataset.chan, ...part(row) } : { a: 'pad', id: padWin.id, ...part(pad) };
    }
    if (el.closest('#timeline-area, #ruler-wrapper')) {
      const r = wrapEl.getBoundingClientRect(), b = +((e.clientX - r.left + wrapEl.scrollLeft) / state.pxPerBeat).toFixed(3);
      if (el.closest('#ruler-wrapper')) return { a: 'ruler', b, ...part($('ruler-wrapper')) };
      const y = (e.clientY - r.top + wrapEl.scrollTop) / ROW_H, t = state.tracks[Math.floor(y)];
      return t?.cid ? { a: 'song', b, t: t.cid, y: +(y % 1).toFixed(3) } : { a: 'song', b, y: +(y - state.tracks.length).toFixed(3) };
    }
    for (const [a, sel] of [['card', '.track-header:not(.empty)'], ['strip', '#mixer-channels .strip:not(.empty)']]) {
      const box = el.closest(sel), t = box && state.tracks[+box.dataset.track];
      if (t?.cid) return { a, t: t.cid, ...part(box) };
    }
    if (el.closest('.modal-overlay, .chain-win, .lib-win, .eq-win, .menu-popup, .pad-pick')) return { a: 'win', ...part(document.documentElement) };
    const named = el.closest('[id]');
    return named && named !== document.body ? { a: 'el', id: named.id, ...part(named) } : { a: 'win', ...part(document.documentElement) };
  }
  // the same thing on this screen → x, y (and whether it is out of sight)
  function placeOf(m) {
    const on = (box, x = m.x, y = m.y) => { const r = box.getBoundingClientRect(); return r.width ? [r.left + r.width * x, r.top + r.height * y] : null; };
    const inside = (p, box) => {
      const r = box.getBoundingClientRect(), x = Math.max(r.left, Math.min(r.right - 6, p[0])), y = Math.max(r.top, Math.min(r.bottom - 6, p[1]));
      return [x, y, Math.abs(x - p[0]) + Math.abs(y - p[1]) > 2];
    };
    const index = m.t ? state.tracks.findIndex((t) => t.cid === m.t) : -1;
    if (m.a === 'song' || m.a === 'ruler') {
      const r = wrapEl.getBoundingClientRect(), x = r.left + m.b * state.pxPerBeat - wrapEl.scrollLeft;
      if (m.a === 'ruler') return inside([x, on($('ruler-wrapper'), 0)[1]], $('ruler-wrapper'));
      return inside([x, r.top + ((m.t ? Math.max(0, index) : state.tracks.length) + m.y) * ROW_H - wrapEl.scrollTop], wrapEl);
    }
    if (m.a === 'card' || m.a === 'strip') {
      const box = document.querySelectorAll(m.a === 'card' ? '#track-headers .track-header:not(.empty)' : '#mixer-channels .strip:not(.empty)')[index];
      const p = box && on(box);
      return p && inside(p, $(m.a === 'card' ? 'track-headers' : 'mixer-channels'));
    }
    if (m.a === 'pad') {
      if (padWin?.id === m.id) {
        const row = m.c && padWin.el.querySelector(`.pad-row[data-chan="${CSS.escape(m.c)}"]`), p = m.c ? row && on(row) : on(padWin.el);
        return p && inside(p, padWin.el);
      }
      const box = document.querySelectorAll('#track-headers .track-header:not(.empty)')[state.tracks.findIndex((t) => t.pad?.id === m.id)];
      const p = box && on(box, 0.6, 0.5);
      return p && inside(p, $('track-headers')); // they work in a pad you don't have open: show which one
    }
    if (m.a === 'el') { const box = $(String(m.id)); if (box && box.offsetParent !== null) return on(box); }
    return [innerWidth * (m.x || 0), innerHeight * (m.y || 0)];
  }
  let lastMouse = 0, mouseLater = 0, mouseEvent = null;
  function sendMouse() { mouseLater = 0; lastMouse = performance.now(); if (mouseEvent) line?.mouse(whereIs(mouseEvent)); }
  addEventListener('pointermove', (e) => {
    if (!together()) return;
    mouseEvent = e;
    if (mouseLater) return;
    mouseLater = setTimeout(sendMouse, Math.max(0, 33 - (performance.now() - lastMouse)));
  }, true);
  document.documentElement.addEventListener('pointerleave', () => { mouseEvent = null; if (together()) line?.mouse({ a: 'off' }); });
  const cursor = document.createElement('div');
  cursor.id = 'their-mouse';
  cursor.setAttribute('aria-hidden', 'true');
  cursor.innerHTML = THEIR_MOUSE;
  document.body.appendChild(cursor);
  function mouse(m) {
    if (!m || typeof m !== 'object') return;
    if (typeof m.r === 'number') { // how long their take is by now
      if (them.rec) { them.rec.len = m.r; document.querySelectorAll('.their-take').forEach((x) => { x.style.width = share(Math.max(0.05, m.r)); }); }
      return;
    }
    thereAt = m.a === 'off' ? null : m;
    placeMouse(true);
  }
  function placeMouse(glide) {
    const p = together() && thereAt ? placeOf(thereAt) : null;
    const show = !!p && isFinite(p[0]) && isFinite(p[1]);
    if (show) {
      cursor.classList.toggle('glide', !!glide && cursor.classList.contains('on'));
      cursor.classList.toggle('away', !!p[2]);
      cursor.style.transform = `translate(${Math.max(0, Math.min(innerWidth - 8, p[0])).toFixed(1)}px, ${Math.max(0, Math.min(innerHeight - 8, p[1])).toFixed(1)}px)`;
    }
    cursor.classList.toggle('on', show);
  }

  // ---------- coming and going ----------
  function begin(asHost, withCode) {
    role = asHost ? 'host' : 'guest'; code = withCode;
    inbox = []; them = { armed: [], rec: null }; told = ''; thereAt = null; own = null; nowhere.clear();
    pace = false; movedAt = 0; loopKey = theirLoop = null; trips = [];
    window.localdaw.winAwake?.(true); // keep working while the window is behind another one
    setPhase(asHost ? 'waiting' : 'joining');
    peer = new Peer({ host: asHost, doc, log, send: (m) => line?.send(m), applied: () => {} });
    const test = JSON.parse(localStorage.getItem('raku.collab.test') || 'null'); // other servers, for testing
    line = new Line({ host: asHost, code, ...(test || {}), on: { state: lineState, message, mouse, sound, progress } });
    clearInterval(timer);
    timer = setInterval(tick, 50);
  }
  function tick() {
    if (!peer) return;
    if (peer.live) flush();
    drain();
    const now = performance.now();
    tellMe();
    if (together()) {
      keepPace(now);
      if (recSession && now - (tick.rec || 0) > 180) { tick.rec = now; line.mouse({ r: +songTempo().long(recSession.startBeat, recSession.count / 2 * 256 / 44100).toFixed(2) }); }
      if (role === 'host' && now - lastCheck > 5000 && !busy()) { lastCheck = now; peer.check(); }
      if (editors.size && now - (tick.fx || 0) > 1200) { tick.fx = now; watchEditors(); }
    }
  }
  async function lineState(s, info) {
    if (s === 'open') {
      inbox = [];
      line.send({ t: 'hello', v: VERSION });
      if (role === 'guest') {
        const again = !!own;
        if (!again) { setPhase('opening'); await captureFxStates(); if (!line || line.state !== 'open') return; }
        else for (const m of peer.unsaid) line.send(m); // what the host may have missed
        line.send({ t: 'sync', again });
        if (again) setPhase('joining');
      } else if (!info?.again) flashStatus('Someone joined your project');
    } else if (s === 'lost') {
      inbox = []; coming.clear();
      if (role === 'host') peer.live = false;
      setPhase('lost');
    } else if (s === 'waiting') {
      inbox = []; coming.clear();
      peer.live = false; peer.seen = 0; peer.q = 0; peer.told = 0; peer.lastSum = '';
      setPhase('waiting');
    } else if (s === 'failed') {
      if (own) ended(info.why); else { joinError = WHY[info.why] || 'That didn’t work. Try again.'; end(); draw('join'); }
    }
  }
  // guest: put your own project aside and step into theirs
  function enterTheirs() {
    stop();
    if (recReady) recordOff();
    closeChain(); closeLibrary(); closePad(); closeEq(); closePopup();
    own = { path: projectPath, lost: lostSounds, data: JSON.parse(serialize()), library: [...state.library], dirty: state.dirty, name: state.projectName, at: state.playheadBeat, zoom: state.pxPerBeat };
    undoStack.length = redoStack.length = log.length = 0;
    shared.clear(); knownSlots.clear(); editors.clear();
    state.tracks = []; state.masterFx = []; state.library = [];
    state.selectedTrack = 0; state.selectedClip = null; state.playheadBeat = 0;
    state.loop = false; $('btn-loop').classList.remove('on'); engine.setLoop(false, state.loopRange);
    state.dirty = false;
    wrapEl.scrollLeft = 0; wrapEl.scrollTop = 0;
    engine.resetFx();
    engine.seek(0); updateTimeDisplay(); renderRuler();
    document.body.classList.add('guest');
    if (win) { closeModal(win); win = null; }
  }
  // guest: back to your own project, just as you left it
  async function goHome() {
    if (!own) return;
    const o = own; own = null;
    stop();
    if (recReady) recordOff();
    document.body.classList.remove('guest');
    closePopup(); closeEq();
    o.data.samples = {}; // the sounds are still here
    await applyProjectData(o.data, '');
    state.library = o.library.filter((id) => sampleStore.has(id));
    state.projectName = o.name; state.dirty = o.dirty; projectPath = o.path; lostSounds = o.lost;
    state.playheadBeat = o.at; engine.seek(o.at);
    window.localdaw.setDirty?.(o.dirty);
    undoStack.length = redoStack.length = log.length = 0;
    renderProjectTitle(); renderTimeline(); updateTimeDisplay(); refreshLibrary();
    setPpb(clampPpb(o.zoom));
  }
  function end(goodbye) {
    if (!role) return;
    if (goodbye && line?.state === 'open') line.send({ t: 'bye' });
    clearInterval(timer); timer = null; clearTimeout(startLater);
    line?.close(); line = null; peer = null; role = null; code = '';
    inbox = []; coming.clear(); editors.clear(); them = { armed: [], rec: null }; thereAt = null;
    window.localdaw.winAwake?.(false);
    setPhase('');
  }
  const leave = async () => { end(true); await goHome(); flashStatus('You’re back in your own project'); };
  // guest: it is over, but not because you wanted it
  function ended(why) {
    if (!own) { joinError = WHY[why] || (why === 'ended' ? 'They stopped hosting.' : 'The connection was lost.'); end(); return draw('join'); }
    end();
    stop();
    draw('over', why);
  }

  function setPhase(p) {
    phase = p;
    state.collab = p === 'together' || p === 'lost';
    if (p !== 'together') { them.rec = null; them.armed = []; }
    renderProjectTitle();
    $('btn-collab').classList.toggle('live', !!role);
    const bar = $('guest-bar');
    bar.classList.toggle('lost', p === 'lost' || (!!own && p === 'joining'));
    bar.querySelector('span').textContent = p === 'lost' || (own && p === 'joining') ? 'Connection lost. Trying again…' : 'You’re in someone else’s project';
    if (role === 'host' && p === 'lost') flashStatus('Lost the other person. Waiting for them to come back…');
    marks(); drawn(); placeMouse();
    if (win?.isConnected && !win.classList.contains('closing') && ['host', 'join'].includes(win.dataset.view)) draw(role === 'guest' ? 'join' : role ? 'host' : win.dataset.view);
  }

  // ---------- plugin windows: knobs you turn are heard on both sides ----------
  async function watchEditors() {
    for (const [uid, before] of [...editors]) {
      const r = await window.localdaw.rtFxState(uid).catch(() => null);
      if (!r?.ok || !r.state || !editors.has(uid)) continue;
      if (before === null) editors.set(uid, r.state); // just opened: this is how it was
      else if (editors.get(uid) === before && r.state !== before) { editors.set(uid, r.state); fxStates.set(uid, r.state); shared.set(uid, r.state); }
    }
  }

  // ---------- the pop-up ----------
  let win = null;
  function draw(view, why) {
    if (!win || !win.isConnected || win.classList.contains('closing')) {
      win = document.createElement('div');
      win.className = 'modal-overlay collab-overlay';
      win.innerHTML = '<div class="modal collab-modal" role="dialog" aria-label="Collaborate"></div>';
      const mine = win;
      win.addEventListener('pointerdown', (e) => {
        if (e.target !== mine || mine.dataset.view === 'over') return;
        shut();
      });
      document.body.appendChild(win);
    }
    win.dataset.view = view;
    const box = win.firstElementChild;
    const put = (html) => { box.innerHTML = html; };
    const on = (sel, fn) => box.querySelector(sel)?.addEventListener('click', fn);
    if (view === 'home') {
      put(`<h2>Collaborate</h2><p>Work on one project with one other person, live.</p>
        <div class="collab-pick">
          <button type="button" class="collab-card" data-do="host"><b>Host</b><span>Bring someone into this project. You get a code to send them.</span></button>
          <button type="button" class="collab-card" data-do="join"><b>Join</b><span>Go into someone else’s project with their code.</span></button>
        </div>`);
      on('[data-do="host"]', () => { begin(true, newCode()); draw('host'); });
      on('[data-do="join"]', () => { joinError = ''; draw('join'); });
    } else if (view === 'host') {
      const here = phase === 'together', gone = phase === 'lost';
      put(`<h2>${here ? 'You’re working together' : 'Your code'}</h2>
        ${here ? '' : `<div class="collab-code"><b>${code}</b><button class="btn primary" type="button" data-do="copy">Copy</button></div>`}
        <p class="collab-state ${here ? 'on' : ''}"><i></i>${here ? 'Someone is in your project. Their mouse is purple.' : gone ? 'The connection dropped. Waiting for them to come back…' : 'Waiting for someone to join…'}</p>
        ${here || gone ? '' : '<p>Send this code to the other person. They click Collaborate, then Join, and type it in. You can close this window and keep working.</p>'}
        <div class="collab-foot"><button class="btn" type="button" data-do="stop">${here ? 'End Session' : 'Stop Hosting'}</button><button class="btn" type="button" data-do="close">Close</button></div>`);
      on('[data-do="copy"]', async (e) => {
        const b = e.currentTarget;
        try { await navigator.clipboard.writeText(code); } catch (_) { const r = document.createRange(); r.selectNodeContents(box.querySelector('.collab-code b')); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('copy'); getSelection().removeAllRanges(); }
        b.textContent = 'Copied';
        setTimeout(() => { if (b.isConnected) b.textContent = 'Copy'; }, 1500);
      });
      on('[data-do="stop"]', () => { end(true); shut(); flashStatus('Session ended'); });
      on('[data-do="close"]', shut);
    } else if (view === 'join') {
      const going = role === 'guest';
      put(`<h2>Join</h2><p>Type the code you got from the other person.</p>
        <div class="collab-code"><input type="text" spellcheck="false" autocomplete="off" maxlength="12" placeholder="XXXX-XXXX" aria-label="Code" ${going ? 'disabled' : ''} /><button class="btn primary" type="button" data-do="go">${going ? 'Joining…' : 'Join'}</button></div>
        <p class="collab-state ${going ? '' : 'bad'}">${going ? '<i></i>' + (phase === 'opening' ? 'Opening their project…' : 'Looking for them…') : ''}</p>
        <p>Your own project is put aside and comes back when you leave.</p>
        <div class="collab-foot"><button class="btn" type="button" data-do="back">${going ? 'Cancel' : 'Back'}</button></div>`);
      const input = box.querySelector('input'), go = box.querySelector('[data-do="go"]'), note = box.querySelector('.collab-state');
      if (!going) note.textContent = joinError;
      input.value = going ? code : draw.typed || '';
      const check = () => { go.disabled = going || !readCode(input.value); };
      check();
      input.addEventListener('input', () => {
        const raw = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
        input.value = raw.length > 4 ? raw.slice(0, 4) + '-' + raw.slice(4) : raw;
        draw.typed = input.value; note.textContent = joinError = '';
        check();
      });
      const start = () => {
        const c = readCode(input.value);
        if (!c || role) return;
        if (recSession || recReady) { stop(); recordOff(); }
        joinError = '';
        begin(false, c); draw('join');
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); if (e.key === 'Escape') { e.stopPropagation(); shut(); } });
      on('[data-do="go"]', start);
      on('[data-do="back"]', () => { if (role) end(true); joinError = ''; draw('home'); });
      if (!going) input.focus();
    } else if (view === 'over') {
      put(`<h2>${why === 'ended' ? 'They ended the session' : 'The connection was lost'}</h2>
        <p>${why === 'ended' ? '' : 'Raku kept trying for a minute, but couldn’t reach them. '}You can keep a copy of the project as it is now. After that, your own project comes back.</p>
        <div class="collab-foot"><button class="btn" type="button" data-do="keep">Save a Copy</button><button class="btn primary" type="button" data-do="home">Back to My Project</button></div>`);
      on('[data-do="keep"]', () => saveProject());
      on('[data-do="home"]', async () => { shut(); await goHome(); });
    }
  }
  function shut() {
    if (role === 'guest' && !own) end(true); // closed while still connecting
    if (win) { closeModal(win); win = null; }
  }
  $('btn-collab').addEventListener('click', () => {
    if (role === 'guest' && own) return leaveMenu($('guest-leave'));
    draw(role === 'host' ? 'host' : role ? 'join' : 'home');
  });
  function leaveMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    popup(r.right - 210, r.bottom + 6, [
      { label: 'Leave Their Project', fn: leave },
      { label: 'Save a Copy, Then Leave', fn: async () => { if (await saveProject()) leave(); } },
    ]);
  }
  $('guest-leave').addEventListener('click', (e) => { e.stopPropagation(); leaveMenu(e.currentTarget); });
  addEventListener('beforeunload', () => { if (line?.state === 'open') line.send({ t: 'bye' }); });

  // ---------- what the rest of the app asks ----------
  window.collab = {
    get guest() { return !!own; },
    get role() { return role; },
    // undo: every step remembers how far their list of changes was. Going back to
    // it, everything they did since is put on top again.
    mark: () => log.length,
    rebase(snap) {
      const since = log.slice(snap.rl || 0);
      if (!since.length) return snap;
      const copy = { tracks: snap.tracks, masterFx: snap.masterFx || [], library: snap.library || [], master: snap.master, bpm: snap.bpm, fxStates: new Map(), sound: () => null, learn() {}, plugin: pluginHere, isInstrument: () => false };
      window.RakuSync.apply(copy, since);
      missing.clear();
      return { ...snap, tracks: copy.tracks, masterFx: copy.masterFx, library: copy.library, master: copy.master, bpm: copy.bpm };
    },
    hold(n) { holds += n; },
    played, stopped, moved,
    drawn() { marks(); drawn(); },
    frame() { if (thereAt) placeMouse(); },
    editing(uid) { if (role) editors.set(uid, null); },
    edited(uid, s) { if (!editors.has(uid)) return; const was = editors.get(uid); editors.delete(uid); if (role && s && s !== was) shared.set(uid, s); },
    // a record dot they already use, a track they record on: hands off
    taken(track) { const y = together() && them.armed.includes(track.cid); if (y) flashStatus('The other person records on that track. Pick another one'); return y; },
    recording(track) { const y = together() && !!them.rec?.ids.includes(track?.cid); if (y) flashStatus('The other person is recording on that track right now'); return y; },
    // opening another project, or a new one
    mayLeave() {
      if (own) { flashStatus('You’re in someone else’s project. Click the purple X at the top to leave it first'); return false; }
      if (role === 'host') {
        if (state.collab && !confirm('This ends the session with the other person. Go on?')) return false;
        end(true);
      } else if (role) end(true);
      return true;
    },
    leaveNow: async () => { if (role || own) { end(true); await goHome(); } },
    get _() { return { line, peer, them, shared, inbox, log, phase, coming, editors, busy, doc, cursor }; }, // for tests
  };
})();
