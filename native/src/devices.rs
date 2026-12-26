// ===== Sound devices: listing, microphone capture, ASIO =====
use crate::engine::*;
use crate::resample::Resampler;
use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::*};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// What the user picked in Audio Control. Empty text = Windows' default.
#[derive(Deserialize, Clone, Default, PartialEq)]
#[serde(default)]
pub struct AudioCfg {
    pub asio: bool,
    pub output: String,
    pub input: String,
    pub driver: String,      // ASIO driver name
    pub in_first: usize,     // first input channel, from 0
    pub in_stereo: bool,     // that one and the next
    pub out_first: usize,    // ASIO: first of the two output channels
}

/// What is really running, for the settings window.
#[derive(Serialize, Clone, Default)]
pub struct AudioInfo {
    pub asio: bool,
    pub rate: f64,
    pub delay_ms: f64,
    pub error: String,
    pub input_error: String,
    pub inputs: usize,  // channels available on the current input
    pub outputs: usize, // ASIO only
}

// ---------------------------------------------------------------- microphone → recording

/// Peaks for the live waveform: one low/high pair per this many samples.
pub const PEAK_STEP: usize = 256;

#[derive(Default)]
pub struct Take {
    pub on: bool,
    start: f64,       // song position (samples) where the take begins
    begun: bool,
    pub sound: Vec<f32>, // interleaved stereo
    pub peaks: Vec<f32>,
    sent: usize,
    acc: (f32, f32, usize),
}

/// where the song was at a moment in time — lines the microphone up with
/// what the player was hearing
#[derive(Clone, Copy, Default)]
pub struct Heard { pub at: f64, pub pos: f64, pub valid: bool }

#[derive(Default)]
pub struct Input {
    pub wanted: AtomicBool,
    pub level: [AtomicU32; 2],
    pub take: Mutex<Take>,
    pub heard: Mutex<Heard>,
    pub listen: AtomicBool, // someone wants to hear the microphone
    pub live: Mutex<Vec<[f32; 2]>>,
}
impl Input {
    pub fn start(&self, pos: f64) {
        let mut t = self.take.lock().unwrap();
        *t = Take { on: true, start: pos, sound: Vec::with_capacity(44100 * 2 * 60), ..Default::default() };
    }
    pub fn stop(&self) -> Vec<f32> {
        let mut t = self.take.lock().unwrap();
        t.on = false;
        std::mem::take(&mut t.sound)
    }
    pub fn fresh_peaks(&self) -> Vec<f32> {
        let mut t = self.take.lock().unwrap();
        let v = t.peaks[t.sent..].to_vec();
        t.sent = t.peaks.len();
        v
    }
    /// 44.1 kHz stereo from the device; `pos` = song position of its first sample
    pub fn feed(&self, s: &[f32], pos: Option<f64>) {
        for c in 0..2 {
            let top = s.iter().skip(c).step_by(2).fold(0f32, |m, v| m.max(v.abs()));
            self.level[c].fetch_max((top.min(1000.0) * 1.0e6) as u32, Relaxed);
        }
        if self.listen.load(Relaxed) {
            let mut q = self.live.lock().unwrap();
            if q.len() < 44100 { q.extend(s.chunks_exact(2).map(|f| [f[0], f[1]])); }
        }
        let mut t = self.take.lock().unwrap();
        if !t.on { return; }
        let mut s = s;
        if !t.begun {
            let Some(pos) = pos else { return };
            let ahead = (pos - t.start).round() as i64;
            if ahead < 0 {
                let skip = (-ahead) as usize * 2;
                if skip >= s.len() { return; }
                s = &s[skip..];
            } else {
                // the device woke up a moment late: keep the rest in time
                let pad = (ahead as usize).min(44100) * 2;
                t.add(&vec![0.0; pad]);
            }
            t.begun = true;
        }
        t.add(s);
    }
}
impl Take {
    fn add(&mut self, s: &[f32]) {
        self.sound.extend_from_slice(s);
        for f in s.chunks_exact(2) {
            let v = (f[0] + f[1]) * 0.5;
            self.acc.0 = self.acc.0.min(v);
            self.acc.1 = self.acc.1.max(v);
            self.acc.2 += 1;
            if self.acc.2 == PEAK_STEP {
                let a = std::mem::take(&mut self.acc);
                self.peaks.extend_from_slice(&[a.0, a.1]);
            }
        }
    }
}

