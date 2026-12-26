// ===== Looking for plugins in the folders you picked =====
// Several threads read folders side by side. Three things make it quick:
//   1. games, other programs and Windows itself are left out, whole folders at once
//   2. only .vst3, .clap and .dll files are opened, and of those only a few bytes
//   3. what a file turned out to be is remembered, so the next scan opens only new ones
// What counts as a plugin: the file has the way in that a VST3, CLAP or VST (1 and 2)
// must have. A .dll of a game or a program doesn't.
const { Worker } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');

// runs in each thread: reads folders, answers with what is in them
function reader() {
  const { parentPort, workerData } = require('worker_threads');
  const fs = require('fs');
  const path = require('path');
  let known = new Map(); // file → [size, changed, what it is], from the scans before
  try { const m = JSON.parse(fs.readFileSync(workerData, 'utf8')); if (m.v === 1) known = new Map(m.files); } catch (_) {}
  const TYPES = { '.dll': 'VST2', '.vst3': 'VST3', '.clap': 'CLAP' };
  const head = Buffer.allocUnsafe(4096);

  // ---- folders with nothing for music in them
  const names = (s) => new Set(s.split('|'));
  const SKIP = names('$recycle.bin|system volume information|winsxs|windows.old|perflogs|recovery|msocache|package cache|windowsapps|windows kits|windows nt|windows defender|windows defender advanced threat protection|windows mail|windows media player|windows photo viewer|windows security|windows sidebar|windowspowershell|internet explorer|modifiablewindowsapps|reference assemblies|microsoft|microsoft office|microsoft visual studio|microsoft vs code|microsoft sdks|microsoft.net|dotnet|microsoft onedrive|edgewebview|'
    + 'steam|steamapps|steamlibrary|epic games|riot games|xboxgames|battle.net|blizzard|gog galaxy|gog games|origin games|ea games|electronic arts|ubisoft|rockstar games|games|my games|saved games|minecraft launcher|curseforge|roblox|unity|unity hub|unreal engine|'
    + 'google|mozilla firefox|bravesoftware|opera software|discord|zoom|nodejs|node_modules|site-packages|__pycache__|java|git|docker|blender foundation|nvidia|nvidia corporation|amd|intel|realtek|locallow|temp|inetcache');
  // these lie next to a game, or to a program that is a web page inside
  const FOREIGN = names('unityplayer.dll|unitycrashhandler64.exe|unitycrashhandler32.exe|gameassembly.dll|steam_api.dll|steam_api64.dll|steam_appid.txt|steam_emu.ini|eossdk-win64-shipping.dll|data.win|icudtl.dat|chrome_100_percent.pak|libcef.dll|jvm.dll|monobleedingedge|.egstore|manifest_nonufsfiles_win64.txt|manifest_ufsfiles_win64.txt');
  const GAME_FILE = /\.(pak|pck|vpk|wad|bsp|uasset|forge|rpf|big)$/;
  // a folder that is for plugins, by its name: nothing in there is left out
  const MUSIC = /(^|[\\/ _.-])(vst\d*s?|clap)(?=$|[\\/ _.-]|plug)/i;
  function foreign(list) {
    let exe = false, game = false;
    const low = list.map((e) => e.name.toLowerCase());
    for (const n of low) {
      if (n.endsWith('.vst3') || n.endsWith('.clap')) return false;
      if (n.endsWith('.exe')) exe = true;
      else if (GAME_FILE.test(n)) game = true;
    }
    if (low.some((n) => FOREIGN.has(n))) return true;
    return exe && (game || low.some((n) => n.endsWith('_data') && low.includes(n.slice(0, -5) + '.exe')));
  }
  // parts of Windows and of toolkits that come with every other program
  const COMMON_DLL = /^(api-ms-|ext-ms-|msvc|vcruntime|vccorlib|vcomp|concrt|ucrtbase|mfc\d|atl\d|d3d|dxcompiler|dxil|qt[56]|system\.|microsoft\.|mono-2|monoposix|unityplayer|steam_api|steamclient|libcrypto|libssl|libcurl|ssleay|libeay|zlib|sqlite|avcodec|avformat|avutil|swscale|swresample|opengl32|libegl|libgles|vulkan-|sdl\d|glew32|glfw|fmod|bink2|physx|nvapi|openal|python\d)/;

  // → 'x64', 'x86', '' (no plugin), or undefined when it can't be read right now
  function look(file, ext) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const n = fs.readSync(fd, head, 0, 4096, 0);
      if (n < 64 || head.readUInt16LE(0) !== 0x5a4d) return '';
      const pe = head.readUInt32LE(0x3c);
      if (pe + 26 > n || head.readUInt32LE(pe) !== 0x4550) return '';
      const machine = head.readUInt16LE(pe + 4), arch = machine === 0x8664 ? 'x64' : machine === 0x14c ? 'x86' : '';
      if (!arch) return '';
      // the names it offers to other programs
      const opt = pe + 24, dirs = opt + (head.readUInt16LE(opt) === 0x20b ? 112 : 96);
      if (dirs + 8 > n) return '';
      const at = head.readUInt32LE(dirs), size = Math.min(head.readUInt32LE(dirs + 4), 1 << 20);
      if (!at || !size) return '';
      let s = opt + head.readUInt16LE(pe + 20);
      for (let i = head.readUInt16LE(pe + 6); i > 0 && s + 40 <= n; i--, s += 40) {
        const va = head.readUInt32LE(s + 12), raw = head.readUInt32LE(s + 16);
        if (at < va || at >= va + Math.max(raw, head.readUInt32LE(s + 8))) continue;
        const buf = Buffer.allocUnsafe(size), got = fs.readSync(fd, buf, 0, size, head.readUInt32LE(s + 20) + at - va);
        const has = (name) => buf.subarray(0, got).includes('\0' + name + '\0', 0, 'latin1');
        if (ext === '.vst3') return has('GetPluginFactory') ? arch : '';
        if (ext === '.clap') return has('clap_entry') ? arch : '';
        if (has('VSTPluginMain')) return arch;
        // VST 1 and early VST 2 only have "main", as other files can too: those also carry the mark 'VstP'
        return has('main') && fs.fstatSync(fd).size < 1 << 28 && fs.readFileSync(file).includes('PtsV') ? arch : '';
      }
      return '';
    } catch (_) { return undefined; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
  }
  const bundle = (full) => (fs.existsSync(path.join(full, 'Contents', 'x86_64-win')) ? 'x64' : fs.existsSync(path.join(full, 'Contents', 'x86-win')) ? 'x86' : '');

  parentPort.on('message', (dirs) => {
    const found = [], more = [], learned = [];
    const plugin = (name, full, type, arch) => { if (arch) found.push({ name, path: full, type, arch }); };
    for (const { dir, depth } of dirs) {
      // a VST3 can be a folder with the real file inside
      if (/\.vst3$/i.test(dir) && fs.existsSync(path.join(dir, 'Contents'))) { plugin(path.basename(dir).slice(0, -5), dir, 'VST3', bundle(dir)); continue; }
      let list;
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
      const music = MUSIC.test(dir), top = path.dirname(dir) === dir;
      if (depth && !music && foreign(list)) continue; // (the folder you picked yourself always counts)
      const appdata = /[\\/]appdata([\\/]local)?$/i.test(dir);
      for (const ent of list) {
        const full = path.join(dir, ent.name), low = ent.name.toLowerCase(), dot = low.lastIndexOf('.'), ext = dot > 0 ? low.slice(dot) : '';
        let isDir = ent.isDirectory(), real;
        if (ent.isSymbolicLink()) try { isDir = fs.statSync(full).isDirectory(); if (isDir) real = fs.realpathSync(full); } catch (_) { continue; }
        if (isDir) {
          if (depth > 30) continue;
          if (!music && (SKIP.has(low) || low[0] === '.' || (top && low === 'windows') || (appdata && low !== 'local' && low !== 'programs'))) continue;
          more.push({ dir: full, depth: depth + 1, real, music: music || MUSIC.test(ent.name) });
        } else if (TYPES[ext] && !(ext === '.dll' && !music && COMMON_DLL.test(low))) {
          let st;
          try { st = fs.statSync(full); } catch (_) { continue; }
          const k = known.get(full);
          let arch = k && k[0] === st.size && k[1] === st.mtimeMs ? k[2] : undefined;
          if (arch === undefined) {
            arch = look(full, ext);
            if (arch !== undefined) learned.push([full, [st.size, st.mtimeMs, arch]]);
          }
          plugin(ent.name.slice(0, dot), full, TYPES[ext], arch);
        }
      }
    }
    parentPort.postMessage({ found, more, learned });
  });
}

