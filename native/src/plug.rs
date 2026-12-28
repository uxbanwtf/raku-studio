// ===== Plugin host: VST2, VST3 and CLAP behind one interface =====
//
// Threads
//   plugin thread — owns every plugin: loading, windows, settings, closing. It
//                   runs its own Windows message loop, so a slow plugin never
//                   freezes the studio window.
//   audio thread  — only calls process() / idle_audio(). A per-instance gate
//                   keeps it out while settings are being swapped.
//
// JS never waits on the plugin thread directly: engine.rs turns each job into
// a promise.
#![allow(non_snake_case, non_upper_case_globals)]

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{c_void, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed, Ordering::SeqCst};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const MAX_BLOCK: usize = 512;
pub type Res<T> = std::result::Result<T, String>;

// ---------------------------------------------------------------- Windows API

pub type Hwnd = usize;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Rect { pub l: i32, pub t: i32, pub r: i32, pub b: i32 }

#[repr(C)]
struct Msg { hwnd: Hwnd, message: u32, wparam: usize, lparam: isize, time: u32, x: i32, y: i32, private: u32 }

#[repr(C)]
struct WndClass {
    style: u32,
    wnd_proc: unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize,
    cls_extra: i32, wnd_extra: i32,
    instance: usize, icon: usize, cursor: usize, background: usize,
    menu_name: *const u16, class_name: *const u16,
}

#[link(name = "kernel32")]
extern "system" {
    fn LoadLibraryExW(name: *const u16, file: usize, flags: u32) -> usize;
    fn GetProcAddress(module: usize, name: *const u8) -> usize;
    fn FreeLibrary(module: usize) -> i32;
    fn GetModuleHandleW(name: *const u16) -> usize;
    fn CreateEventW(sec: usize, manual: i32, initial: i32, name: usize) -> usize;
    fn SetEvent(h: usize) -> i32;
    fn GetCurrentThreadId() -> u32;
    fn SetErrorMode(mode: u32) -> u32;
}
#[link(name = "user32")]
extern "system" {
    fn RegisterClassW(class: *const WndClass) -> u16;
    fn CreateWindowExW(ex: u32, class: *const u16, title: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32,
        parent: usize, menu: usize, inst: usize, param: *mut c_void) -> Hwnd;
    fn DefWindowProcW(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> isize;
    fn DestroyWindow(hwnd: Hwnd) -> i32;
    fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
    fn SetForegroundWindow(hwnd: Hwnd) -> i32;
    fn RedrawWindow(hwnd: Hwnd, r: usize, rgn: usize, flags: u32) -> i32;
    fn GetWindowRect(hwnd: Hwnd, r: *mut Rect) -> i32;
    fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, v: isize) -> isize;
    fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
    fn GetWindowDC(hwnd: Hwnd) -> usize;
    fn FillRect(dc: usize, r: *const Rect, brush: usize) -> i32;
    fn DrawTextW(dc: usize, s: *const u16, n: i32, r: *mut Rect, flags: u32) -> i32;
    fn GetWindowTextW(hwnd: Hwnd, s: *mut u16, n: i32) -> i32;
    fn TrackMouseEvent(e: *mut TrackMouse) -> i32;
    fn GetClientRect(hwnd: Hwnd, r: *mut Rect) -> i32;
    fn SetWindowPos(hwnd: Hwnd, after: usize, x: i32, y: i32, w: i32, h: i32, flags: u32) -> i32;
    fn PostMessageW(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> i32;
    fn PeekMessageW(msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32, remove: u32) -> i32;
    fn TranslateMessage(msg: *const Msg) -> i32;
    fn DispatchMessageW(msg: *const Msg) -> isize;
    fn MsgWaitForMultipleObjectsEx(n: u32, h: *const usize, ms: u32, mask: u32, flags: u32) -> u32;
    fn LoadCursorW(inst: usize, name: usize) -> usize;
    fn GetSystemMetrics(i: i32) -> i32;
    fn GetWindow(hwnd: Hwnd, which: u32) -> Hwnd;
    fn ClientToScreen(hwnd: Hwnd, p: *mut [i32; 2]) -> i32;
    fn IsIconic(hwnd: Hwnd) -> i32;
    fn IsZoomed(hwnd: Hwnd) -> i32;
    fn MonitorFromWindow(hwnd: Hwnd, flags: u32) -> usize;
    fn GetMonitorInfoW(m: usize, i: *mut MonitorInfo) -> i32;
}
#[repr(C)]
#[derive(Default)]
struct MonitorInfo { size: u32, all: Rect, work: Rect, flags: u32 }
#[repr(C)]
struct WindowPos { hwnd: Hwnd, after: Hwnd, x: i32, y: i32, w: i32, h: i32, flags: u32 }
#[link(name = "gdi32")]
extern "system" {
    fn CreateSolidBrush(color: u32) -> usize;
    fn DeleteObject(o: usize) -> i32;
    fn SelectObject(dc: usize, o: usize) -> usize;
    fn SetTextColor(dc: usize, c: u32) -> u32;
    fn SetBkMode(dc: usize, m: i32) -> i32;
    fn SetPixelV(dc: usize, x: i32, y: i32, c: u32) -> i32;
    fn CreateFontW(h: i32, w: i32, e: i32, o: i32, weight: i32, i: u32, u: u32, s: u32, cs: u32, op: u32, cp: u32, q: u32, pf: u32, face: *const u16) -> usize;
    fn GetDeviceCaps(dc: usize, i: i32) -> i32;
}
#[repr(C)]
struct TrackMouse { size: u32, flags: u32, hwnd: Hwnd, time: u32 }
#[link(name = "user32")]
extern "system" { fn GetDC(h: Hwnd) -> usize; fn ReleaseDC(h: Hwnd, dc: usize) -> i32; }
#[link(name = "ole32")]
extern "system" { fn OleInitialize(r: *mut c_void) -> i32; }

const WS_PLUGIN: u32 = 0x8200_0000; // popup + clip children: Raku draws the frame itself
const WS_EX_TOOLWINDOW: u32 = 0x80;
const WM_SIZE: u32 = 0x0005;
const WM_CLOSE: u32 = 0x0010;
const WM_SIZING: u32 = 0x0214;
const WM_APP_RESIZE: u32 = 0x8001;
const WM_APP_PAINT: u32 = 0x8002;

fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

pub struct Module(usize);
impl Module {
    pub fn load(path: &str) -> Res<Module> {
        // altered search path: DLLs beside the plugin are found too
        let m = unsafe { LoadLibraryExW(wide(path).as_ptr(), 0, 8) };
        if m == 0 { Err("Windows could not load this plugin file".into()) } else { Ok(Module(m)) }
    }
    pub fn sym(&self, name: &str) -> usize {
        let c = CString::new(name).unwrap();
        unsafe { GetProcAddress(self.0, c.as_ptr() as *const u8) }
    }
    pub fn free(&self) { unsafe { FreeLibrary(self.0); } }
}

// ---------------------------------------------------------------- song position (audio thread → plugins)

pub struct Transport { beat: AtomicU64, bpm: AtomicU64, playing: AtomicBool, samples: AtomicU64 }
static TRANSPORT: Transport = Transport {
    beat: AtomicU64::new(0), bpm: AtomicU64::new(0x405E_0000_0000_0000), // 120.0
    playing: AtomicBool::new(false), samples: AtomicU64::new(0),
};
pub fn set_transport(beat: f64, bpm: f64, playing: bool, samples: i64) {
    TRANSPORT.beat.store(beat.to_bits(), Relaxed);
    TRANSPORT.bpm.store(bpm.to_bits(), Relaxed);
    TRANSPORT.playing.store(playing, Relaxed);
    TRANSPORT.samples.store(samples as u64, Relaxed);
}
#[derive(Clone, Copy)]
pub struct Pos { pub beat: f64, pub bpm: f64, pub playing: bool, pub samples: i64 }
pub fn transport() -> Pos {
    Pos {
        beat: f64::from_bits(TRANSPORT.beat.load(Relaxed)), bpm: f64::from_bits(TRANSPORT.bpm.load(Relaxed)),
        playing: TRANSPORT.playing.load(Relaxed), samples: TRANSPORT.samples.load(Relaxed) as i64,
    }
}
pub const SRATE: f64 = 44100.0;

// ---------------------------------------------------------------- the interface every format implements

/// a key pressed or let go, `at` samples into the block
#[derive(Clone, Copy)]
pub struct Note { pub at: u32, pub on: bool, pub key: u8, pub vel: f32 }
/// most notes one block can carry
pub const MAX_NOTES: usize = 512;

/// Stereo block handed to a plugin. Pointers are 16-byte aligned, n <= MAX_BLOCK.
/// Notes are in order of time.
/// `beat`: the other tracks, for a plugin that listens to them.
pub struct Block<'a> { pub i: [*mut f32; 2], pub o: [*mut f32; 2], pub n: usize, pub notes: &'a [Note], pub beat: Option<[*mut f32; 2]> }