/// device rate → 44.1 kHz for sound that arrives in pieces
struct ToSong { rs: Resampler, fifo: Vec<f32>, step: f64, out: Vec<f32> }
impl ToSong {
    fn new(rate: f64) -> Self { ToSong { rs: Resampler::new(rate, SRATE), fifo: Vec::new(), step: rate / SRATE, out: vec![] } }
    /// returns converted samples and how many input frames they lag behind the end of `s`
    fn push(&mut self, s: &[f32]) -> (&[f32], f64) {
        self.out.clear();
        if self.step == 1.0 { self.out.extend_from_slice(s); return (&self.out, (s.len() / 2) as f64); }
        self.fifo.extend_from_slice(s);
        let held = (self.fifo.len() / 2) as f64 + self.rs.delay(); // input not turned into output yet
        let n = (200.0 / self.step) as usize; // each round needs at most two chunks of 256
        let mut used = 0;
        while self.fifo.len() / 2 - used >= 512 {
            let at = self.out.len();
            self.out.resize(at + n * 2, 0.0);
            let fifo = &self.fifo;
            self.rs.fill(&mut self.out[at..], |b| {
                let k = b.len();
                b.copy_from_slice(&fifo[used * 2..used * 2 + k]);
                used += k / 2;
            });
        }
        self.fifo.drain(..used * 2);
        (&self.out, held)
    }
}

// ---------------------------------------------------------------- Windows devices

const IID_IAUDIOCAPTURECLIENT: Guid = Guid { a: 0xC8ADBD64, b: 0xE71E, c: 0x48A0, d: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17] };

#[link(name = "kernel32")]
extern "system" {
    fn QueryPerformanceCounter(v: *mut i64) -> i32;
    fn QueryPerformanceFrequency(v: *mut i64) -> i32;
}
#[link(name = "ole32")]
extern "system" {
    fn PropVariantClear(p: *mut c_void) -> i32;
    fn CLSIDFromString(s: *const u16, out: *mut Guid) -> i32;
}
#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(key: isize, sub: *const u16, opt: u32, access: u32, out: *mut isize) -> i32;
    fn RegEnumKeyExW(key: isize, i: u32, name: *mut u16, len: *mut u32, r: usize, c: usize, cl: usize, t: usize) -> i32;
    fn RegQueryValueExW(key: isize, name: *const u16, r: usize, ty: *mut u32, data: *mut u8, len: *mut u32) -> i32;
    fn RegCloseKey(key: isize) -> i32;
}

/// seconds on Windows' precise clock
pub fn now() -> f64 {
    let (mut v, mut f) = (0, 0);
    unsafe { QueryPerformanceCounter(&mut v); QueryPerformanceFrequency(&mut f); }
    v as f64 / f.max(1) as f64
}
fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
unsafe fn text(p: *const u16) -> String {
    if p.is_null() { return String::new(); }
    let mut n = 0;
    while *p.add(n) != 0 { n += 1; }
    String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
}
macro_rules! call { // COM method by position in its table
    ($obj:expr, $slot:expr, ($($t:ty),*) $(, $a:expr)*) => {{
        let f: extern "system" fn(*mut c_void $(, $t)*) -> i32 = std::mem::transmute(vtbl($obj).add($slot).read());
        f($obj $(, $a)*)
    }};
}
struct Com(*mut c_void);
impl Drop for Com { fn drop(&mut self) { unsafe { com_release(self.0) } } }

/// The chosen device, or Windows' default when it is empty or unplugged.
pub unsafe fn pick_device(en: *mut c_void, capture: bool, id: &str) -> Option<*mut c_void> {
    let mut d: *mut c_void = std::ptr::null_mut();
    if !id.is_empty() {
        let w = wide(id);
        if call!(en, 5, (*const u16, *mut *mut c_void), w.as_ptr(), &mut d) == 0 && !d.is_null() {
            let mut state = 0u32;
            if call!(d, 6, (*mut u32), &mut state) == 0 && state == 1 { return Some(d); }
            com_release(d);
            d = std::ptr::null_mut();
        }
    }
    (call!(en, 4, (i32, i32, *mut *mut c_void), capture as i32, 1, &mut d) == 0 && !d.is_null()).then_some(d)
}

#[derive(Serialize)]
struct Named { id: String, name: String }
#[derive(Serialize)]
struct Lists { outputs: Vec<Named>, inputs: Vec<Named>, drivers: Vec<String>, output_default: String, input_default: String }

