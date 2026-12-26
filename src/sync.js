// ===== Keeping two copies of a project the same =====
// Pure data: no screen, no network. Both people change their own copy freely.
// Many times a second the copy is compared with how it was last time, and only
// the differences go to the other side:
//   { k: 'k/abc', s: { start: 4 } }   something changed     n: 1 = it is new
//   { k: 'k/abc', x: 1 }              it is gone            d: [..] = values that went away
// Every track, clip, plugin, pad sound … has an id that never changes, so it does
// not matter that its place in the list differs for a moment.
//
// Who wins when both change the same thing at once? The host's copy decides: the
// guest ignores incoming values it has itself changed since (the host has not
// seen those yet, and will take them over). Both end up with the same.
// (Used by collab.js. test: two copies, random edits, random delays.)
(function () {
  'use strict';
  const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  // not shared: they belong to one person, or are sent in another way
  const LOCAL = {
    t: new Set(['cid', 'clips', 'fx', 'pad', 'soloed', 'armed', 'points']),
    k: new Set(['cid']),
    f: new Set(['uid', 'path', 'rpath']),
    c: new Set(['id', 'notes', 'path', 'rpath']),
  };
  const BAD = new Set(['__proto__', 'constructor', 'prototype']);
  const enc = (v) => (v && typeof v === 'object' ? '\u0001' + JSON.stringify(v) : v);
  const dec = (v) => (typeof v === 'string' && v[0] === '\u0001' ? JSON.parse(v.slice(1)) : v);
  const usable = (v) => v !== undefined && typeof v !== 'function' && !(typeof v === 'number' && !isFinite(v));

  // ---------- ids and places ----------
  const byPlace = (idOf) => (a, b) => (a.ord - b.ord) || (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0);
  // the list is right as it is: give everything a number that says so
  function number(list, idOf) {
    const cmp = byPlace(idOf);
    let prev = null;
    list.forEach((x, i) => {
      if (typeof x.ord !== 'number' || (prev && cmp(prev, x) >= 0)) {
        const from = prev ? prev.ord : 0;
        const next = list.slice(i + 1).find((y) => typeof y.ord === 'number' && y.ord > from);
        const gap = next ? next.ord - from : 0;
        x.ord = gap > 1e-6 ? from + gap / 2 : from + 1;
      }
      prev = x;
    });
  }
  // copies (paste, split, duplicate) start with the id of the original: the
  // original keeps it, the copy gets its own
  function giveIds(items, prop, owners, make) {
    const seen = new Map();
    for (const x of items) {
      const id = x[prop];
      if (!id) { x[prop] = make(); seen.set(x[prop], x); continue; }
      const other = seen.get(id);
      if (!other) { seen.set(id, x); continue; }
      const copy = owners.get(id) === x ? other : x;
      copy[prop] = make();
      seen.set(copy[prop], copy);
      if (copy === other) seen.set(id, x);
    }
    return seen;
  }
  // points in order of time (two people can put one at the same time)
  const before = (a, b) => a.t - b.t || a.v - b.v;
  const inOrder = (p) => (p.some((x, i) => i && before(p[i - 1], x) > 0) ? [...p].sort(before) : p);
  function prepare(doc, owners) {
    for (const t of doc.tracks) if (t.auto) t.points = inOrder(t.points || []);
    const tracks = doc.tracks, clips = tracks.flatMap((t) => t.clips), fx = [...tracks.flatMap((t) => t.fx || (t.fx = [])), ...doc.masterFx];
    const chans = tracks.flatMap((t) => t.pad?.chans || []);
    owners.t = giveIds(tracks, 'cid', owners.t || new Map(), rid);
    owners.k = giveIds(clips, 'cid', owners.k || new Map(), rid);
    giveIds(fx, 'uid', new Map(), () => 'f' + rid());
    giveIds(chans, 'id', new Map(), () => 'c' + rid());
    number(tracks, (x) => x.cid);
    for (const t of tracks) { number(t.fx, (x) => x.uid); if (t.pad) number(t.pad.chans, (x) => x.id); }
    number(doc.masterFx, (x) => x.uid);
  }

  // ---------- the project as a flat table: key → values ----------
  function values(obj, skip) {
    const out = {};
    for (const p of Object.keys(obj)) if (p[0] !== '_' && !skip.has(p) && usable(obj[p])) out[p] = enc(obj[p]);
    return out;
  }
  const noteKey = (n) => `n|${n.t}|${n.d}|${n.k}|${n.v}`;
  const pointKey = (p) => `a|${p.t}|${p.v}`; // a point of an automation, each by itself as well
  function table(doc) {
    const T = new Map();
    T.set('p', { name: doc.name, bpm: doc.bpm, master: doc.master });
    const plug = (f, home) => { const v = values(f, LOCAL.f); v.path = f.rpath ?? f.path; v.in = home; T.set('f/' + f.uid, v); };
    for (const t of doc.tracks) {
      const v = values(t, LOCAL.t);
      if (t.pad) { v['pad.id'] = t.pad.id; v['pad.bars'] = t.pad.bars; }
      if (t.auto) for (const p of t.points) v[pointKey(p)] = 1;
      T.set('t/' + t.cid, v);
      for (const c of t.clips) { const w = values(c, LOCAL.k); w.in = t.cid; T.set('k/' + c.cid, w); }
      for (const f of t.fx || []) plug(f, t.cid);
      for (const c of t.pad?.chans || []) {
        const w = values(c, LOCAL.c);
        if (c.plugin) w.path = c.rpath ?? c.path;
        w.in = t.cid;
        for (const n of c.notes) w[noteKey(n)] = 1; // each note by itself, so two people can write in one pad
        T.set('c/' + c.id, w);
      }
    }
    for (const f of doc.masterFx) plug(f, 'master');
    for (const id of doc.library) { const s = doc.sound(id); if (s) T.set('l/' + id, { name: s.name, ext: s.ext }); }
    for (const [uid, s] of doc.fxStates) if (T.has('f/' + uid) || doc.isInstrument(uid)) T.set('x/' + uid, { s });
    return T;
  }
  const RANK = { p: 1, t: 0, l: 2, k: 3, f: 3, c: 3, x: 4 };
  const rank = (o) => (o.x ? (o.k[0] === 't' ? 10 : 9) : RANK[o.k[0]] ?? 5);
  const sorted = (ops) => ops.sort((a, b) => rank(a) - rank(b)); // homes first, goodbyes last
  function difference(from, to) {
    const ops = [];
    for (const [k, v] of to) {
      const old = from.get(k);
      if (!old) { ops.push({ k, n: 1, s: v }); continue; }
      let s = null, d = null;
      for (const p in v) if (v[p] !== old[p]) (s ||= {})[p] = v[p];
      for (const p in old) if (!(p in v)) (d ||= []).push(p);
      if (s || d) ops.push({ k, ...(s && { s }), ...(d && { d }) });
    }
    for (const k of from.keys()) if (!to.has(k)) ops.push({ k, x: 1 });
    return sorted(ops);
  }

  // ---------- putting changes from the other side into a project ----------
  // Objects are changed in place: whatever holds on to a clip keeps the same one.
  const number_ = (v, lo, hi, or) => (typeof v === 'number' && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : or);
  const RULES = { // values that would break something if they were nonsense
    t: { color: (v) => Math.round(number_(v, 0, 11, 0)), volume: (v) => number_(v, 0, 8, 0.8), level: (v) => number_(v, 0, 8, 1), pan: (v) => number_(v, -50, 50, 0), name: (v) => String(v).slice(0, 200), auto: (v) => (v && typeof v === 'object' ? { k: String(v.k), ...(v.id && { id: String(v.id) }) } : undefined) },
    k: { stretch: (v) => number_(v, 0.1, 10, 1), start: (v) => number_(v, 0, 1e6, 0), len: (v) => number_(v, 1e-6, 1e6, 1), name: (v) => String(v).slice(0, 200) },
    f: { name: (v) => String(v).slice(0, 200) },
    c: { color: (v) => Math.round(number_(v, 0, 99, 0)), vol: (v) => number_(v, 0, 8, 1), pan: (v) => number_(v, -50, 50, 0), pitch: (v) => Math.round(number_(v, -24, 24, 0)), name: (v) => String(v).slice(0, 200) },
  };
  function apply(doc, ops) {
    const did = { home: false, look: false, clips: new Set(), clipList: false, mix: false, fx: false, chans: new Set(), sounds: false, states: [], p: null, gone: [], lost: [], unknown: false };
    const homes = new Map(doc.tracks.map((t) => [t.cid, t]));
    const where = { k: new Map(), f: new Map(), c: new Map() };
    const list = (kind, home) => (kind === 'k' ? home?.clips : kind === 'c' ? home?.pad?.chans : home === 'master' ? doc.masterFx : home && (home.fx ||= []));
    const idOf = { k: (x) => x.cid, f: (x) => x.uid, c: (x) => x.id };
    for (const t of doc.tracks) {
      for (const c of t.clips) where.k.set(c.cid, [c, t]);
      for (const f of t.fx || []) where.f.set(f.uid, [f, t]);
      for (const c of t.pad?.chans || []) where.c.set(c.id, [c, t]);
    }
    for (const f of doc.masterFx) where.f.set(f.uid, [f, 'master']);
    const messy = new Set();
    const set = (kind, obj, s, d) => {
      const fix = RULES[kind] || {};
      for (const p in s) {
        if (BAD.has(p) || p[0] === '_' || LOCAL[kind].has(p) || p === 'in' || p.startsWith('pad.')) continue;
        if (kind === 'c' && p.startsWith('n|')) {
          const [t, dd, k, v] = p.slice(2).split('|').map(Number);
          if ([t, dd, k, v].every(isFinite) && !obj.notes.some((n) => noteKey(n) === p)) obj.notes.push({ t, d: dd, k, v });
        } else if (kind === 't' && p.startsWith('a|')) {
          const [t, v] = p.slice(2).split('|').map(Number);
          if (t >= 0 && isFinite(t) && v >= 0 && v <= 1 && !obj.points?.some((x) => pointKey(x) === p)) obj.points = [...(obj.points || []), { t, v }];
        } else obj[p] = fix[p] ? fix[p](dec(s[p])) : dec(s[p]);
      }
      for (const p of d || []) {
        if (kind === 'c' && p.startsWith('n|')) obj.notes = obj.notes.filter((n) => noteKey(n) !== p);
        else if (kind === 't' && p.startsWith('a|')) obj.points = (obj.points || []).filter((x) => pointKey(x) !== p);
        else if (!LOCAL[kind].has(p) && !BAD.has(p)) delete obj[p];
      }
      if (obj.auto) obj.points = inOrder(obj.points || []);
    };
    const drop = (kind, id) => {
      const [obj, home] = where[kind].get(id);
      const l = list(kind, home), i = l ? l.indexOf(obj) : -1;
      if (i >= 0) l.splice(i, 1);
      where[kind].delete(id);
      if (kind === 'k') did.clipList = true;
      if (kind === 'f') { did.fx = true; did.gone.push(id); doc.fxStates.delete(id); }
      if (kind === 'c') { did.chans.add(home); if (obj.uid) { did.gone.push(obj.uid); doc.fxStates.delete(obj.uid); } }
    };
    const lose = (kind, id) => { drop(kind, id); did.lost.push(kind + '/' + id); }; // gone because its track is gone

    for (const op of ops) {
      const kind = op.k[0], id = op.k.slice(2), s = op.s || {};
      if (kind === 'p') {
        if (typeof s.name === 'string') doc.name = s.name.slice(0, 200);
        if ('bpm' in s) doc.bpm = number_(s.bpm, 40, 300, 120);
        if ('master' in s) doc.master = number_(s.master, 0, 8, 1);
        did.p = { ...did.p, ...s };
      } else if (kind === 't') {
        let t = homes.get(id);
        if (op.x) {
          if (!t) continue;
          for (const c of [...t.clips]) if (where.k.get(c.cid)?.[1] === t) lose('k', c.cid);
          for (const f of [...(t.fx || [])]) if (where.f.get(f.uid)?.[1] === t) lose('f', f.uid);
          for (const c of [...(t.pad?.chans || [])]) if (where.c.get(c.id)?.[1] === t) lose('c', c.id);
          doc.tracks.splice(doc.tracks.indexOf(t), 1);
          homes.delete(id);
          did.home = true;
          continue;
        }
        if (!t) {
          if (!op.n) { did.unknown = true; continue; }
          t = { cid: id, name: 'Track', color: 0, volume: 0.8, pan: 0, muted: false, soloed: false, armed: false, clips: [], fx: [] };
          homes.set(id, t); doc.tracks.push(t);
          did.home = true;
        }
        set('t', t, s, op.d);
        if (s['pad.id'] && !t.pad) { t.pad = { id: String(s['pad.id']), bars: 1, chans: [] }; did.home = true; }
        if (s['pad.bars'] && t.pad) { t.pad.bars = [1, 2, 4, 8].includes(s['pad.bars']) ? s['pad.bars'] : 1; did.chans.add(t); }
        if ('ord' in s) { messy.add(doc.tracks); did.home = true; }
        if ('name' in s || 'color' in s) did.look = true;
        did.mix = true;
      } else if (kind === 'l') {
        const i = doc.library.indexOf(id);
        if (op.x) { if (i >= 0) doc.library.splice(i, 1); } else {
          if (i < 0) { if (!op.n || !/^[a-z0-9_-]{1,64}$/i.test(id)) continue; doc.library.push(id); }
          doc.learn(id, s);
        }
        did.sounds = true;
      } else if (kind === 'x') {
        if (op.x) doc.fxStates.delete(id); else if (typeof s.s === 'string') { doc.fxStates.set(id, s.s); did.states.push(id); }
      } else if (where[kind]) {
        let at = where[kind].get(id);
        if (op.x) { if (at) drop(kind, id); continue; }
        const homeOf = (h) => (h === 'master' && kind === 'f' ? 'master' : homes.get(h));
        if (!at) {
          const home = homeOf(s.in), l = list(kind, home);
          if (!op.n) { did.unknown = true; continue; }
          if (!l) { did.lost.push(op.k); continue; } // its track is already gone
          const obj = kind === 'k' ? { cid: id, name: '', start: 0, len: 1, seed: 1 } : kind === 'f' ? { uid: id, name: '', enabled: true } : { id, name: '', vol: 1, pan: 0, muted: false, color: 0, notes: [] };
          at = [obj, home];
          where[kind].set(id, at);
          l.push(obj);
          if (kind === 'k') did.clipList = true;
          if (kind !== 'k') messy.add(l);
        } else if ('in' in s && homeOf(s.in) !== at[1]) {
          const home = homeOf(s.in), l = list(kind, home);
          if (!l) { lose(kind, id); continue; }
          const old = list(kind, at[1]);
          old.splice(old.indexOf(at[0]), 1);
          l.push(at[0]); at[1] = home;
          if (kind === 'k') did.clipList = true; else messy.add(l);
        }
        const [obj, home] = at;
        set(kind, obj, s, op.d);
        if ('path' in s) doc.plugin(obj, String(s.path));
        if ('ord' in s && kind !== 'k') messy.add(list(kind, home));
        if (kind === 'k') did.clips.add(obj);
        if (kind === 'f') did.fx = true;
        if (kind === 'c') did.chans.add(home);
      }
    }
    for (const l of messy) l.sort(byPlace(l === doc.tracks ? (x) => x.cid : (x) => x.uid && !x.notes ? x.uid : x.id));
    return did;
  }

  // a short number for the whole table: if both have the same, all is well
  const cache = new Map();
  function hash(str, h = 2166136261) { for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619); return h >>> 0; }
  function sum(T) {
    let total = 0;
    for (const [k, v] of T) {
      if (k[0] === 'x') { let c = cache.get(k); if (!c || c.s !== v.s) cache.set(k, c = { s: v.s, h: hash(v.s, hash(k)) }); total = (total + c.h) >>> 0; continue; }
      total = (total + hash(JSON.stringify(Object.keys(v).sort().map((p) => [p, v[p]])), hash(k))) >>> 0;
    }
    return total + ':' + T.size;
  }

  // ---------- one side of the conversation ----------
  // doc: the live project. send(message): to the other side, in order.
  // applied(did): changes from the other side are in; redraw what is needed.
  class Peer {
    constructor({ host, doc, send, applied, log }) {
      Object.assign(this, { host, doc, send, applied, log });
      this.owners = {};
      this.shadow = new Map();
      this.live = false;       // both sides have the same starting point
      this.q = 0;              // number of my last message with changes
      this.seen = 0;           // number of theirs that I last took in
      this.told = 0;
      this.pending = new Map(); // guest: my changes the host has not confirmed. key → { n, x, p: { value: q } } (numbers of the messages)
      this.unsaid = [];        // guest: those messages, to repeat after a lost connection
      this.lastSum = '';
    }
    look() { prepare(this.doc, this.owners); return table(this.doc); }
    // send what changed here since last time
    flush() {
      if (!this.live) return;
      const now = this.look(), ops = difference(this.shadow, now);
      this.shadow = now;
      if (!ops.length) { if (this.told !== this.seen) { this.told = this.seen; this.send({ t: 'ack', a: this.seen }); } return; }
      const m = { t: 'ops', q: ++this.q, a: this.told = this.seen, o: ops };
      if (!this.host) {
        for (const o of ops) {
          let e = this.pending.get(o.k);
          if (!e || o.x || o.n) this.pending.set(o.k, e = { q: 0, n: 0, x: 0, p: {} });
          e.q = m.q; if (o.n) e.n = m.q; if (o.x) e.x = m.q;
          for (const p in o.s) e.p[p] = m.q;
          for (const p of o.d || []) e.p[p] = m.q;
        }
        this.unsaid.push(m);
      }
      this.send(m);
    }
    confirmed(a) {
      if (this.host || !(a > 0)) return;
      while (this.unsaid.length && this.unsaid[0].q <= a) this.unsaid.shift();
      for (const [k, e] of this.pending) {
        if (e.q <= a) { this.pending.delete(k); continue; }
        if (e.n <= a) e.n = 0;
        if (e.x <= a) e.x = 0;
        for (const p in e.p) if (e.p[p] <= a) delete e.p[p];
      }
    }
    // guest: leave out what I changed myself in the meantime
    mine(ops) {
      if (this.host || !this.pending.size) return ops;
      return ops.flatMap((o) => {
        const e = this.pending.get(o.k);
        // a plugin and its settings travel apart: if one was made again, ask how it ended up
        if (o.k[0] === 'x') { const f = this.pending.get('f/' + o.k.slice(2)); if (f ? f.x || f.n : this.remadeChans()) this.unsure = true; }
        if (o.n && (o.k[0] === 'f' || o.k[0] === 'c') && [...this.pending.keys()].some((k) => k[0] === 'x')) this.unsure = true;
        if (!e) return [o];
        if (o.x) return e.n ? [] : [o];
        if (o.n) this.unsure = true; // new again, while I changed the old one: only the host knows what came of that
        if (e.x || e.n) return []; // I deleted it, or made it again: that is how the host will have it
        const s = o.s && Object.fromEntries(Object.entries(o.s).filter(([p]) => !(p in e.p)));
        const d = o.d?.filter((p) => !(p in e.p));
        return (s && Object.keys(s).length) || d?.length || o.n ? [{ ...o, s, d }] : [];
      });
    }
    remadeChans() { for (const [k, e] of this.pending) if (k[0] === 'c' && (e.x || e.n)) return true; return false; }
    take(ops) {
      if (!ops.length) return;
      const did = apply(this.doc, ops);
      this.log.push(...ops);
      this.shadow = this.look();
      this.applied(did);
      return did;
    }
    // everything, for someone who just came in (or came back)
    sendAll() {
      this.shadow = this.look();
      this.live = true;
      this.told = this.seen;
      this.send({ t: 'all', a: this.seen, all: [...this.shadow] });
    }
    check() {
      if (!this.live || !this.host) return;
      this.flush();
      const s = sum(this.shadow);
      if (s === this.lastSum && this.sumQ === this.q && this.sumSeen === this.seen) return;
      this.lastSum = s; this.sumQ = this.q; this.sumSeen = this.seen;
      this.send({ t: 'sum', a: this.seen, h: s });
    }
    receive(m) {
      if (m.t === 'ops') {
        if (this.host && m.q <= this.seen) return; // said again after a lost connection
        if (!this.host && !this.live) return;
        this.flush();
        this.confirmed(m.a);
        const did = this.take(sorted(this.mine(m.o)));
        this.seen = m.q;
        if (did && this.host && did.lost.length) { // say what could not stay, the guest may still have it
          this.send({ t: 'ops', q: ++this.q, a: this.told = this.seen, o: did.lost.map((k) => ({ k, x: 1 })) });
        }
        if ((did && !this.host && (did.unknown || did.lost.length)) || this.unsure) { this.unsure = false; this.send({ t: 'again' }); }
      } else if (m.t === 'ack') this.confirmed(m.a);
      else if (m.t === 'all') {
        if (this.live) this.flush(); else this.shadow = this.look();
        this.confirmed(m.a);
        const all = new Map(m.all.filter(([k, v]) => typeof k === 'string' && v && typeof v === 'object'));
        const ops = this.mine(difference(this.shadow, all));
        this.unsure = false;
        this.live = true;
        this.take(ops);
        this.shadow = this.look();
      } else if (m.t === 'sum') {
        this.flush();
        this.confirmed(m.a);
        if (!this.pending.size && sum(this.shadow) !== m.h) { this.repairs = (this.repairs || 0) + 1; this.send({ t: 'again' }); }
      } else if (m.t === 'again' && this.host) { this.flush(); this.sendAll(); }
    }
  }

  window.RakuSync = { Peer, apply, table, prepare, difference, sum, rid };
})();