pub trait Plugin: Send + Sync {
    // --- plugin thread ---
    fn save(&self) -> Option<Vec<u8>>;
    fn load(&self, data: &[u8]) -> bool;
    /// size of the editor, before its window exists
    fn editor_size(&self, scale: f64) -> Res<(i32, i32)>;
    fn editor_attach(&self, hwnd: Hwnd) -> Res<()>;
    fn editor_close(&self);
    fn editor_resizable(&self) -> bool { false }
    fn editor_fit(&self, w: i32, h: i32) -> (i32, i32) { (w, h) }
    fn editor_resized(&self, _w: i32, _h: i32) {}
    /// some plugins only know their real size once the window is up
    fn editor_live_size(&self) -> Option<(i32, i32)> { None }
    fn idle(&self) {}
    fn unload(&self);
    /// old projects stored VST2 knob values one by one
    fn set_param(&self, _i: i32, _v: f32) {}
    // --- audio thread (or the plugin thread during export) ---
    fn process(&self, b: &mut Block);
    /// while the song is stopped: deliver knob changes without making sound
    fn idle_audio(&self) {}
    /// samples the plugin's output lags behind its input
    fn latency(&self) -> usize { 0 }
}

pub struct Loaded { pub plug: Box<dyn Plugin>, pub name: String, pub num_params: i32, pub has_editor: bool, pub is_effect: bool, pub link: Arc<Link> }

/// What a plugin's callbacks need to reach: its window and pending requests.
#[derive(Default)]
pub struct Link { pub hwnd: AtomicUsize, pub want_main: AtomicBool, pub want_flush: AtomicBool }
impl Link {
    /// plugin asked for a new editor size (any thread)
    pub fn request_size(&self, w: i32, h: i32) -> bool {
        let hwnd = self.hwnd.load(SeqCst);
        if hwnd == 0 || w <= 0 || h <= 0 { return false; }
        if on_plugin_thread() { set_client_size(hwnd, w, h); } else {
            unsafe { PostMessageW(hwnd, WM_APP_RESIZE, w as usize, h as isize); }
        }
        true
    }
}