unsafe fn describe(d: *mut c_void) -> Named {
    let mut idp: *mut u16 = std::ptr::null_mut();
    call!(d, 5, (*mut *mut u16), &mut idp);
    let id = text(idp);
    CoTaskMemFree(idp as *mut c_void);
    let mut name = String::new();
    let mut ps: *mut c_void = std::ptr::null_mut();
    if call!(d, 4, (u32, *mut *mut c_void), 0, &mut ps) == 0 && !ps.is_null() {
        #[repr(C)]
        struct Key { g: Guid, pid: u32 }
        let k = Key { g: Guid { a: 0xA45C254E, b: 0xDF1C, c: 0x4EFD, d: [0x80, 0x20, 0x67, 0xD1, 0x46, 0xA8, 0x50, 0xE0] }, pid: 14 };
        let mut v = [0usize; 4];
        if call!(ps, 5, (*const Key, *mut usize), &k, v.as_mut_ptr()) == 0 {
            if v[0] as u16 == 31 { name = text(v[1] as *const u16); }
            PropVariantClear(v.as_mut_ptr() as *mut c_void);
        }
        com_release(ps);
    }
    Named { id, name }
}
/// every device, as JSON (runs on a worker thread)
pub fn list() -> String {
    unsafe {
        CoInitializeEx(std::ptr::null_mut(), 0);
        let mut l = Lists { outputs: vec![], inputs: vec![], drivers: asio_drivers().into_iter().map(|d| d.0).collect(), output_default: String::new(), input_default: String::new() };
        let mut en: *mut c_void = std::ptr::null_mut();
        if CoCreateInstance(&CLSID_MMDEVICE_ENUMERATOR, std::ptr::null_mut(), CLSCTX_ALL, &IID_IMMDEVICE_ENUMERATOR, &mut en) == 0 {
            let en = Com(en);
            for capture in [false, true] {
                let mut all = vec![];
                let mut c: *mut c_void = std::ptr::null_mut();
                if call!(en.0, 3, (i32, u32, *mut *mut c_void), capture as i32, 1, &mut c) == 0 && !c.is_null() {
                    let c = Com(c);
                    let mut n = 0u32;
                    call!(c.0, 3, (*mut u32), &mut n);
                    for i in 0..n {
                        let mut d: *mut c_void = std::ptr::null_mut();
                        if call!(c.0, 4, (u32, *mut *mut c_void), i, &mut d) == 0 && !d.is_null() { all.push(describe(d)); com_release(d); }
                    }
                }
                let def = pick_device(en.0, capture, "").map(|d| { let n = describe(d).name; com_release(d); n }).unwrap_or_default();
                if capture { l.inputs = all; l.input_default = def } else { l.outputs = all; l.output_default = def }
            }
        }
        CoUninitialize();
        serde_json::to_string(&l).unwrap_or_default()
    }
}

// ---------------------------------------------------------------- microphone thread (Windows)

