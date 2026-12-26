# Raku Studio — Performance / Hardware Research (read-only)

**Status:** Research only. No code has been changed. Nothing below should be treated as approved to implement.

## 1. How the app is built (context for optimization)

Raku Studio is an Electron v33 desktop app (Node 24) with a vanilla JS/HTML/CSS frontend and a dual audio architecture:

| Layer | What it does | Lives in |
|-------|--------------|----------|
| **Native engine** | Rust realtime render thread + WASAPI transport + VST2/VST3/CLAP host | `native/raku_engine7.node` (napi addon, loaded by `src/main.js`) |
| **Web Audio fallback** | Scheduler-driven Web Audio graph (AudioContext, AnalyserNodes, GainNodes) when native engine is unavailable | `src/engine.js` |
| **Frontend render loop** | `requestAnimationFrame` frame() driving zoom, glides, scrub, drag, stroke, playback, pads, meters, EQ, painting | `src/renderer.js` |
| **IPC bridge** | Electron `ipcMain`/`ipcRenderer` + `contextBridge` exposing `window.localdaw.*` | `src/main.js`, `src/preload.js` |
| **Frontend modules** | pads.js (pattern sequencer), tempo.js (beat↔sec math), auto.js (automation curves), tools.js (select/paint/slice/stretch), listen.js (silence trim + BPM detection), sync.js/collab.js/net.js (multi-user), theme.js | `src/` |

**Key numbers from the code:**

- Native engine poll: `setInterval(..., 16)` ms in `main.js:33` — sends `rt:status` IPC every frame-ish when anything is active (playing/previewing/mic/recording/scope).
- Web Audio scheduler: `TICK_MS = 25` ms cadence (`engine.js:10`), `LOOKAHEAD_S = 0.12`.
- Render loop (`renderer.js:227` `frame()`): runs `requestAnimationFrame` whenever anything changed (`invalidate()`). Steps: zoom → glides → scrub → drag → stroke → playback → pads → meters → EQ → paint. Sleeps when nothing changes.
- Meters (`stepMeters`, `renderer.js:1746`): reads levels every frame via `engine.takeLevels()` / `engine.micLevel()`, updates every mixer strip's `clipPath`.
- Master EQ scope (`stepEq`, `renderer.js:1840`): runs a 4096-point FFT (`runFft`, `renderer.js:1809`) every frame while the scope is active — ~26 band lookups per frame plus line/hold smoothing.
- Waveform painting (`paintClips`, `renderer.js:447`): per visible clip per frame, computes min/max peaks over the visible range with `wave.range()` and draws a canvas path. Has a 6 ms per-frame time budget that defers to next frame (`pending = true`).
- Autosave: `setInterval(..., 120000)` ms, serializes whole project (`serialize()`) every 2 minutes while dirty.
- Collab tick: `setInterval(tick, 50)` ms (`collab.js:485`) when a session is open — flushes sync diffs, sends mouse position throttled to ~30 Hz, keep-pace pings every 2 s.
- BPM detection (`listen.js:findBpm`): FFT-based (1024-point), chunked with `await breathe()` (setTimeout) every 7 ms so it doesn't freeze the UI. Runs on demand only.
- Offline export (`engine.js:renderProject`): OfflineAudioContext + vendored libflac WASM with `setTimeout` chunked yields.

## 2. Hot paths identified (where CPU time actually goes)

### A. The render loop runs every frame while *anything* is animating

`frame()` is driven by `invalidate()`, which is called from a very large number of places: every mouse move during drags/strokes/glides, every playback frame, every meter update, every EQ frame, every scroll, every zoom, every automation ride update (`paintRides`), every collab mouse broadcast, etc.

The loop itself is cheap when idle (returns `false` quickly and `view.raf` is cleared), but anything continuous — playback, meters, EQ scope, a drag, an automation ride being written — keeps it spinning at 60 Hz.

**Most expensive per-frame work inside the loop:**