pub struct FxInstance {
    pub id: u32,
    pub name: String,
    pub num_params: i32,
    pub has_editor: bool,
    /// false for synths: they have no audio input, so sound passes them by
    pub is_effect: bool,
    /// RakuTune: hears the other tracks through its second input (to find the key),
    /// and its track is read ahead, so the voice stays in time
    pub listens: bool,
    /// set when the plugin panicked; it is skipped from then on
    pub dead: AtomicBool,
    plug: Box<dyn Plugin>,
    gate: Mutex<()>,
    link: Arc<Link>,
    lag: AtomicUsize,
    dry: Unsafe<Dry>,
}

/// The untouched sound, held back as long as the plugin takes, so mixing the
/// two together doesn't smear.
struct Dry { ring: Vec<[f32; 2]>, at: usize, mix: f32, now: [AlignedF32; 2] }
const MAX_LAG: usize = 1 << 15;

impl FxInstance {
    /// stereo in bufs.in0/in1 → bufs.out0/out1. False = plugin did not run,
    /// the caller keeps the sound as it was.
    /// `mix`: 1 = plugin only, 0 = original only.
    pub fn process(&self, bufs: &mut FxBuffers, frames: usize, mix: f32) -> bool {
        if self.dead.load(Relaxed) || !self.is_effect { return false; }
        let _g = match self.gate.try_lock() { Ok(g) => g, Err(_) => return false };
        let mut at = 0;
        while at < frames {
            let n = (frames - at).min(MAX_BLOCK);
            let lag = self.lag.load(Relaxed).min(MAX_LAG - MAX_BLOCK);
            let d = self.dry.get();
            // plugins may write over their input, so keep the original first
            if lag > 0 || mix < 1.0 || d.mix < 1.0 {
                if lag > 0 && d.ring.is_empty() { d.ring = vec![[0.0; 2]; MAX_LAG]; }
                let (l, r) = unsafe { (std::slice::from_raw_parts(bufs.in0.ptr().add(at), n), std::slice::from_raw_parts(bufs.in1.ptr().add(at), n)) };
                let [a, b] = &mut d.now;
                let (a, b) = (a.slice(n), b.slice(n));
                if lag == 0 { a.copy_from_slice(l); b.copy_from_slice(r); } else {
                    for k in 0..n {
                        d.ring[d.at] = [l[k], r[k]];
                        let o = d.ring[(d.at + MAX_LAG - lag) % MAX_LAG];
                        a[k] = o[0]; b[k] = o[1];
                        d.at = (d.at + 1) % MAX_LAG;
                    }
                }
            }
            let mut b = unsafe { Block {
                i: [bufs.in0.ptr().add(at), bufs.in1.ptr().add(at)],
                o: [bufs.out0.ptr().add(at), bufs.out1.ptr().add(at)], n, notes: &[],
                beat: if self.listens && bufs.has_beat { Some([bufs.beat0.ptr().add(at), bufs.beat1.ptr().add(at)]) } else { None },
            } };
            if catch_unwind(AssertUnwindSafe(|| self.plug.process(&mut b))).is_err() {
                self.dead.store(true, Relaxed);
                return false;
            }
            if mix < 1.0 || d.mix < 1.0 {
                let from = d.mix;
                for c in 0..2 {
                    let dry = d.now[c].slice(n);
                    let wet = unsafe { std::slice::from_raw_parts_mut(b.o[c], n) };
                    for k in 0..n {
                        let m = from + (mix - from) * (k + 1) as f32 / n as f32; // glides, so turning the dial never clicks
                        wet[k] = dry[k] * (1.0 - m) + wet[k] * m;
                    }
                }
                d.mix = mix;
            }
            at += n;
        }
        true
    }
    /// Instruments: play these notes for `n` frames → bufs.out0/out1.
    /// False = busy right now, try the same notes again with the next block.
    pub fn play(&self, notes: &[Note], bufs: &mut FxBuffers, n: usize) -> bool {
        let n = n.min(MAX_BLOCK);
        bufs.ensure(n);
        for b in [&mut bufs.in0, &mut bufs.in1, &mut bufs.out0, &mut bufs.out1] { b.slice(n).fill(0.0); }
        if self.dead.load(Relaxed) { return true; } // crashed: stays silent
        let _g = match self.gate.try_lock() { Ok(g) => g, Err(_) => return false };
        let mut b = Block { i: [bufs.in0.ptr(), bufs.in1.ptr()], o: [bufs.out0.ptr(), bufs.out1.ptr()], n, notes: &notes[..notes.len().min(MAX_NOTES)], beat: None };
        if catch_unwind(AssertUnwindSafe(|| self.plug.process(&mut b))).is_err() {
            self.dead.store(true, Relaxed);
            for b in [&mut bufs.out0, &mut bufs.out1] { b.slice(n).fill(0.0); }
            return true;
        }
        for b in [&mut bufs.out0, &mut bufs.out1] { for v in b.slice(n) { if !v.is_finite() { *v = 0.0; } } }
        true
    }
    /// how far its track has to be read ahead
    pub fn ahead(&self) -> i64 { if self.listens && !self.dead.load(Relaxed) { self.lag.load(Relaxed) as i64 } else { 0 } }
    pub fn idle_audio(&self) {
        if self.dead.load(Relaxed) { return; }
        if let Ok(_g) = self.gate.try_lock() { self.plug.idle_audio(); }
    }
    pub fn set_param(&self, i: i32, v: f32) { if !self.dead.load(Relaxed) { self.plug.set_param(i, v); } }