struct Mic { _parts: Vec<Com>, cl: *mut c_void, cap: *mut c_void, rate: f64, ch: usize, float: bool, bytes: usize }
impl Drop for Mic { fn drop(&mut self) { unsafe { ac_stop(self.cl); } } }
impl Mic {
    unsafe fn open(id: &str) -> Result<Mic, String> {
        let mut en: *mut c_void = std::ptr::null_mut();
        if CoCreateInstance(&CLSID_MMDEVICE_ENUMERATOR, std::ptr::null_mut(), CLSCTX_ALL, &IID_IMMDEVICE_ENUMERATOR, &mut en) != 0 { return Err("Windows audio is not available".into()); }
        let en = Com(en);
        let d = Com(pick_device(en.0, true, id).ok_or("No microphone found")?);
        let mut cl: *mut c_void = std::ptr::null_mut();
        let hr = device_activate(d.0, &IID_IAUDIOCLIENT, &mut cl);
        let blocked = |hr: i32| if hr as u32 == 0x8007_0005 {
            "Windows is blocking the microphone. Turn it on in Windows Settings > Privacy & security > Microphone.".to_string()
        } else { format!("The microphone could not be opened ({:08x})", hr) };
        if hr != 0 { return Err(blocked(hr)); }
        let c = Com(cl);
        let mut f: *mut WaveFormatEx = std::ptr::null_mut();
        if call!(cl, 8, (*mut *mut WaveFormatEx), &mut f) != 0 || f.is_null() { return Err("The microphone did not answer".into()); }
        let b = f as *const u8;
        let tag = (b as *const u16).read_unaligned();
        let ch = (b.add(2) as *const u16).read_unaligned() as usize;
        let rate = (b.add(4) as *const u32).read_unaligned() as f64;
        let bits = (b.add(14) as *const u16).read_unaligned() as usize;
        let float = if tag == 0xFFFE { (b.add(24) as *const u32).read_unaligned() == 3 } else { tag == 3 };
        let hr = { let g: extern "system" fn(*mut c_void, i32, u32, i64, i64, *const WaveFormatEx, *const Guid) -> i32 = std::mem::transmute(vtbl(cl).add(3).read());
            g(cl, 0, 0, 1_000_000, 0, f, std::ptr::null()) };
        CoTaskMemFree(f as *mut c_void);
        if hr != 0 { return Err(blocked(hr)); }
        let mut cap: *mut c_void = std::ptr::null_mut();
        if ac_get_service(cl, &IID_IAUDIOCAPTURECLIENT, &mut cap) != 0 { return Err("The microphone did not answer".into()); }
        let k = Com(cap);
        let hr = ac_start(cl);
        if hr != 0 { return Err(blocked(hr)); }
        Ok(Mic { _parts: vec![k, c, d, en], cl, cap, rate, ch: ch.max(1), float, bytes: bits / 8 })
    }
}

/// one device frame → the two channels the user picked
#[inline]
fn pick(get: impl Fn(usize) -> f32, ch: usize, first: usize, stereo: bool) -> [f32; 2] {
    let a = get(first.min(ch - 1));
    [a, if stereo && first + 1 < ch { get(first + 1) } else { a }]
}

pub fn mic_thread(input: Arc<Input>, cfg: Arc<Mutex<AudioCfg>>, info: Arc<Mutex<AudioInfo>>, stop: Arc<AtomicBool>) {
    unsafe {
        CoInitializeEx(std::ptr::null_mut(), 0);
        let mut mic: Option<(Mic, String, ToSong)> = None;
        let mut buf: Vec<f32> = vec![];
        let mut wait = 0;
        while !stop.load(Relaxed) {
            let c = cfg.lock().unwrap().clone();
            // the microphone is only open while something needs it
            let using_asio = info.lock().unwrap().asio;
            if !input.wanted.load(Relaxed) || using_asio || mic.as_ref().is_some_and(|m| m.1 != c.input) {
                mic = None;
                if !input.wanted.load(Relaxed) || using_asio { std::thread::sleep(Duration::from_millis(15)); wait = 0; continue; }
            }
            if mic.is_none() {
                if wait > 0 { wait -= 1; std::thread::sleep(Duration::from_millis(15)); continue; }
                match Mic::open(&c.input) {
                    Ok(m) => {
                        let mut i = info.lock().unwrap();
                        i.input_error.clear();
                        i.inputs = m.ch;
                        let r = ToSong::new(m.rate);
                        mic = Some((m, c.input.clone(), r));
                    }
                    Err(e) => { info.lock().unwrap().input_error = e; wait = 60; continue; }
                }
            }
            let (m, _, conv) = mic.as_mut().unwrap();
            let mut lost = false;
            loop {
                let mut n = 0u32;
                if call!(m.cap, 5, (*mut u32), &mut n) != 0 { lost = true; break; }
                if n == 0 { break; }
                let (mut p, mut frames, mut flags, mut dev, mut qpc) = (std::ptr::null_mut::<u8>(), 0u32, 0u32, 0u64, 0u64);
                if call!(m.cap, 3, (*mut *mut u8, *mut u32, *mut u32, *mut u64, *mut u64), &mut p, &mut frames, &mut flags, &mut dev, &mut qpc) != 0 { lost = true; break; }
                buf.clear();
                let (ch, bytes, float) = (m.ch, m.bytes, m.float);
                for k in 0..frames as usize {
                    let f = p.add(k * ch * bytes);
                    let v = pick(|c| {
                        let s = f.add(c * bytes);
                        match (float, bytes) {
                            (true, _) => (s as *const f32).read_unaligned(),
                            (_, 2) => (s as *const i16).read_unaligned() as f32 / 32768.0,
                            (_, 3) => (((*s as i32) << 8 | (*s.add(1) as i32) << 16 | (*s.add(2) as i32) << 24) as f32) / 2147483648.0,
                            _ => (s as *const i32).read_unaligned() as f32 / 2147483648.0,
                        }
                    }, ch, c.in_first, c.in_stereo);
                    buf.extend_from_slice(&if flags & 2 != 0 { [0.0; 2] } else { v });
                }
                call!(m.cap, 4, (u32), frames);
                // when was the first of these samples picked up?
                let t = now();
                let mut first = qpc as f64 * 1e-7;
                if flags & 4 != 0 || (t - first).abs() > 1.0 { first = t - frames as f64 / m.rate; }
                let end = first + frames as f64 / m.rate;
                let rate = m.rate;
                let (s, held) = conv.push(&buf);
                if !s.is_empty() {
                    let begin = end - held / rate;
                    let h = *input.heard.lock().unwrap();
                    input.feed(s, h.valid.then(|| h.pos + (begin - h.at) * SRATE));
                }
            }
            if lost { mic = None; wait = 30; }
            std::thread::sleep(Duration::from_millis(4));
        }
        drop(mic);
        CoUninitialize();
    }
}