1. **EQ FFT (`stepEq`, `renderer.js:1840`)**: 4096-point radix-2 FFT in pure JS every frame while the master scope canvas exists. ~4096 × 12 iterations ≈ 50k butterfly operations per frame, plus 26 `bandDb` integrations and line/hold smoothing for 160 points. This runs on *every* `invalidate()` cycle while the EQ view or scope strip is open, even if audio is silent (it returns early only when `!src && eq.quiet && canvas._drawn`).
2. **Meters (`stepMeters`, `renderer.js:1746`)**: queries every mixer strip's `.meter-fill` element via `document.querySelectorAll` *every frame* (line 1748), then sets `clipPath` on each. DOM queries + style writes per frame for every track.
3. **Waveform painting (`paintClips` / `drawClip`, `renderer.js:447`)**: per visible clip, reads `wave.range()` peaks and fills a canvas path. Clips cache by a `key` string and skip redraw when nothing changed, but zoom/scroll changes invalidate all visible clips at once. The 6 ms frame budget defers work but doesn't reduce it.
4. **Automation lanes (`paintLanes`, `auto.js:250`)**: per visible auto-row, rebuilds a `Path2D` and draws dots for every visible point. Cached by a `key` string but invalidated on scroll/zoom.
5. **Playhead + rides (`stepPlayback` + `paintRides`, `renderer.js:1725` / `auto.js:195`)**: `paintRides` queries `.can-ride` elements every frame and calls `autoAt` per element while playing.

### B. IPC traffic from the native engine poll

`main.js:33` runs every 16 ms and posts `rt:status` to the renderer whenever the engine is active. That message carries meters, scope data (4096 floats), beat position, and ended flags. The renderer's `engine.onTick` (`renderer.js:1792`) calls `invalidate()` whenever `micIsOn || previewing || scope` — so the native meter push alone can keep the render loop spinning at 60 Hz even when the user is doing nothing.

### C. Whole-project serialization

`renderTimeline()` (`renderer.js:526`) rebuilds the entire timeline DOM (`tl.replaceChildren(...)`) and creates a `<canvas>` per clip on every call. It's called from a lot of places (track add/remove, clip add, undo, automation changes, etc.). The project state is also fully serialized (`serialize()`) for autosave every 2 minutes and for collab sync diffs (`sync.js:table()` walks the whole project).

### D. BPM detection (on demand, but heavy)

`findBpm` (`listen.js:76`) runs a 1024-point FFT over up to 200 seconds of audio in 12 ms hops, four frequency bands, plus autocorrelation over up to ~8 seconds of lags, plus a fine BPM search. It's chunked with `setTimeout` yields so it doesn't freeze, but it's still significant CPU on long files — and it runs per-file on demand.

### E. Memory growth vectors

- `samples` Map in `engine.js` holds decoded `AudioBuffer`s plus stretched copies (kept to last 6 via `forgetCopies`).
- `copies` array holds stretched audio buffers (up to 6 retained).
- `fxStates` Map holds plugin parameter states.
- `padRevs` Map grows with every pad change (integer counter, unbounded but tiny).
- `view.clips` / `view.lanes` are rebuilt on every `renderTimeline()`; old canvases are GC'd when replaced.

## 3. Hardware-specific opportunities

### CPU (the main bottleneck)
- **Single-threaded JS**: The render loop, EQ FFT, BPM detection, and waveform painting all run on the main thread. Electron's renderer process shares the main thread with UI, IPC handling, and the Web Audio fallback scheduler. Nothing here uses Web Workers.
- **No GPU acceleration**: All drawing is Canvas 2D (`fitCanvas` → `getContext('2d')`). No WebGL, no OffscreenCanvas. For a DAW this is usually fine, but the per-frame EQ FFT + meters + waveforms on a high-DPI screen (devicePixelRatio scaling in `fitCanvas`) adds up.
- **Native engine offload**: The Rust engine already does realtime rendering on a separate thread — that's the good path. The Web Audio fallback (`engine.js`) runs the scheduler + mixer on the main thread via `setInterval(schedulerTick, 25)` and `OfflineAudioContext` for export.

### RAM
- Audio buffers are kept in memory (`samples` Map + stretched `copies`). Long recordings or many stretched clips increase footprint. The 6-copy LRU in `forgetCopies` helps but stretched versions of long files can be large.
- `fxStates` and `shared` (collab) Maps grow with plugin slots.

### Disk / I/O
- Autosave serializes the whole project every 2 minutes — blocking-ish JSON.stringify + IPC to main process.
- Plugin scanning (VST2/VST3/CLAP) happens up front; kit scanning reads folders via IPC.
- libflac WASM export is chunked with setTimeout yields (already well-behaved).

### Multi-core
- Electron main process, renderer process, and the native Rust render thread are already separate processes/threads. But the JS side (render loop, FFT, BPM detection) is single-threaded. Web Workers could offload the EQ FFT and BPM detection.

## 4. Prioritized optimization recommendations (read-only, not yet implemented)

### Tier 1 — Highest impact, lowest risk