    // plugin thread only from here on
    pub fn save_state(&self) -> Option<String> {
        use base64::Engine;
        self.plug.save().map(|d| base64::engine::general_purpose::STANDARD.encode(d))
    }
    pub fn load_state(&self, s: &str) -> bool {
        use base64::Engine;
        let Ok(d) = base64::engine::general_purpose::STANDARD.decode(s) else { return false };
        let _g = self.gate.lock();
        self.plug.load(&d)
    }
    pub fn open_editor(self: &Arc<Self>, title: &str, owner: Hwnd, x: i32, y: i32) -> Res<(i32, i32)> {
        let open = self.link.hwnd.load(SeqCst);
        if open != 0 {
            unsafe { ShowWindow(open, 9); SetForegroundWindow(open); }
            return Ok((0, 0));
        }
        if !self.has_editor { return Err("this plugin has no window".into()); }
        let (w, h) = self.plug.editor_size(screen_scale())?;
        let sizeable = self.plug.editor_resizable();
        let f = Frame::new(sizeable);
        let r = Rect { l: 0, t: 0, r: w.max(120) + f.side * 2, b: h.max(60) + f.bar + f.side };
        let hwnd = unsafe {
            // keep the whole window inside the studio window
            let (x, y) = match studio(owner) { Some(b) => { *STUDIO.lock().unwrap() = Some(b); inside(&b, x, y, r.r, r.b) } None => (x, y) };
            CreateWindowExW(WS_EX_TOOLWINDOW, window_class(), wide(title).as_ptr(), WS_PLUGIN, x, y, r.r - r.l, r.b - r.t,
                owner, 0, GetModuleHandleW(std::ptr::null()), sizeable as usize as *mut c_void)
        };
        if hwnd == 0 { self.plug.editor_close(); return Err("could not create the plugin window".into()); }
        soften(hwnd);
        self.link.hwnd.store(hwnd, SeqCst);
        WINDOWS.with(|m| m.borrow_mut().insert(hwnd, self.clone()));
        if let Err(e) = self.plug.editor_attach(hwnd) {
            self.close_editor();
            return Err(e);
        }
        if let Some((w2, h2)) = self.plug.editor_live_size() {
            if (w2, h2) != (w, h) && w2 > 0 && h2 > 0 { set_client_size(hwnd, w2, h2); }
        }
        unsafe { ShowWindow(hwnd, 5); SetForegroundWindow(hwnd); }
        Ok((w, h))
    }
    /// Close in the order plugins expect: the plugin tears its view down
    /// first, only then does the window around it go away.
    pub fn close_editor(&self) {
        let hwnd = self.link.hwnd.swap(0, SeqCst);
        if hwnd == 0 { return; }
        unsafe { ShowWindow(hwnd, 0); } // disappears instantly, even if the plugin takes a while
        self.plug.editor_close();
        WINDOWS.with(|m| m.borrow_mut().remove(&hwnd));
        unsafe { DestroyWindow(hwnd); }
        CLOSED.lock().unwrap().push(self.id);
    }
    pub fn unload(&self) {
        self.close_editor();
        self.dead.store(true, SeqCst);
        let _g = self.gate.lock();
        self.plug.unload();
    }
}

/// ids whose window was closed since the last call (polled by the main process)
static CLOSED: Mutex<Vec<u32>> = Mutex::new(Vec::new());
pub fn take_closed() -> Vec<u32> { std::mem::take(&mut *CLOSED.lock().unwrap()) }

// ---------------------------------------------------------------- windows

/// where the studio window was when the plugin windows were last lined up with it
static STUDIO: Mutex<Option<Rect>> = Mutex::new(None);
/// the visible part of the studio window; None while it is minimised
fn studio(owner: Hwnd) -> Option<Rect> {
    unsafe {
        let (mut r, mut at) = (Rect::default(), [0i32; 2]);
        if owner == 0 || IsIconic(owner) != 0 || GetClientRect(owner, &mut r) == 0 || ClientToScreen(owner, &mut at) == 0 { return None; }
        let mut b = Rect { l: at[0], t: at[1], r: at[0] + r.r, b: at[1] + r.b };
        if IsZoomed(owner) != 0 { // maximised windows reach a little past the screen
            let mut m = MonitorInfo { size: std::mem::size_of::<MonitorInfo>() as u32, ..Default::default() };
            if GetMonitorInfoW(MonitorFromWindow(owner, 2), &mut m) != 0 {
                b = Rect { l: b.l.max(m.work.l), t: b.t.max(m.work.t), r: b.r.min(m.work.r), b: b.b.min(m.work.b) };
            }
        }
        (b.r > b.l && b.b > b.t).then_some(b)
    }
}
/// The closest place where a window of this size is completely inside. One that is
/// bigger than the studio can still be slid sideways, and keeps its title bar in view.
fn inside(b: &Rect, x: i32, y: i32, w: i32, h: i32) -> (i32, i32) {
    let (x0, x1) = (b.l, b.r - w);
    (x.clamp(x0.min(x1), x0.max(x1)), y.min(b.b - h).max(b.t))
}
/// The studio window moved or changed size: plugin windows go along and stay inside.
pub fn follow_studio() {
    static WAITING: AtomicBool = AtomicBool::new(false);
    if WAITING.swap(true, SeqCst) { return; }
    run(|| {
        WAITING.store(false, SeqCst);
        let list = WINDOWS.with(|m| m.borrow().keys().copied().collect::<Vec<_>>());
        let Some(b) = list.first().and_then(|h| studio(unsafe { GetWindow(*h, 4) })) else { return };
        let Some(a) = STUDIO.lock().unwrap().replace(b) else { return };
        let moved = if (a.r - a.l, a.b - a.t) == (b.r - b.l, b.b - b.t) { (b.l - a.l, b.t - a.t) } else { (0, 0) };
        for h in list {
            let mut r = Rect::default();
            unsafe { GetWindowRect(h, &mut r); }
            let (x, y) = inside(&b, r.l + moved.0, r.t + moved.1, r.r - r.l, r.b - r.t);
            if (x, y) != (r.l, r.t) { unsafe { SetWindowPos(h, 0, x, y, 0, 0, 0x0001 | 0x0004 | 0x0010 | 0x0200); } } // no size / z-order / activate / owner order
        }
    });
}