// ---------------------------------------------------------------- ASIO

/// installed drivers: (name, class id)
pub fn asio_drivers() -> Vec<(String, Guid)> {
    let mut out = vec![];
    unsafe {
        let mut root = 0isize;
        if RegOpenKeyExW(0x8000_0002u32 as i32 as isize, wide("SOFTWARE\\ASIO").as_ptr(), 0, 0x20019, &mut root) != 0 { return out; }
        for i in 0.. {
            let mut name = [0u16; 256];
            let mut len = 256u32;
            if RegEnumKeyExW(root, i, name.as_mut_ptr(), &mut len, 0, 0, 0, 0) != 0 { break; }
            let mut k = 0isize;
            if RegOpenKeyExW(root, name.as_ptr(), 0, 0x20019, &mut k) != 0 { continue; }
            let mut v = [0u16; 128];
            let mut n = 254u32;
            let ok = RegQueryValueExW(k, wide("CLSID").as_ptr(), 0, std::ptr::null_mut(), v.as_mut_ptr() as *mut u8, &mut n) == 0;
            RegCloseKey(k);
            let mut g = Guid { a: 0, b: 0, c: 0, d: [0; 8] };
            if ok && CLSIDFromString(v.as_ptr(), &mut g) == 0 { out.push((text(name.as_ptr()), g)); }
        }
        RegCloseKey(root);
    }
    out
}

#[repr(C)]
struct BufferInfo { is_input: i32, channel: i32, bufs: [*mut u8; 2] }
#[repr(C)]
struct ChannelInfo { channel: i32, is_input: i32, active: i32, group: i32, ty: i32, name: [u8; 32] }
#[repr(C)]
struct Callbacks {
    switch: unsafe extern "C" fn(i32, i32),
    rate: unsafe extern "C" fn(f64),
    message: unsafe extern "C" fn(i32, i32, *mut c_void, *mut f64) -> i32,
    switch_time: unsafe extern "C" fn(*mut c_void, i32, i32) -> *mut c_void,
}
static CALLBACKS: Callbacks = Callbacks { switch: on_switch, rate: on_rate, message: on_message, switch_time: on_switch_time };

struct Live {
    core: Arc<Mutex<Core>>, input: Arc<Input>,
    outs: Vec<([*mut u8; 2], i32)>, ins: Vec<([*mut u8; 2], i32)>, // buffers + sample format
    frames: usize, rate: f64, lat: f64, // round trip in device samples
    mix: Vec<f32>, mic: Vec<f32>, conv: ToSong, drv: usize, ready: bool,
}
unsafe impl Send for Live {}
// ASIO callbacks carry no pointer of ours, so the running driver lives here.
static LIVE: Mutex<Option<Live>> = Mutex::new(None);
static RESET: AtomicBool = AtomicBool::new(false);
static TICKS: AtomicU64 = AtomicU64::new(0);

