// ===== Looking for plugins in the folders you picked =====
// Several threads read folders side by side, so a big collection takes seconds
// at most and the window never waits. Only real plugins count: a .dll must have
// the way in that every VST2 has, other files that come with plugins don't.
const { Worker } = require('worker_threads');
const os = require('os');
const path = require('path');

// runs in each thread: reads folders, answers with what is in them
function reader() {
  const { parentPort } = require('worker_threads');
  const fs = require('fs');
  const path = require('path');
  const TYPES = { '.dll': 'VST2', '.vst3': 'VST3', '.clap': 'CLAP' };
  const SKIP = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git', 'winsxs']);
  const head = Buffer.allocUnsafe(4096);

  // → 'x64', 'x86', 'unknown', or null: a .dll that is no plugin
  function kindOf(file, dll) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const n = fs.readSync(fd, head, 0, 4096, 0);
      const none = dll ? null : 'unknown';
      if (n < 64 || head.readUInt16LE(0) !== 0x5a4d) return none;
      const pe = head.readUInt32LE(0x3c);
      if (pe + 26 > n || head.readUInt32LE(pe) !== 0x4550) return none;
      const machine = head.readUInt16LE(pe + 4), arch = machine === 0x8664 ? 'x64' : machine === 0x14c ? 'x86' : 'unknown';
      if (!dll) return arch;
      // the names it offers to other programs
      const opt = pe + 24, dirs = opt + (head.readUInt16LE(opt) === 0x20b ? 112 : 96);
      if (dirs + 8 > n) return null;
      const at = head.readUInt32LE(dirs), size = Math.min(head.readUInt32LE(dirs + 4), 1 << 20);
      if (!at || !size) return null;
      let s = opt + head.readUInt16LE(pe + 20);
      for (let i = head.readUInt16LE(pe + 6); i > 0 && s + 40 <= n; i--, s += 40) {
        const va = head.readUInt32LE(s + 12), raw = head.readUInt32LE(s + 16);
        if (at < va || at >= va + Math.max(raw, head.readUInt32LE(s + 8))) continue;
        const names = Buffer.allocUnsafe(size), got = fs.readSync(fd, names, 0, size, head.readUInt32LE(s + 20) + at - va);
        const text = names.latin1Slice(0, got);
        return text.includes('\0VSTPluginMain\0') || text.includes('\0main\0') ? arch : null;
      }
      return null;
    } catch (_) { return dll ? null : 'unknown'; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
  }
  const bundle = (full) => (fs.existsSync(path.join(full, 'Contents', 'x86_64-win')) ? 'x64' : 'x86');

  parentPort.on('message', (dirs) => {
    const found = [], more = [];
    for (const { dir, depth } of dirs) {
      // a VST3 can be a folder with the real file inside
      if (/\.vst3$/i.test(dir)) { found.push({ name: path.basename(dir).slice(0, -5), path: dir, type: 'VST3', arch: bundle(dir) }); continue; }
      let list;
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
      const top = path.dirname(dir) === dir;
      for (const ent of list) {
        const full = path.join(dir, ent.name), low = ent.name.toLowerCase(), dot = low.lastIndexOf('.'), ext = dot > 0 ? low.slice(dot) : '';
        let isDir = ent.isDirectory(), real;
        if (ent.isSymbolicLink()) try { isDir = fs.statSync(full).isDirectory(); if (isDir) real = fs.realpathSync(full); } catch (_) { continue; }
        if (isDir) {
          if (depth < 30 && !SKIP.has(low) && !(top && low === 'windows')) more.push({ dir: full, depth: depth + 1, real });
        } else if (TYPES[ext]) {
          const arch = kindOf(full, ext === '.dll');
          if (arch) found.push({ name: ent.name.slice(0, dot), path: full, type: TYPES[ext], arch });
        }
      }
    }
    parentPort.postMessage({ found, more, at: dirs[dirs.length - 1].dir });
  });
}

// → { done: Promise of { plugins, stopped }, stop() }
function scanPlugins(folders, tell) {
  const most = Math.max(4, Math.min(16, os.cpus().length)), threads = [], idle = [];
  const queue = [], seen = new Set(), found = [], had = new Set();
  let busy = 0, failed = 0, over = false, finish, fail, told = 0;
  const done = new Promise((r, f) => { finish = r; fail = f; });
  const end = (stopped) => {
    if (over) return;
    over = true;
    for (const t of threads) t.terminate();
    found.sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
    finish({ plugins: found, stopped });
  };
  // every folder once, however you get there
  const add = ({ dir, depth, real }) => {
    const key = (real || dir).toLowerCase();
    if (!seen.has(key)) { seen.add(key); queue.push({ dir, depth }); }
  };
  const give = () => {
    while (queue.length && !over) {
      if (!idle.length) {
        if (threads.length >= most) return;
        start();
      }
      const t = idle.pop(), n = Math.max(1, Math.min(32, Math.ceil(queue.length / most)));
      t.busy = true; busy++;
      t.postMessage(queue.splice(-n));
    }
    if (!busy && !queue.length) end(false);
  };
  const start = () => {
    const t = new Worker(`(${reader})()`, { eval: true });
    threads.push(t); idle.push(t);
    t.on('message', (m) => {
      if (over) return;
      t.busy = false; busy--; idle.push(t);
      for (const p of m.found) { const k = p.path.toLowerCase(); if (!had.has(k)) { had.add(k); found.push(p); } }
      m.more.forEach(add);
      const now = Date.now();
      if (now - told > 80) { told = now; tell({ found: found.length, at: m.at }); }
      give();
    });
    // a thread that fails leaves the rest to the others
    t.on('error', (e) => {
      if (over) return;
      if (++failed > most) { over = true; for (const o of threads) o.terminate(); fail(e); return; }
      threads.splice(threads.indexOf(t), 1);
      if (idle.includes(t)) idle.splice(idle.indexOf(t), 1);
      if (t.busy) busy--;
      give();
    });
  };
  for (const f of folders) add({ dir: path.resolve(f), depth: 0 });
  give();
  return { done, stop: () => end(true) };
}
module.exports = { scanPlugins };