thread_local! {
    static WINDOWS: RefCell<HashMap<Hwnd, Arc<FxInstance>>> = RefCell::new(HashMap::new());
    static LIVE: RefCell<Vec<Arc<FxInstance>>> = const { RefCell::new(Vec::new()) };
}

fn window_class() -> *const u16 {
    static NAME: OnceLock<Vec<u16>> = OnceLock::new();
    NAME.get_or_init(|| {
        let n = wide("RakuPluginWindow");
        unsafe {
            RegisterClassW(&WndClass {
                style: 0x0002_0000 /* soft shadow */, wnd_proc, cls_extra: 0, wnd_extra: 0,
                instance: GetModuleHandleW(std::ptr::null()), icon: 0, cursor: LoadCursorW(0, 32512),
                background: CreateSolidBrush(0x0029_2727), menu_name: std::ptr::null(), class_name: n.as_ptr(),
            });
        }
        n
    }).as_ptr()
}

fn set_client_size(hwnd: Hwnd, w: i32, h: i32) {
    unsafe {
        let f = Frame::of(hwnd);
        SetWindowPos(hwnd, 0, 0, 0, w + f.side * 2, h + f.bar + f.side, 0x0002 | 0x0004 | 0x0010); // no move / z-order / activate
    }
}

fn screen_scale() -> f64 {
    unsafe {
        let dc = GetDC(0);
        let d = GetDeviceCaps(dc, 88);
        ReleaseDC(0, dc);
        if d > 0 { d as f64 / 96.0 } else { 1.0 }
    }
}

// ---------- the frame: a slim bar with the plugin's name, in the app's colors
static COLORS: [AtomicUsize; 5] = [ // bar, text, quiet text, lines, close button under the mouse (0xRRGGBB)
    AtomicUsize::new(0x373739), AtomicUsize::new(0xFFFFFF), AtomicUsize::new(0x929296), AtomicUsize::new(0x4C4C4F), AtomicUsize::new(0x4B4B4F),
];
pub fn set_colors(c: &[u32]) {
    for (a, v) in COLORS.iter().zip(c) { a.store(*v as usize, Relaxed); }
    run(|| for h in WINDOWS.with(|m| m.borrow().keys().copied().collect::<Vec<_>>()) { unsafe { PostMessageW(h, WM_APP_PAINT, 0, 0); } });
}
fn color(i: usize) -> [i32; 3] { let c = COLORS[i].load(Relaxed) as i32; [c >> 16 & 255, c >> 8 & 255, c & 255] }
fn gdi(c: [i32; 3]) -> u32 { (c[0] | c[1] << 8 | c[2] << 16) as u32 }