unsafe extern "C" fn on_rate(_r: f64) { RESET.store(true, SeqCst); }
unsafe extern "C" fn on_message(sel: i32, value: i32, _p: *mut c_void, _d: *mut f64) -> i32 {
    match sel {
        1 => matches!(value, 1 | 2 | 3 | 5 | 6) as i32, // which messages we understand
        2 => 2,                                        // ASIO 2
        3 | 5 => { RESET.store(true, SeqCst); 1 }
        6 => 1,
        _ => 0,
    }
}
unsafe extern "C" fn on_switch_time(p: *mut c_void, i: i32, d: i32) -> *mut c_void { on_switch(i, d); p }
unsafe extern "C" fn on_switch(index: i32, _direct: i32) {
    let Ok(mut g) = LIVE.try_lock() else { return };
    let Some(l) = g.as_mut() else { return };
    TICKS.fetch_add(1, Relaxed);
    let ix = (index & 1) as usize;
    let n = l.frames;
    let heard = {
        let mut core = l.core.lock().unwrap_or_else(|e| e.into_inner());
        core.pump();
        let h = core.publish(l.lat / l.rate * SRATE);
        core.produce(&mut l.mix);
        h
    };
    for (c, (b, ty)) in l.outs.iter().enumerate() { write_channel(b[ix], *ty, &l.mix, c, n); }
    if l.ready { call!(l.drv as *mut c_void, 23, ()); }
    if !l.ins.is_empty() {
        l.mic.clear();
        for k in 0..n {
            let a = read_sample(l.ins[0].0[ix], l.ins[0].1, k);
            let b = l.ins.get(1).map(|i| read_sample(i.0[ix], i.1, k)).unwrap_or(a);
            l.mic.extend_from_slice(&[a, b]);
        }
        let rate = l.rate;
        let (s, held) = l.conv.push(&l.mic);
        // `heard` belongs to the first sample of this input block
        if !s.is_empty() { l.input.feed(s, heard.map(|p| p + (n as f64 - held) / rate * SRATE)); }
    }
}
unsafe fn write_channel(p: *mut u8, ty: i32, mix: &[f32], c: usize, n: usize) {
    if p.is_null() { return; }
    for k in 0..n {
        let v = mix[k * 2 + c] as f64;
        match ty {
            16 => (p as *mut i16).add(k).write_unaligned((v * 32767.0) as i16),
            17 => { let b = ((v * 8388607.0) as i32).to_le_bytes(); std::ptr::copy_nonoverlapping(b.as_ptr(), p.add(k * 3), 3); }
            19 => (p as *mut f32).add(k).write_unaligned(v as f32),
            20 => (p as *mut f64).add(k).write_unaligned(v),
            24..=27 => (p as *mut i32).add(k).write_unaligned((v * ((1i64 << [15, 17, 19, 23][(ty - 24) as usize]) - 1) as f64) as i32),
            _ => (p as *mut i32).add(k).write_unaligned((v * 2147483647.0) as i32),
        }
    }
}
unsafe fn read_sample(p: *const u8, ty: i32, k: usize) -> f32 {
    match ty {
        16 => (p as *const i16).add(k).read_unaligned() as f32 / 32768.0,
        17 => { let q = p.add(k * 3); ((*q as i32) << 8 | (*q.add(1) as i32) << 16 | (*q.add(2) as i32) << 24) as f32 / 2147483648.0 }
        19 => (p as *const f32).add(k).read_unaligned(),
        20 => (p as *const f64).add(k).read_unaligned() as f32,
        24..=27 => (p as *const i32).add(k).read_unaligned() as f32 / (1i64 << [15, 17, 19, 23][(ty - 24) as usize]) as f32,
        _ => (p as *const i32).add(k).read_unaligned() as f32 / 2147483648.0,
    }
}

