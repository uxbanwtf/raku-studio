// ===== The line between two computers =====
// Once connected, everything goes straight from one computer to the other
// (WebRTC), encrypted. Free public servers are only used to find each other:
// they pass on a few small notes that are locked with a key made from the code,
// so they can't be read there. Both are used at once, so one being down
// doesn't matter.
(function () {
  'use strict';
  const LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ'; // no 0/O, 1/I/L, U/V mix-ups
  const POSTS = [
    'wss://broker.emqx.io:8084/mqtt', // (also listed in index.html, Content-Security-Policy)
    'wss://broker.hivemq.com:8884/mqtt',
  ];
  const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }]; // tell a computer its own address
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const token = (n = 12) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b & 31]).join('');
  function newCode() {
    let s = '';
    while (s.length < 8) { const [b] = crypto.getRandomValues(new Uint8Array(1)); if (b < 240) s += LETTERS[b % 30]; }
    return s.slice(0, 4) + '-' + s.slice(4);
  }
  // what someone typed → a code, or '' while it isn't complete
  function readCode(text) {
    const s = String(text).toUpperCase().replace(/[^A-Z0-9]/g, '');
    return s.length === 8 && [...s].every((c) => LETTERS.includes(c)) ? s.slice(0, 4) + '-' + s.slice(4) : '';
  }

  // code → where to meet, and the key
  async function keysOf(code) {
    const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode('raku studio collab 1'), iterations: 600000 }, raw, 384));
    return {
      room: 'raku' + Array.from(bits.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join(''),
      key: await crypto.subtle.importKey('raw', bits.slice(16, 48), 'AES-GCM', false, ['encrypt', 'decrypt']),
    };
  }
  const to64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode(...u8.subarray(i, i + 8192)); return btoa(s); };
  const from64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  async function lock(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
    const all = new Uint8Array(12 + box.length);
    all.set(iv); all.set(box, 12);
    return to64(all);
  }
  async function unlock(key, text) {
    const all = from64(text);
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, key, all.slice(12))));
  }

  // ---------- a public server that passes on notes (it speaks MQTT) ----------
  class Post {
    constructor(url, me, got) {
      Object.assign(this, { url, me, got, up: false, dead: false, tries: 0 });
      this.open();
    }
    open() {
      if (this.dead) return;
      let ws;
      try { ws = new WebSocket(this.url, 'mqtt'); } catch (e) { return this.again(); }
      this.ws = ws;
      const late = setTimeout(() => ws.close(), 10000);
      ws.onclose = () => { clearTimeout(late); clearInterval(this.beat); this.up = false; if (this.ws === ws) this.again(); };
      ws.onerror = () => {};
      const ready = () => { clearTimeout(late); this.up = true; this.tries = 0; };
      ws.binaryType = 'arraybuffer';
      let buf = new Uint8Array(0);
      ws.onopen = () => { ws.send(packet(0x10, [...text('MQTT'), 4, 2, 0, 60, ...text('raku' + token())])); this.beat = setInterval(() => ws.readyState === 1 && ws.send(packet(0xc0, [])), 25000); };
      ws.onmessage = (e) => {
        const add = new Uint8Array(e.data), all = new Uint8Array(buf.length + add.length);
        all.set(buf); all.set(add, buf.length); buf = all;
        for (;;) {
          let len = 0, i = 1, mul = 1;
          for (;; i++) { if (i >= buf.length) return; len += (buf[i] & 127) * mul; mul *= 128; if (!(buf[i] & 128)) break; if (i > 4) return ws.close(); }
          const end = i + 1 + len;
          if (buf.length < end) return;
          const type = buf[0] >> 4, body = buf.slice(i + 1, end);
          buf = buf.slice(end);
          if (type === 2) { if (body[1] !== 0) return ws.close(); ws.send(packet(0x82, [0, 1, ...text(topic(this.me)), 0])); }
          else if (type === 9) ready();
          else if (type === 3) this.got(new TextDecoder().decode(body.slice(2 + body[0] * 256 + body[1])));
        }
      };
    }
    again() { if (!this.dead) this.timer = setTimeout(() => this.open(), Math.min(15000, 1000 * 2 ** this.tries++)); }
    send(to, note) {
      if (!this.up) return;
      this.ws.send(packet(0x30, [...text(topic(to)), ...new TextEncoder().encode(note)]));
    }
    close() { this.dead = true; clearTimeout(this.timer); clearInterval(this.beat); try { this.ws?.close(); } catch (e) {} }
  }
  const topic = (who) => 'raku/collab1/' + who;
  const text = (s) => { const b = new TextEncoder().encode(s); return [b.length >> 8, b.length & 255, ...b]; };
  function packet(head, body) {
    const len = []; let n = body.length;
    do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; len.push(b); } while (n);
    return new Uint8Array([head, ...len, ...body]);
  }

  // ---------- the line ----------
  // on: { state(name, info), message(obj), mouse(obj), sound(meta, bytes), progress(meta, share) }
  // states: waiting (host, nobody yet) · open · lost (trying again) · failed (info says why) · closed
  class Line {
    constructor({ host, code, on, posts = POSTS, ice = ICE }) {
      Object.assign(this, { host, code, on, posts, ice });
      this.id = token();       // who I am, the whole session long
      this.peer = null;        // the current attempt or connection
      this.friend = null;      // host: id of the one person that may be in
      this.state = '';
      this.seen = new Set();
      this.out = []; this.files = []; this.part = '';
      this.start();
    }
    set(state, info) { if (this.state === 'closed' || (this.state === state && !info)) return; this.state = state; this.on.state(state, info); }

    async start() {
      const { room, key } = await keysOf(this.code);
      if (this.state === 'closed') return;
      this.room = room; this.key = key;
      this.me = this.host ? room : room + 'g' + token(8);
      this.openPosts();
      this.tick = setInterval(() => this.look(), 500);
      if (this.host) this.set('waiting'); else this.knock();
    }
    openPosts() {
      if (this.lines) return;
      this.lines = this.posts.map((p) => new Post(p, this.me, (t) => this.note(t)));
    }
    closePosts() { this.lines?.forEach((l) => l.close()); this.lines = null; }
    // the same note goes through every server; the first copy counts
    async tell(to, note) {
      const locked = await lock(this.key, { ...note, i: token(), from: this.me, id: this.id });
      this.lines?.forEach((l) => { try { l.send(to, locked); } catch (e) {} });
    }
    async note(text) {
      let m;
      try { m = await unlock(this.key, text); } catch (e) { return; } // not for us
      if (!m || this.seen.has(m.i) || this.state === 'closed') return;
      this.seen.add(m.i);
      if (this.seen.size > 5000) this.seen.clear();
      try { await this.handle(m); } catch (e) { console.warn('collab:', e.message); }
    }
    async handle(m) {
      const p = this.peer;
      if (this.host) {
        if (m.t === 'knock') {
          const held = this.state === 'open' || this.state === 'lost' || (p && !p.failed && performance.now() - p.born < 15000);
          if (this.friend && this.friend !== m.id && held) return this.tell(m.from, { t: 'full' });
          if (p && p.id === m.id && !p.failed) {
            if (p.open && !m.back) return;                                     // an old knock that came late
            if (!p.open && performance.now() - p.born < 12000) { if (p.offer && !p.answered) this.tell(m.from, p.offer); return; }
          }
          this.friend = m.id;
          await this.call(m);
        } else if (p && m.n === p.n && m.id === p.id) {
          if (m.t === 'answer' && !p.answered) { p.answered = true; await p.pc.setRemoteDescription(m.sdp); this.flushCands(p); }
          if (m.t === 'cand') this.cand(p, m.c);
        }
      } else if (m.t === 'full') this.fail('full');
      else if (m.t === 'gone') this.fail('ended');
      else if (m.t === 'offer') {
        if (p && p.n === m.n) { if (p.answer) this.tell(m.from, p.answer); return; }
        if (p?.open && !p.failed) return;
        this.met = true;
        const q = this.newPeer(m.n);
        q.hostAt = m.from;
        q.pc.ondatachannel = (e) => this.channel(q, e.channel);
        await q.pc.setRemoteDescription(m.sdp);
        await q.pc.setLocalDescription(await q.pc.createAnswer());
        this.flushCands(q);
        await this.gathered(q);
        q.answer = { t: 'answer', n: q.n, sdp: { type: 'answer', sdp: q.pc.localDescription.sdp } };
        q.sendTo = m.from;
        this.tell(m.from, q.answer);
      } else if (m.t === 'cand' && p && p.n === m.n) this.cand(p, m.c);
    }
    cand(p, c) { if (p.pc.remoteDescription) p.pc.addIceCandidate(c).catch(() => {}); else p.early.push(c); }
    flushCands(p) { for (const c of p.early.splice(0)) this.cand(p, c); }

    newPeer(n) {
      this.dropPeer();
      const pc = new RTCPeerConnection({ iceServers: this.ice });
      const p = this.peer = { n, pc, born: performance.now(), early: [], heard: 0 };
      pc.onicecandidate = (e) => { if (e.candidate && p.sendTo) this.tell(p.sendTo, { t: 'cand', n: p.n, c: e.candidate.toJSON() }); }; // later ones go one by one
      pc.onconnectionstatechange = () => { if (p === this.peer && pc.connectionState === 'failed') this.lost(p); };
      return p;
    }
    gathered(p) { // most addresses are known right away: don't wait long for the rest
      return new Promise((r) => {
        if (p.pc.iceGatheringState === 'complete') return r();
        p.pc.addEventListener('icegatheringstatechange', () => p.pc.iceGatheringState === 'complete' && r());
        setTimeout(r, 1200);
      });
    }
    async call(m) {
      const p = this.newPeer(token(6));
      p.id = m.id;
      this.channel(p, p.pc.createDataChannel('main'));
      this.channel(p, p.pc.createDataChannel('mouse', { ordered: false, maxRetransmits: 0 }));
      this.channel(p, p.pc.createDataChannel('sounds'));
      await p.pc.setLocalDescription(await p.pc.createOffer());
      await this.gathered(p);
      if (p !== this.peer) return;
      p.offer = { t: 'offer', n: p.n, sdp: { type: 'offer', sdp: p.pc.localDescription.sdp } };
      p.sendTo = m.from;
      this.tell(m.from, p.offer);
    }
    channel(p, ch) {
      p[ch.label] = ch;
      ch.binaryType = 'arraybuffer';
      ch.onopen = () => {
        if (p !== this.peer || p.open || !['main', 'mouse', 'sounds'].every((k) => p[k]?.readyState === 'open')) return;
        p.open = true; p.heard = performance.now();
        this.out = []; this.part = ''; this.files = []; this.sending = null;
        this.flow = { sent: 0, got: 0, room: 65536, marks: [] };
        if (!this.host) this.closePosts(); // not needed until the line breaks
        this.since = 0;
        this.set('open', { again: !!this.was });
        this.was = true;
      };
      ch.onclose = () => { if (p === this.peer && p.open) this.lost(p); };
      ch.bufferedAmountLowThreshold = 262144;
      ch.onbufferedamountlow = () => { if (ch.label === 'main') this.pump(); };
      let file = null, took = 0, said = 0;
      ch.onmessage = (e) => {
        if (p !== this.peer) return;
        p.heard = performance.now();
        if (ch.label === 'mouse') { try { this.on.mouse(JSON.parse(e.data)); } catch (_) {} return; }
        if (ch.label === 'sounds') {
          if (e.data[0] === '#') { this.arrived(+e.data.slice(1)); return; }
          if (typeof e.data === 'string') {
            const meta = JSON.parse(e.data);
            file = meta.size > 0 && meta.size < 1.5e9 ? { meta, data: new Uint8Array(meta.size), at: 0 } : null;
          } else {
            const u8 = new Uint8Array(e.data);
            took += u8.length;
            if (took - said >= 32768 || !file || file.at + u8.length >= file.data.length) { said = took; try { ch.send('#' + took); } catch (_) {} }
            if (!file) return;
            if (file.at + u8.length > file.data.length) { file = null; return; }
            file.data.set(u8, file.at); file.at += u8.length;
            this.on.progress(file.meta, file.at / file.data.length);
            if (file.at === file.data.length) { const f = file; file = null; this.on.sound(f.meta, f.data); }
          }
          return;
        }
        const s = e.data;
        if (s === '.') return; // just to say: still here
        this.part += s.slice(1);
        if (this.part.length > 4e8) { this.part = ''; return; }
        if (s[0] === '+') return;
        const all = this.part; this.part = '';
        let m; try { m = JSON.parse(all); } catch (_) { return; }
        this.on.message(m);
      };
    }

    // ---------- sending ----------
    send(obj) {
      if (this.state !== 'open') return;
      const s = JSON.stringify(obj);
      for (let i = 0; i < s.length; i += 40000) this.out.push((i + 40000 < s.length ? '+' : '=') + s.slice(i, i + 40000));
      this.pump();
    }
    pump() {
      const ch = this.peer?.main;
      while (this.out.length && ch?.readyState === 'open' && ch.bufferedAmount < 1e6) ch.send(this.out.shift());
    }
    mouse(obj) { const ch = this.peer?.mouse; if (this.state === 'open' && ch?.readyState === 'open' && ch.bufferedAmount < 20000) ch.send(JSON.stringify(obj)); }
    sendSound(meta, bytes) { this.files.push({ meta: { ...meta, size: bytes.byteLength }, data: new Uint8Array(bytes) }); this.pumpFiles(); }
    // Sounds may not crowd out the rest: only about a fifth of a second of them is
    // on its way at any time, so play, edits and the mouse always get through fast.
    arrived(total) {
      const f = this.flow, now = performance.now();
      f.got = total;
      f.marks.push([now, total]);
      while (f.marks.length > 2 && now - f.marks[0][0] > 1000) f.marks.shift();
      const [t0, b0] = f.marks[0], perSecond = (total - b0) / Math.max(0.03, (now - t0) / 1000);
      f.room = Math.max(65536, Math.min(400000, perSecond * 0.2 + 32768));
      this.pumpFiles();
    }
    pumpFiles() {
      const ch = this.peer?.sounds, f0 = this.flow;
      while (ch?.readyState === 'open' && f0.sent - f0.got < f0.room) {
        // evenly spread, 2.5 MB a second at most: bursts get lost on the way, and then everything stands still
        const now = performance.now();
        f0.next = Math.max(f0.next || 0, now - 25);
        if (f0.next > now) { f0.timer ||= setTimeout(() => { f0.timer = 0; this.pumpFiles(); }, f0.next - now + 1); return; }
        if (!this.sending) {
          this.sending = this.files.shift();
          if (!this.sending) return;
          this.sending.at = 0;
          ch.send(JSON.stringify(this.sending.meta));
        }
        const f = this.sending, end = Math.min(f.data.length, f.at + 16000);
        ch.send(f.data.slice(f.at, end));
        f0.sent += end - f.at;
        f0.next += (end - f.at) / 2500;
        f.at = end;
        if (end === f.data.length) this.sending = null;
      }
    }

    // ---------- keeping it alive ----------
    look() {
      const now = performance.now(), p = this.peer;
      if (p?.open) {
        if (now - (this.beatAt || 0) > 1500) { this.beatAt = now; try { if (p.main.bufferedAmount < 1e6) p.main.send('.'); } catch (e) {} }
        if (now - p.heard > 8000) this.lost(p);
      }
      if (this.state === 'lost' && now - this.since > 60000) { if (this.host) { this.friend = null; this.dropPeer(); this.set('waiting', { left: true }); } else this.fail('lost'); }
    }
    lost(p) {
      if (p !== this.peer || p.failed) return;
      p.failed = true;
      if (!p.open) return; // an attempt that failed: the next knock starts another
      this.since = performance.now();
      this.set('lost');
      if (!this.host) { this.openPosts(); this.knock(); }
    }
    // guest: ask the host to call, until it works
    async knock() {
      const me = this.knocking = {}, start = performance.now();
      while (this.knocking === me && this.state !== 'closed' && this.state !== 'failed') {
        if (this.peer?.open && !this.peer.failed) return;
        const p = this.peer, busy = p && !p.failed && performance.now() - p.born < 15000;
        if (this.lines?.some((l) => l.up) && !busy) this.tell(this.room, { t: 'knock', back: !!this.was });
        if (!this.was) {
          const t = performance.now() - start;
          if (t > 12000 && !this.lines?.some((l) => l.up)) return this.fail('offline');
          if (t > 20000 && !this.met) return this.fail('nobody');
          if (t > 50000) return this.fail('blocked');
        }
        await wait(this.lines?.some((l) => l.up) ? 1500 : 200);
      }
    }
    dropPeer() { const p = this.peer; this.peer = null; if (p) { try { p.pc.close(); } catch (e) {} } }
    fail(why) { if (this.state === 'failed' || this.state === 'closed') return; this.set('failed', { why }); this.close(true); }
    // the other person said goodbye: the host's door stays open for a new guest
    release() { this.friend = null; this.dropPeer(); this.was = false; this.set('waiting', { left: true }); }
    close(quiet) {
      if (this.state === 'closed') return;
      clearInterval(this.tick); this.knocking = null;
      if (quiet) this.state = 'closed'; else this.set('closed');
      setTimeout(() => { this.dropPeer(); this.closePosts(); }, 300); // let a goodbye get out
    }
  }

  window.RakuNet = { Line, newCode, readCode, LETTERS };
})();