struct Frame { bar: i32, side: i32, scale: f64 }
impl Frame {
    fn new(sizeable: bool) -> Frame {
        let scale = screen_scale();
        let px = |v: f64| (v * scale).round() as i32;
        // resizable windows get an edge wide enough to grab
        Frame { bar: px(30.0), side: if sizeable { px(5.0) } else { 1 }, scale }
    }
    fn of(hwnd: Hwnd) -> Frame { Frame::new(unsafe { GetWindowLongPtrW(hwnd, -21) } & 1 != 0) }
}
/// Windows 11: round corners. Older versions ignore it.
fn soften(hwnd: Hwnd) {
    unsafe {
        let m = LoadLibraryExW(wide("dwmapi.dll").as_ptr(), 0, 0x800);
        let f = if m != 0 { GetProcAddress(m, c"DwmSetWindowAttribute".as_ptr() as *const u8) } else { 0 };
        if f == 0 { return; }
        let f: extern "system" fn(Hwnd, u32, *const u32, u32) -> i32 = std::mem::transmute(f);
        f(hwnd, 33, &2, 4);
        f(hwnd, 34, &gdi(color(3)), 4);
    }
}
unsafe fn paint_frame(hwnd: Hwnd) {
    let f = Frame::of(hwnd);
    let hot = GetWindowLongPtrW(hwnd, -21) & 2 != 0;
    let mut r = Rect::default();
    GetWindowRect(hwnd, &mut r);
    let (w, h) = (r.r - r.l, r.b - r.t);
    let dc = GetWindowDC(hwnd);
    let fill = |l, t, r, b, c| {
        let brush = CreateSolidBrush(gdi(c));
        FillRect(dc, &Rect { l, t, r, b }, brush);
        DeleteObject(brush);
    };
    let (bar, line) = (color(0), color(3));
    let close = w - f.bar - f.side;
    fill(0, 0, close, f.bar, bar);
    let back = if hot { color(4) } else { bar };
    fill(close, 0, w, f.bar, bar);
    let gap = (4.0 * f.scale).round() as i32;
    fill(close + gap, gap, w - f.side - gap + 1, f.bar - gap, back);
    // edges
    fill(0, f.bar, f.side, h, bar);
    fill(w - f.side, f.bar, w, h, bar);
    fill(0, h - f.side, w, h, bar);
    for (l, t, r, b) in [(0, 0, w, 1), (0, h - 1, w, h), (0, 0, 1, h), (w - 1, 0, w, h)] { fill(l, t, r, b, line); }
    // name
    let font = CreateFontW(-(12.0 * f.scale).round() as i32, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 4, 0, wide("Arial").as_ptr());
    let old = SelectObject(dc, font);
    let mut name = [0u16; 200];
    let n = GetWindowTextW(hwnd, name.as_mut_ptr(), 200);
    SetBkMode(dc, 1);
    SetTextColor(dc, gdi(color(1)));
    let mut t = Rect { l: (12.0 * f.scale) as i32, t: 0, r: close, b: f.bar };
    DrawTextW(dc, name.as_ptr(), n, &mut t, 0x8824); // one line, middle, "…" when too long, & as is
    SelectObject(dc, old);
    DeleteObject(font);
    // the X, with smooth edges
    let (cx, cy, arm, thick) = ((close + gap + w - f.side - gap + 1) as f64 / 2.0, f.bar as f64 / 2.0, 4.2 * f.scale, 0.75 * f.scale);
    let ink = color(if hot { 1 } else { 2 });
    let reach = (arm + 2.0) as i32;
    for y in cy as i32 - reach..=cy as i32 + reach {
        for x in cx as i32 - reach..=cx as i32 + reach {
            let (dx, dy) = (x as f64 + 0.5 - cx, y as f64 + 0.5 - cy);
            let line = |a: f64, b: f64| { let along = ((a + b) * 0.5).clamp(-arm, arm); (a - along).hypot(b - along) };
            let k = (thick + 0.5 - line(dx, dy).min(line(dx, -dy))).clamp(0.0, 1.0);
            if k > 0.0 {
                let mix = |i: usize| back[i] + ((ink[i] - back[i]) as f64 * k) as i32;
                SetPixelV(dc, x, y, gdi([mix(0), mix(1), mix(2)]));
            }
        }
    }
    ReleaseDC(hwnd, dc);
}
unsafe fn set_hot(hwnd: Hwnd, on: bool) {
    let v = GetWindowLongPtrW(hwnd, -21);
    if (v & 2 != 0) == on { return; }
    SetWindowLongPtrW(hwnd, -21, v ^ 2);
    paint_frame(hwnd);
}
/// everything about the frame; None = not a frame message
unsafe fn frame_proc(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> Option<isize> {
    match msg {
        0x0081 => { SetWindowLongPtrW(hwnd, -21, *(l as *const isize)); None } // being created: remember if it can be resized
        0x0083 => { // how much room the frame takes
            let (r, f) = (&mut *(l as *mut Rect), Frame::of(hwnd));
            r.l += f.side; r.t += f.bar; r.r -= f.side; r.b -= f.side;
            Some(0)
        }
        0x0085 | WM_APP_PAINT => { paint_frame(hwnd); Some(0) }
        0x0086 => { paint_frame(hwnd); Some(1) } // became active or inactive: looks the same
        0x0084 => { // what is under the mouse
            let mut r = Rect::default();
            GetWindowRect(hwnd, &mut r);
            let f = Frame::of(hwnd);
            let (x, y, w, h) = ((l & 0xFFFF) as i16 as i32 - r.l, (l >> 16 & 0xFFFF) as i16 as i32 - r.t, r.r - r.l, r.b - r.t);
            let edge = f.side.max(1);
            if GetWindowLongPtrW(hwnd, -21) & 1 != 0 {
                let near = (16.0 * f.scale) as i32;
                let (left, right, top, bottom) = (x < edge, x >= w - edge, y < 3, y >= h - edge);
                let side = match (left, right, top, bottom) {
                    _ if (bottom && x >= w - near) || (right && y >= h - near) => 17,
                    _ if (bottom && x < near) || (left && y >= h - near) => 16,
                    (true, _, _, _) if y > f.bar => 10,
                    (_, true, _, _) if y > f.bar => 11,
                    (_, _, true, _) if x < w - f.bar - f.side => 12,
                    (_, _, _, true) => 15,
                    _ => 0,
                };
                if side != 0 { return Some(side); }
            }
            Some(if y >= f.bar { 1 } else if x >= w - f.bar - f.side { 20 } else { 2 })
        }
        0x00A0 => { // moving over the frame
            set_hot(hwnd, w == 20);
            TrackMouseEvent(&mut TrackMouse { size: std::mem::size_of::<TrackMouse>() as u32, flags: 0x12, hwnd, time: 0 });
            None
        }
        0x02A2 => { set_hot(hwnd, false); Some(0) }
        0x00A1 | 0x00A3 if w == 20 => Some(0),
        0x00A2 if w == 20 => { PostMessageW(hwnd, WM_CLOSE, 0, 0); Some(0) }
        _ => None,
    }
}

unsafe extern "system" fn wnd_proc(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> isize {
    if let Some(v) = frame_proc(hwnd, msg, w, l) { return v; }
    // clone out of the map first: plugins may re-enter this function
    let inst = WINDOWS.try_with(|m| m.try_borrow().ok().and_then(|m| m.get(&hwnd).cloned())).ok().flatten();
    if let Some(inst) = inst {
        match msg {
            WM_CLOSE => { inst.close_editor(); return 0; }
            0x0046 => { // about to move or change size, whatever the reason: not past the edge of the studio
                let p = &mut *(l as *mut WindowPos);
                if p.flags & 3 != 3 {
                    if let Some(b) = studio(GetWindow(hwnd, 4)) {
                        let mut r = Rect::default();
                        GetWindowRect(hwnd, &mut r);
                        let (x, y) = if p.flags & 2 != 0 { (r.l, r.t) } else { (p.x, p.y) };
                        let (w, h) = if p.flags & 1 != 0 { (r.r - r.l, r.b - r.t) } else { (p.w, p.h) };
                        let to = inside(&b, x, y, w, h);
                        if to != (x, y) { (p.x, p.y) = to; p.flags &= !2; }
                    }
                }
            }
            WM_SIZE if w != 1 => { // 1 = minimised
                let mut r = Rect::default();
                GetClientRect(hwnd, &mut r);
                if inst.link.hwnd.load(SeqCst) == hwnd && r.r > 0 && r.b > 0 { inst.plug.editor_resized(r.r, r.b); RedrawWindow(hwnd, 0, 0, 0x81); } // all of it, plugin included
                return 0;
            }
            WM_SIZING => {
                // dragging an edge: let the plugin snap to sizes it supports
                let win = &mut *(l as *mut Rect);
                let f = Frame::of(hwnd);
                let (fw, fh) = (f.side * 2, f.bar + f.side);
                if let Some(b) = studio(GetWindow(hwnd, 4)) { // the dragged edge stops at the edge of the studio
                    if matches!(w, 1 | 4 | 7) { win.l = win.l.max(b.l) } else if matches!(w, 2 | 5 | 8) { win.r = win.r.min(b.r.max(win.l + fw + 60)) }
                    if matches!(w, 3 | 4 | 5) { win.t = win.t.max(b.t) } else if matches!(w, 6 | 7 | 8) { win.b = win.b.min(b.b.max(win.t + fh + 60)) }
                }
                let (cw, ch) = inst.plug.editor_fit(win.r - win.l - fw, win.b - win.t - fh);
                if matches!(w, 1 | 4 | 7) { win.l = win.r - cw - fw } else { win.r = win.l + cw + fw }
                if matches!(w, 3 | 4 | 5) { win.t = win.b - ch - fh } else { win.b = win.t + ch + fh }
                return 1;
            }
            WM_APP_RESIZE => { set_client_size(hwnd, w as i32, l as i32); return 0; }
            _ => {}
        }
    }
    DefWindowProcW(hwnd, msg, w, l)
}

// ---------------------------------------------------------------- the plugin thread

type Job = Box<dyn FnOnce() + Send>;
struct Host { tx: Mutex<mpsc::Sender<Job>>, wake: usize, thread: Arc<AtomicUsize> }

fn host() -> &'static Host {
    static HOST: OnceLock<Host> = OnceLock::new();
    HOST.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Job>();
        let wake = unsafe { CreateEventW(0, 0, 0, 0) };
        let thread = Arc::new(AtomicUsize::new(0));
        let t2 = thread.clone();
        std::thread::Builder::new().name("raku-plugins".into()).stack_size(8 << 20)
            .spawn(move || plugin_thread(rx, wake, t2)).expect("plugin thread");
        Host { tx: Mutex::new(tx), wake, thread }
    })
}