pub struct Asio { drv: *mut c_void, last: (u64, std::time::Instant) }
impl Asio {
    pub unsafe fn open(cfg: &AudioCfg, core: &Arc<Mutex<Core>>, input: &Arc<Input>, info: &Arc<Mutex<AudioInfo>>) -> Result<Asio, String> {
        let all = asio_drivers();
        let (name, clsid) = all.iter().find(|d| d.0 == cfg.driver).or(all.first()).ok_or("No ASIO driver is installed")?;
        let bad = |what: &str| format!("{name}: {what}");
        let mut drv: *mut c_void = std::ptr::null_mut();
        // ASIO drivers use their class id as interface id too
        if CoCreateInstance(clsid, std::ptr::null_mut(), 1, clsid, &mut drv) != 0 || drv.is_null() { return Err(bad("the driver could not be loaded")); }
        let a = Asio { drv, last: (0, std::time::Instant::now()) };
        if call!(drv, 3, (*mut c_void), std::ptr::null_mut()) == 0 {
            let mut m = [0u8; 256];
            call!(drv, 6, (*mut u8), m.as_mut_ptr());
            let m = String::from_utf8_lossy(&m[..m.iter().position(|c| *c == 0).unwrap_or(0)]).trim().to_string();
            return Err(bad(if m.is_empty() { "the driver did not start. Is the device plugged in and not in use?" } else { &m }));
        }
        if call!(drv, 12, (f64), SRATE) == 0 { call!(drv, 14, (f64), SRATE); }
        let mut rate = 0f64;
        call!(drv, 13, (*mut f64), &mut rate);
        if !(8000.0..=768000.0).contains(&rate) { rate = SRATE; }
        let (mut ni, mut no) = (0i32, 0i32);
        call!(drv, 9, (*mut i32, *mut i32), &mut ni, &mut no);
        let (mut lo, mut hi, mut pref, mut gran) = (0i32, 0i32, 0i32, 0i32);
        call!(drv, 11, (*mut i32, *mut i32, *mut i32, *mut i32), &mut lo, &mut hi, &mut pref, &mut gran);
        if no < 1 || pref < 1 { return Err(bad("it has no outputs")); }
        let of = cfg.out_first.min((no as usize).saturating_sub(2)) as i32;
        let inf = cfg.in_first.min((ni as usize).saturating_sub(1)) as i32;
        let mut b: Vec<BufferInfo> = (0..no.min(2)).map(|c| BufferInfo { is_input: 0, channel: of + c, bufs: [std::ptr::null_mut(); 2] }).collect();
        let outs = b.len();
        if ni > 0 { for c in 0..(1 + (cfg.in_stereo && inf + 1 < ni) as i32) { b.push(BufferInfo { is_input: 1, channel: inf + c, bufs: [std::ptr::null_mut(); 2] }); } }
        if call!(drv, 19, (*mut BufferInfo, i32, i32, *const Callbacks), b.as_mut_ptr(), b.len() as i32, pref, &CALLBACKS) != 0 { return Err(bad("its buffers could not be set up")); }
        let chans: Vec<([*mut u8; 2], i32)> = b.iter().map(|x| {
            let mut i = ChannelInfo { channel: x.channel, is_input: x.is_input, active: 0, group: 0, ty: 18, name: [0; 32] };
            call!(drv, 18, (*mut ChannelInfo), &mut i);
            (x.bufs, i.ty)
        }).collect();
        let (mut li, mut lo2) = (pref, pref);
        call!(drv, 10, (*mut i32, *mut i32), &mut li, &mut lo2);
        let ready = call!(drv, 23, ()) == 0;
        core.lock().unwrap().set_rate(rate);
        core.lock().unwrap().set_reserve(pref as f64 / rate * SRATE + if rate == SRATE { 64.0 } else { 320.0 });
        *LIVE.lock().unwrap() = Some(Live {
            core: core.clone(), input: input.clone(), outs: chans[..outs].to_vec(), ins: chans[outs..].to_vec(),
            frames: pref as usize, rate, lat: (li + lo2) as f64, mix: vec![0.0; pref as usize * 2], mic: vec![], conv: ToSong::new(rate), drv: drv as usize, ready,
        });
        RESET.store(false, SeqCst);
        if call!(drv, 7, ()) != 0 { return Err(bad("it could not be started")); }
        let mut i = info.lock().unwrap();
        *i = AudioInfo { asio: true, rate, delay_ms: (li + lo2) as f64 / rate * 1000.0, inputs: ni as usize, outputs: no as usize, ..Default::default() };
        Ok(a)
    }
    /// false = the driver asked for a restart, or went silent
    pub fn healthy(&mut self) -> bool {
        let t = TICKS.load(Relaxed);
        if t != self.last.0 { self.last = (t, std::time::Instant::now()); }
        !RESET.load(SeqCst) && self.last.1.elapsed() < Duration::from_secs(3)
    }
    pub fn panel(&self) { unsafe { call!(self.drv, 21, ()); } }
}
impl Drop for Asio {
    fn drop(&mut self) {
        unsafe {
            call!(self.drv, 8, ());
            *LIVE.lock().unwrap_or_else(|e| e.into_inner()) = None;
            call!(self.drv, 20, ());
            com_release(self.drv);
        }
    }
}
