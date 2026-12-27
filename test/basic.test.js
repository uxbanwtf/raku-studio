// Raku Studio — basic test suite
// Runs in Node (no Electron/DOM required). Tests pure logic and version consistency.
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

function read(p) { return readFileSync(p, 'utf8'); }

test('package.json version matches main.js APP_VERSION source', () => {
  const pkg = JSON.parse(read('package.json'));
  const main = read('src/main.js');
  const pkgVersion = pkg.version;
  assert.ok(main.includes("require(path.join(__dirname, '..', 'package.json'))"), 'main.js reads version from package.json');
  assert.strictEqual(pkgVersion, '1.1.0', 'package.json version is 1.1.0');
});

test('renderer.js reconciles version from main.js via IPC', () => {
  const renderer = read('src/renderer.js');
  assert.ok(renderer.includes('window.localdaw.appVersion'), 'renderer fetches version via localdaw appVersion IPC');
  assert.ok(renderer.includes('loadAppVersion'), 'renderer has loadAppVersion function');
});

test('main.js gates status poll on meterTarget when idle', () => {
  const main = read('src/main.js');
  assert.ok(main.includes('meterTarget'), 'main.js references meterTarget');
  assert.ok(main.includes('rt:setMeterTarget'), 'main.js handles rt:setMeterTarget IPC');
  assert.ok(main.includes('tick++ % 64'), 'main.js throttles to heartbeat when idle');
});

test('main.js only captures meters when meterTarget && showing', () => {
  const main = read('src/main.js');
  assert.ok(main.includes('wantMeters'), 'main.js computes wantMeters');
  assert.ok(main.includes('meterTarget && showing'), 'main.js gates meters on meterTarget && showing');
});

test('renderer.js calls meterTarget on transport state changes', () => {
  const renderer = read('src/renderer.js');
  const count = (renderer.match(/meterTarget\(\)/g) || []).length;
  assert.ok(count >= 5, `meterTarget() called ${count} times (expected >= 5)`);
});

test('fxhost.rs exposes fx_reset for dead-instance recovery', () => {
  const fxhost = read('native/src/fxhost.rs');
  assert.ok(fxhost.includes('pub fn fx_reset'), 'fxhost.rs exports fx_reset');
  assert.ok(fxhost.includes('dead.swap(false'), 'fx_reset clears the dead flag');
});

test('vsthost.rs contains shared host callback', () => {
  const vsthost = read('native/src/vsthost.rs');
  assert.ok(vsthost.includes('pub unsafe extern "C" fn host_callback'), 'vsthost.rs defines shared host_callback');
  assert.ok(vsthost.includes('pub static HOST_DATA'), 'vsthost.rs shares HOST_DATA static');
  assert.ok(vsthost.includes('pub static TIME_INFO'), 'vsthost.rs shares TIME_INFO static');
});

test('lib.rs imports host_callback from vsthost', () => {
  const lib = read('native/src/lib.rs');
  assert.ok(lib.includes('mod vsthost;'), 'lib.rs declares vsthost module');
  assert.ok(lib.includes('use vsthost::'), 'lib.rs imports from vsthost');
  assert.ok(!lib.includes('unsafe extern "C" fn host_callback('), 'lib.rs no longer defines its own host_callback');
});

test('fxhost.rs imports host_callback from vsthost', () => {
  const fxhost = read('native/src/fxhost.rs');
  assert.ok(fxhost.includes('use crate::vsthost::'), 'fxhost.rs imports from crate::vsthost');
  assert.ok(!fxhost.includes('unsafe extern "C" fn fx_host_callback('), 'fxhost.rs no longer defines its own fx_host_callback');
});

test('.gitignore excludes native .node binaries', () => {
  const gitignore = read('.gitignore');
  assert.ok(gitignore.includes('native/*.node'), '.gitignore ignores native/*.node');
});