pub fn on_plugin_thread() -> bool {
    host().thread.load(Relaxed) == unsafe { GetCurrentThreadId() } as usize
}

/// Queue work for the plugin thread; the receiver gets the result.
pub fn run<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> mpsc::Receiver<T> {
    let (tx, rx) = mpsc::channel();
    let h = host();
    let _ = h.tx.lock().unwrap().send(Box::new(move || {
        if let Ok(v) = catch_unwind(AssertUnwindSafe(f)) { let _ = tx.send(v); }
    }));
    unsafe { SetEvent(h.wake); }
    rx
}

fn plugin_thread(rx: mpsc::Receiver<Job>, wake: usize, me: Arc<AtomicUsize>) {
    unsafe {
        me.store(GetCurrentThreadId() as usize, SeqCst);
        OleInitialize(std::ptr::null_mut());
        SetErrorMode(0x8001); // no "missing DLL" popups from broken plugins
        let mut last_idle = Instant::now();
        let mut ticks = 0u32;
        loop {
            while let Ok(job) = rx.try_recv() { job(); pump(); }
            pump();
            if last_idle.elapsed() >= Duration::from_millis(20) {
                last_idle = Instant::now();
                for i in LIVE.with(|l| l.borrow().clone()) {
                    i.plug.idle();
                    if ticks % 25 == 0 { i.lag.store(i.plug.latency(), Relaxed); } // can change with settings
                }
                ticks += 1;
            }
            MsgWaitForMultipleObjectsEx(1, &wake, 15, 0x04FF, 0x0004);
        }
    }
}
/// The space bar plays and stops the song, also while a plugin window is in
/// front. Not while something is being typed there.
static SPACES: AtomicUsize = AtomicUsize::new(0);
pub fn take_spaces() -> u32 { SPACES.swap(0, Relaxed) as u32 }
unsafe fn is_space(m: &Msg) -> bool {
    // (as a "system" key when the window is in front but nothing in it has the
    // focus; with bit 29 it is Alt + Space, which stays the window's own)
    let kind = if (0x104..=0x106).contains(&m.message) && m.lparam & (1 << 29) == 0 { m.message - 4 } else { m.message };
    if !(0x100..=0x102).contains(&kind) || m.wparam != 0x20 { return false; }
    let mut name = [0u16; 64];
    let n = GetClassNameW(m.hwnd, name.as_mut_ptr(), 64).max(0) as usize;
    let mut g: GuiInfo = std::mem::zeroed();
    g.size = std::mem::size_of::<GuiInfo>() as u32;
    let typing = String::from_utf16_lossy(&name[..n]).to_lowercase().contains("edit") || (GetGUIThreadInfo(GetCurrentThreadId(), &mut g) != 0 && g.caret != 0);
    if typing { return false; }
    if kind == 0x100 && m.lparam & (1 << 30) == 0 { SPACES.fetch_add(1, Relaxed); }
    true
}
#[repr(C)]
struct GuiInfo { size: u32, flags: u32, active: Hwnd, focus: Hwnd, capture: Hwnd, menu: Hwnd, moving: Hwnd, caret: Hwnd, r: Rect }
#[link(name = "user32")]
extern "system" { fn GetClassNameW(h: Hwnd, s: *mut u16, n: i32) -> i32; fn GetGUIThreadInfo(thread: u32, g: *mut GuiInfo) -> i32; }