// → { done: Promise of { plugins, stopped }, stop() }.  memory: the file to remember in
function scanPlugins(folders, tell, memory) {
  const most = Math.max(4, Math.min(16, os.cpus().length)), threads = [], idle = [];
  const queue = [], first = [], seen = new Set(), found = [], had = new Set(); // first: folders with VST or CLAP in their name
  const learned = new Map();
  let busy = 0, failed = 0, over = false, finish, fail, told = 0;
  const done = new Promise((r, f) => { finish = r; fail = f; });
  const end = (stopped) => {
    if (over) return;
    over = true;
    for (const t of threads) t.terminate();
    if (learned.size && memory) {
      let files = [];
      try { const m = JSON.parse(fs.readFileSync(memory, 'utf8')); if (m.v === 1) files = m.files.filter(([f]) => !learned.has(f)); } catch (_) {}
      try { fs.writeFileSync(memory + '.new', JSON.stringify({ v: 1, files: [...files, ...learned].slice(-60000) })); fs.renameSync(memory + '.new', memory); } catch (_) {}
    }
    found.sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
    finish({ plugins: found, stopped });
  };
  // every folder once, however you get there
  const add = ({ dir, depth, real, music }) => {
    const key = (real || dir).toLowerCase();
    if (!seen.has(key)) { seen.add(key); (music ? first : queue).push({ dir, depth }); }
  };
  const give = () => {
    while ((first.length || queue.length) && !over) {
      if (!idle.length) {
        if (threads.length >= most) return;
        start();
      }
      const from = first.length ? first : queue;
      const t = idle.pop(), n = Math.max(1, Math.min(32, Math.ceil(from.length / most)));
      t.busy = true; busy++;
      t.postMessage(from.splice(-n));
    }
    if (!busy && !first.length && !queue.length) end(false);
  };
  const start = () => {
    const t = new Worker(`(${reader})()`, { eval: true, workerData: memory || '' });
    threads.push(t); idle.push(t);
    t.on('message', (m) => {
      if (over) return;
      t.busy = false; busy--; idle.push(t);
      for (const p of m.found) { const k = p.path.toLowerCase(); if (!had.has(k)) { had.add(k); found.push(p); } }
      for (const [file, what] of m.learned) learned.set(file, what);
      m.more.forEach(add);
      const now = Date.now();
      if (now - told > 80) { told = now; tell({ found: found.length }); }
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
