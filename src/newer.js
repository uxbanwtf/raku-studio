// ===== The installed app: starting a newer version of itself =====
// An installed Raku can't change its own files. An update is put in a folder of
// its own (AppData\Roaming\…\app\<name>), complete, and from then on Raku starts
// from there. It goes back to what was installed when a newer installer was used,
// or when the new files fail to start.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const home = path.join(app.getPath('userData'), 'app');
const note = path.join(home, 'current.json');   // { dir, sha, over, tries }
const read = () => { try { return JSON.parse(fs.readFileSync(note, 'utf8')); } catch (_) { return null; } };
const write = (j) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(note + '.new', JSON.stringify(j)); fs.renameSync(note + '.new', note); };
const forget = () => { try { fs.rmSync(note, { force: true }); } catch (_) {} };

// what the installer brought: another installer, another name
const installed = global.rakuInstalled ||= (() => {
  if (!app.isPackaged) return null;
  const h = crypto.createHash('sha1');
  for (const f of ['main.js', 'renderer.js', 'engine.js', 'index.html', 'styles.css']) try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch (_) {}
  return h.digest('hex');
})();

// true: the newer version is running, so the installed one has nothing to do
function takeOver() {
  if (!installed || global.rakuNewer) return false;
  const now = read();
  if (!now) return false;
  const root = path.join(home, String(now.dir));
  if (now.over !== installed || !/^[\w-]+$/.test(now.dir) || now.tries >= 3 || !fs.existsSync(path.join(root, 'src', 'main.js'))) { forget(); return false; }
  try { write({ ...now, tries: (now.tries || 0) + 1 }); } catch (_) {}
  global.rakuNewer = now;
  try { require(path.join(root, 'src', 'main.js')); return true; } catch (e) {
    forget(); // the installed one takes its place
    app.relaunch(); app.exit(0);
    return true;
  }
}
// the window is up: this version works. Older ones can go
function itWorks() {
  if (!installed) return;
  const now = read();
  if (now?.tries) try { write({ ...now, tries: 0 }); } catch (_) {}
  try { for (const d of fs.readdirSync(home)) if (d !== now?.dir && fs.statSync(path.join(home, d)).isDirectory()) fs.rmSync(path.join(home, d), { recursive: true, force: true }); } catch (_) {}
}
// a second start while Raku is already open is not a failed one
function wasOpen() { const now = read(); if (now?.tries) try { write({ ...now, tries: 0 }); } catch (_) {} }
// files: [{ name, data }], a complete app
function install(sha, files) {
  const dir = sha.slice(0, 10) + '-' + Date.now(), root = path.join(home, dir);
  try {
    for (const f of files) { const p = path.join(root, f.name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, f.data); }
    write({ dir, sha, over: installed, tries: 0 });
  } catch (e) { fs.rmSync(root, { recursive: true, force: true }); throw e; }
}
module.exports = { installed, takeOver, itWorks, wasOpen, install, running: () => global.rakuNewer?.sha || null };