unsafe fn pump() {
    let mut m: Msg = std::mem::zeroed();
    for _ in 0..200 {
        if PeekMessageW(&mut m, 0, 0, 0, 1) == 0 { break; }
        if is_space(&m) { continue; }
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }
}

pub const LISTENER: &str = "RakuTune";
/// Load any supported plugin file. Plugin thread only.
/// `instrument`: where a file holds several plugins, take the one that plays notes.
pub fn load(path: &str, id: u32, offline: bool, instrument: bool, state: Option<&str>) -> Res<Arc<FxInstance>> {
    let p = path.to_lowercase();
    let l = catch_unwind(AssertUnwindSafe(|| {
        if p.ends_with(".vst3") { crate::vst3host::load(path, offline, instrument) }
        else if p.ends_with(".clap") { crate::claphost::load(path, instrument) }
        else if p.ends_with(".dll") { crate::vst2host::load(path) }
        else { Err("not a VST2, VST3 or CLAP file".into()) }
    })).unwrap_or_else(|_| Err("the plugin crashed while loading".into()))?;
    let listens = p.ends_with(".vst3") && l.name == LISTENER;
    let inst = Arc::new(FxInstance {
        listens, id, name: l.name, num_params: l.num_params, has_editor: l.has_editor, is_effect: l.is_effect,
        dead: AtomicBool::new(false), lag: AtomicUsize::new(l.plug.latency()), plug: l.plug, gate: Mutex::new(()), link: l.link,
        dry: Unsafe::new(Dry { ring: vec![], at: 0, mix: 1.0, now: [AlignedF32::new(MAX_BLOCK), AlignedF32::new(MAX_BLOCK)] }),
    });
    if let Some(s) = state { if !s.is_empty() { inst.load_state(s); } }
    LIVE.with(|v| v.borrow_mut().push(inst.clone()));
    Ok(inst)
}

/// Shut plugins down for good. The audio thread must have let go of them.
pub fn unload_many(list: Vec<Arc<FxInstance>>) {
    for i in &list {
        LIVE.with(|v| v.borrow_mut().retain(|x| !Arc::ptr_eq(x, i)));
        let _ = catch_unwind(AssertUnwindSafe(|| i.unload()));
    }
}

// ---------------------------------------------------------------- audio buffers

/// 16-byte aligned float storage — plugins use SSE loads that fault otherwise
pub struct AlignedF32 { v: Vec<[f32; 4]> }
impl AlignedF32 {
    pub fn new(n: usize) -> Self {
        // u128-aligned: allocate one spare lane and round the pointer up
        AlignedF32 { v: vec![[0.0; 4]; n / 4 + 2] }
    }
    pub fn ptr(&mut self) -> *mut f32 {
        let p = self.v.as_mut_ptr() as usize;
        ((p + 15) & !15) as *mut f32
    }
    pub fn len(&self) -> usize { (self.v.len() - 1) * 4 }
    pub fn slice(&mut self, n: usize) -> &mut [f32] {
        assert!(n <= self.len());
        unsafe { std::slice::from_raw_parts_mut(self.ptr(), n) }
    }
}
pub struct FxBuffers { pub in0: AlignedF32, pub in1: AlignedF32, pub out0: AlignedF32, pub out1: AlignedF32, pub beat0: AlignedF32, pub beat1: AlignedF32, pub has_beat: bool }
impl FxBuffers {
    pub fn new(n: usize) -> Self {
        FxBuffers { in0: AlignedF32::new(n), in1: AlignedF32::new(n), out0: AlignedF32::new(n), out1: AlignedF32::new(n), beat0: AlignedF32::new(n), beat1: AlignedF32::new(n), has_beat: false }
    }
    pub fn ensure(&mut self, n: usize) { if self.in0.len() < n { *self = FxBuffers::new(n); } }
}

/// Extra channels (side-chains, surround) read silence and write to a bin.
pub struct Spare { pub silent: AlignedF32, pub bin: AlignedF32 }
impl Spare { pub fn new() -> Self { Spare { silent: AlignedF32::new(MAX_BLOCK), bin: AlignedF32::new(MAX_BLOCK) } } }
/// mono plugins: copy the left output to the right
pub unsafe fn mono_out(b: &Block) { std::ptr::copy_nonoverlapping(b.o[0], b.o[1], b.n); }
pub unsafe fn mono_in(b: &Block) {
    for k in 0..b.n { *b.i[0].add(k) = (*b.i[0].add(k) + *b.i[1].add(k)) * 0.5; }
}

pub struct Unsafe<T>(pub std::cell::UnsafeCell<T>);
// Safety: only touched while FxInstance::gate is held, or by the thread that owns it.
unsafe impl<T> Send for Unsafe<T> {}
unsafe impl<T> Sync for Unsafe<T> {}
impl<T> Unsafe<T> {
    pub fn new(v: T) -> Self { Unsafe(std::cell::UnsafeCell::new(v)) }
    #[allow(clippy::mut_from_ref)]
    pub fn get(&self) -> &mut T { unsafe { &mut *self.0.get() } }
}