**1. Throttle the meter loop instead of every frame**
`stepMeters` queries DOM and sets styles every `invalidate()` cycle. Meters don't need 60 Hz; 15–30 Hz is plenty for visual metering. Options:
- Clamp meter updates to a max cadence (e.g. update every 2nd–4th frame, or time-based ~30 Hz).
- Only `querySelectorAll` the meter elements once and cache the node list, invalidating on track count changes.
- Skip `clipPath` writes when the value hasn't meaningfully changed (already partially done via `_cut` check, but the DOM query happens before that check).

**2. Gate the EQ FFT behind "actively visible + audio present"**
`stepEq` runs the 4096-point FFT every frame while the scope strip or EQ window is open, even in silence. Improvements:
- Skip `runFft` entirely when `!src` and not `hot` and not `eqWin` (early return before the FFT).
- Lower the FFT cadence when the EQ window is closed (master strip scope is small and less critical).
- Consider computing the FFT at a lower rate (e.g. 20 Hz) and interpolating the bar heights between frames.

**3. Cache DOM lookups in hot paths**
`stepMeters` does `document.querySelectorAll('#mixer .meter-fill')` every frame. `renderMixer` and `renderTrackHeaders` rebuild whole DOM trees frequently. Caching strip elements and updating in place (as `syncTrackUi` partially does) reduces GC pressure.

### Tier 2 — Medium impact

**4. Offload EQ FFT and BPM detection to Web Workers**
- `runFft` (4096-point FFT) is pure math, no DOM access — ideal for a Worker.
- `findBpm` in `listen.js` is already chunked but blocks the main thread in bursts; a Worker would keep the UI smooth during detection.
- Requires moving `fft` buffers and `bandDb` logic into a Worker with `postMessage` transfers.

**5. Reduce render-loop wake-ups from the native IPC poll**
The 16 ms poll in `main.js` sends `rt:status` whenever anything is active, and the renderer's `onTick` calls `invalidate()` on `scope`. If only meters are moving (no scope), the renderer could throttle meter-driven invalidates (see #1). Alternatively the native side could send meter updates at a lower cadence than scope updates.

**6. Debounce/throttle `renderTimeline()` full rebuilds**
`renderTimeline()` replaces all timeline DOM and creates canvases for every clip. Called from many edit paths. For small edits (one clip moved), consider updating that clip's element in place instead of a full rebuild. The `syncTrackUi` pattern (in-place class toggles) shows this approach works elsewhere in the codebase.

**7. Cap waveform painting work per frame**
`paintClips` already has a 6 ms budget that defers to next frame. Could also:
- Lower the `MARGIN` (260 px) when zoomed out.
- Skip repainting clips whose `key` and visible range haven't changed (already cached via `v.drawn`).

### Tier 3 — Lower impact / longer-term

**8. WebGL or GPU-accelerated waveforms**
Canvas 2D is fine for current clip counts, but dense timelines with many clips could benefit from batched GPU drawing. Higher complexity, bigger change.

**9. Stretch / sample memory management**
Stretched copies (`copies` array, up to 6) plus decoded buffers in `samples`. For long sessions this is the main RAM growth. Could add an explicit "purge unused sounds" or LRU based on total bytes, not just count.

**10. Autosave optimization**
Full `serialize()` every 2 minutes. For large projects this is noticeable. Could diff-based save or save only dirty sections — but `serialize()` is used by collab sync too, so changes ripple.

**11. Native engine: prefer it over Web Audio fallback**
The Rust engine already runs off-main-thread. Ensure the app detects and uses it by default, and only falls back to Web Audio when it's missing. The "audio engine is missing" bug (already fixed via `asarUnpack`) was about this path being broken in production.

## 5. What I'd recommend doing first

If you want to proceed, I'd suggest tackling in this order:

1. **Meter throttling + DOM caching** (Tier 1, quick win, low risk)
2. **EQ FFT gating / lower cadence** (Tier 1, big per-frame savings when EQ/scope is open)
3. **Web Worker for FFT / BPM** (Tier 2, bigger change but keeps UI smooth)

None of these touch the native Rust engine or the audio rendering path, so they're safe from an audio-correctness standpoint.

## 6. Files I read during this research

`src/renderer.js` (4140 lines — full), `src/engine.js` (1429 lines — full), `src/main.js`, `src/preload.js`, `src/pads.js` (full), `src/tempo.js`, `src/auto.js`, `src/tools.js`, `src/listen.js`, `src/sync.js`, `src/collab.js`, `src/net.js`, `src/theme.js`, `src/stock.js`, `src/index.html`, `src/styles.css`, `package.json`

No changes were made to any file. Want me to implement any of the Tier 1 items, or would you like me to dig deeper into a specific area first?