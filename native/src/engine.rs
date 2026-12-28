// ===== Raku realtime audio engine (WASAPI) =====
// A dedicated render thread owns the transport and mix graph. The JS side
// sends commands through a lock-free ring buffer (never blocks the thread)
// and reads position/meters back through atomics.
//
// No COM SDK dependency: WASAPI is driven through hand-rolled vtable calls,
// same no-SDK approach as the VST2 host in lib.rs. Render format is stereo
// f32 @ 44100, resampled here to the device's own rate (resample.rs) so Windows
// never has to touch the sound.

use crate::tempo::Tempo;
use crate::devices::{self, Asio, AudioCfg, AudioInfo, Heard, Input};
use crate::pads::{Moment, PadGraph, Pads, Run};
use crate::resample::Resampler;
use crate::plug::{self, FxBuffers, FxInstance};
use napi::bindgen_prelude::{AsyncTask, Float32Array};
use napi::{Env, Error, Result, Status, Task};
use napi_derive::napi;
use serde::Deserialize;
use std::collections::HashMap;
use std::os::raw::{c_int, c_void};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub const SRATE: f64 = 44100.0;
/// Loudest value sent to Windows. Anything above ~0.985 makes Windows' own
/// hidden limiter duck the whole mix, so peaks are cut cleanly just below it.
const CEILING: f32 = 0.98;

// ---------------------------------------------------------------- WASAPI COM

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Guid {
    pub a: u32,
    pub b: u16,
    pub c: u16,
    pub d: [u8; 8],
}
pub const CLSID_MMDEVICE_ENUMERATOR: Guid = Guid {
    a: 0xBCDE0395,
    b: 0xE52F,
    c: 0x467C,
    d: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
};
pub const IID_IMMDEVICE_ENUMERATOR: Guid = Guid {
    a: 0xA95664D2,
    b: 0x9614,
    c: 0x4F35,
    d: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
};
pub const IID_IAUDIOCLIENT: Guid = Guid {
    a: 0x1CB9AD4C,
    b: 0xDBFA,
    c: 0x4C32,
    d: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
};
const IID_IAUDIO_RENDERCLIENT: Guid = Guid {
    a: 0xF294ACFC,
    b: 0x3146,
    c: 0x4483,
    d: [0xA7, 0xBF, 0xAD, 0xDC, 0xA7, 0xC2, 0x60, 0xE2],
};

pub const CLSCTX_ALL: u32 = 0x17;
// AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
const STREAM_FLAGS: u32 = 0x80000000 | 0x08000000;

#[repr(C)]
pub struct WaveFormatEx {
    w_format_tag: u16,
    n_channels: u16,
    n_samples_per_sec: u32,
    n_avg_bytes_per_sec: u32,
    n_block_align: u16,
    w_bits_per_sample: u16,
    cb_size: u16,
}

#[inline]
pub unsafe fn vtbl(obj: *mut c_void) -> *const usize {
    *(obj as *mut *const usize)
}

pub unsafe fn com_release(obj: *mut c_void) {
    if obj.is_null() {
        return;
    }
    let f: extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(vtbl(obj).add(2).read());
    f(obj);
}

// IMMDevice slot 3: Activate(iid, clsctx, params, out)
pub unsafe fn device_activate(dev: *mut c_void, iid: *const Guid, out: *mut *mut c_void) -> i32 {
    let f: extern "system" fn(*mut c_void, *const Guid, u32, *mut c_void, *mut *mut c_void) -> i32 =
        std::mem::transmute(vtbl(dev).add(3).read());
    f(dev, iid, CLSCTX_ALL, std::ptr::null_mut(), out)
}

// IAudioClient slot 3: Initialize(shareMode, flags, hnsBuffer, hnsPeriod, fmt, guid)
// IAudioClient slot 8: GetMixFormat(out) — the rate the device really runs at
unsafe fn ac_mix_rate(cl: *mut c_void) -> f64 {
    let f: extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32 = std::mem::transmute(vtbl(cl).add(8).read());
    let mut w: *mut WaveFormatEx = std::ptr::null_mut();
    if f(cl, &mut w) != 0 || w.is_null() {
        return 48000.0;
    }
    let rate = std::ptr::addr_of!((*w).n_samples_per_sec).read_unaligned() as f64;
    CoTaskMemFree(w as *mut c_void);
    if (8000.0..=768000.0).contains(&rate) { rate } else { 48000.0 }
}

unsafe fn ac_initialize(cl: *mut c_void, fmt: *const WaveFormatEx) -> i32 {
    let f: extern "system" fn(*mut c_void, c_int, u32, i64, i64, *const WaveFormatEx, *const Guid) -> i32 =
        std::mem::transmute(vtbl(cl).add(3).read());
    // 50 ms buffer: enough to ride out a busy moment without crackling
    f(cl, 0, STREAM_FLAGS, 500_000, 0, fmt, std::ptr::null())
}

// IAudioClient slot 4: GetBufferSize(out)
unsafe fn ac_buffer_size(cl: *mut c_void, out: *mut u32) -> i32 {
    let f: extern "system" fn(*mut c_void, *mut u32) -> i32 = std::mem::transmute(vtbl(cl).add(4).read());
    f(cl, out)
}

// IAudioClient slot 6: GetCurrentPadding(out)
unsafe fn ac_current_padding(cl: *mut c_void, out: *mut u32) -> i32 {
    let f: extern "system" fn(*mut c_void, *mut u32) -> i32 = std::mem::transmute(vtbl(cl).add(6).read());
    f(cl, out)
}

// IAudioClient slot 10: Start / slot 11: Stop
pub unsafe fn ac_start(cl: *mut c_void) -> i32 {
    let f: extern "system" fn(*mut c_void) -> i32 = std::mem::transmute(vtbl(cl).add(10).read());
    f(cl)
}
#[allow(dead_code)]
pub unsafe fn ac_stop(cl: *mut c_void) -> i32 {
    let f: extern "system" fn(*mut c_void) -> i32 = std::mem::transmute(vtbl(cl).add(11).read());
    f(cl)
}

// IAudioClient slot 14: GetService(iid, out)
pub unsafe fn ac_get_service(cl: *mut c_void, iid: *const Guid, out: *mut *mut c_void) -> i32 {
    let f: extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32 =
        std::mem::transmute(vtbl(cl).add(14).read());
    f(cl, iid, out)
}

// IAudioRenderClient slot 3: GetBuffer(frames, out) / slot 4: ReleaseBuffer(frames, flags)
unsafe fn rc_get_buffer(rc: *mut c_void, frames: u32, out: *mut *mut u8) -> i32 {
    let f: extern "system" fn(*mut c_void, u32, *mut *mut u8) -> i32 =
        std::mem::transmute(vtbl(rc).add(3).read());
    f(rc, frames, out)
}
unsafe fn rc_release_buffer(rc: *mut c_void, frames: u32, flags: u32) -> i32 {
    let f: extern "system" fn(*mut c_void, u32, u32) -> i32 = std::mem::transmute(vtbl(rc).add(4).read());
    f(rc, frames, flags)
}

#[link(name = "ole32")]
extern "system" {
    pub fn CoInitializeEx(pv: *mut c_void, coinit: u32) -> i32;
    pub fn CoCreateInstance(
        clsid: *const Guid,
        unk: *mut c_void,
        clsctx: u32,
        iid: *const Guid,
        out: *mut *mut c_void,
    ) -> i32;
    pub fn CoUninitialize();
    pub fn CoTaskMemFree(p: *mut c_void);
}

#[link(name = "avrt")]
extern "system" {
    /// tells Windows this thread plays audio and must not be interrupted
    fn AvSetMmThreadCharacteristicsW(task: *const u16, index: *mut u32) -> *mut c_void;
}

#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(period: u32) -> u32;
}

// ---------------------------------------------------------------- graph

fn full() -> f64 {
    1.0
}
#[derive(Deserialize, Clone)]
pub struct GraphTrack {
    pub volume: f64,
    /// the slider on the track card: how loud the sound goes into the plugins
    #[serde(default = "full")]
    pub level: f64,
    /// the microphone is heard through this track
    #[serde(default)]
    pub monitor: bool,
    pub pan: f64,
    pub muted: bool,
    pub soloed: bool,
    #[serde(default)]
    pub fx: Vec<GraphFx>,
    /// beat maker tracks
    #[serde(default)]
    pub pad: Option<PadGraph>,
    /// automation: these replace the numbers above
    #[serde(default)]
    pub auto_volume: Curve,
    #[serde(default)]
    pub auto_level: Curve,
    #[serde(default)]
    pub auto_pan: Curve,
}

/// Automation: (beat, value), straight lines in between, in order of time.
pub type Curve = Vec<(f64, f64)>;
/// its value at a beat; None = not automated
pub fn ride(c: &Curve, beat: f64) -> Option<f64> {
    let i = c.partition_point(|p| p.0 <= beat);
    Some(match (i.checked_sub(1).and_then(|k| c.get(k)), c.get(i)) {
        (Some(a), Some(b)) => a.1 + (b.1 - a.1) * (beat - a.0) / (b.0 - a.0).max(1e-9),
        (Some(p), None) | (None, Some(p)) => p.1, // before the first, after the last: it stays there
        (None, None) => return None,
    })
}

/// One VST slot on a track. `id` references an instance registered through
/// load_fx; id 0 = not loaded yet (slot is skipped). Params are 0..1 in VST
/// index order, applied to the plugin change-only so editor-side tweaks are
/// never stomped by graph re-syncs.
#[derive(Deserialize, Clone)]
pub struct GraphFx {
    pub id: u32,
    #[serde(default)]
    pub bypass: bool,
    #[serde(default)]
    pub params: Vec<f32>,
    /// how much of the plugin is heard: 0 = only the sound before it, 1 = only the plugin
    #[serde(default = "one")]
    pub mix: f32,
    #[serde(default)]
    pub auto_mix: Curve,
}

#[derive(Deserialize, Clone)]
pub struct GraphClip {
    pub track: usize,
    pub start: f64, // beats
    pub len: f64,   // beats
    pub buffer: String,
    #[serde(default)]
    pub offset: usize, // samples into the buffer
    #[serde(default = "one")]
    pub gain: f32,
    #[serde(default)]
    pub fade_in: f64, // beats
    #[serde(default)]
    pub fade_out: f64, // beats
    /// runs the track's pattern instead of playing a sound …
    #[serde(default)]
    pub pad: bool,
    /// … from this beat of it
    #[serde(default)]
    pub phase: f64,
}
fn one() -> f32 {
    1.0
}

#[derive(Deserialize, Clone)]
pub struct Graph {
    pub tracks: Vec<GraphTrack>,
    pub clips: Vec<GraphClip>,
    pub total_beats: f64,
    /// plugin chain on the master, run on the full mix before the master fader
    #[serde(default)]
    pub master_fx: Vec<GraphFx>,
    #[serde(default)]
    pub auto_master: Curve,
    /// the tempo along the song; empty = the same all the way
    #[serde(default)]
    pub auto_bpm: Curve,
}

struct MeterShared {
    tracks: Vec<[AtomicU32; 2]>, // left, right: peak * 1e6
    master: [AtomicU32; 2],
}

impl MeterShared {
    fn new(n: usize) -> Self {
        MeterShared {
            tracks: (0..n).map(|_| Default::default()).collect(),
            master: Default::default(),
        }
    }
}

enum Cmd {
    SetGraph(Graph),
    SetBuffer(String, Arc<Vec<f32>>),
    AddInstance(Arc<FxInstance>),
    /// forget these plugins; the reply says none of them is in use any more
    DropInstances(Vec<u32>, std::sync::mpsc::Sender<()>),
    Play(f64, u32), // from this beat, after this many clicks
    Stop,
    Seek(f64),
    SetBpm(f64),
    SetLoop(bool, f64, f64),
    SetMaster(f64),
    SetMetronome(bool),
    Preview(Option<String>),
    /// a pad or piano key played by hand: track's pad, channel, key, strength, down
    Hit(String, String, u8, f32, bool),
    /// start keeping the microphone from this beat on (sent right after Play)
    Record(f64),
}

/// Audio-thread-side view of one fx slot. `applied` mirrors what has actually
/// been dispatched to the plugin, so re-sent graphs only push changed params.
struct FxSlot {
    inst_id: u32,
    bypass: bool,
    params: Vec<f32>,
    applied: Vec<f32>,
    mix: f32,
    auto_mix: Curve,
}

fn apply_slot_params(inst: &FxInstance, slot: &mut FxSlot) {
    let np = inst.num_params.max(0) as usize;
    for i in 0..slot.params.len().min(np) {
        let v = slot.params[i];
        if slot.applied.get(i).copied() != Some(v) {
            inst.set_param(i as i32, v);
        }
    }
    slot.applied = slot.params.clone();
}

/// What happens once the sound has faded out (a few ms, so nothing clicks).
enum Then {
    Stop,
    Jump(i64),
}

pub(crate) struct AudioState {
    graph: Graph,
    buffers: HashMap<String, Arc<Vec<f32>>>, // interleaved stereo f32 @44100
    fx: Vec<Vec<FxSlot>>,                    // per track, in chain order
    master_fx: Vec<FxSlot>,                  // master chain
    insts: HashMap<u32, Arc<FxInstance>>,    // id -> live plugin instance
    playing: bool,
    pos: i64,      // song position in whole samples: never rounds, never drifts
    from: i64,     // where playback last started
    bpm: f64,      // as set, used where it isn't automated
    tempo: Tempo,
    loop_on: bool,
    loop_start: f64,
    loop_len: f64,
    looped: bool,
    master_vol: f64,
    metronome: bool,
    // smoothing: every level change glides over one block
    gate: f32,                // fades clips in and out around play / stop / jump
    then: Option<Then>,
    gains: Vec<[f32; 4]>,     // per track: L→L, R→L, L→R, R→R
    levels: Vec<f32>,         // per track: level into the plugins
    mic: Mic,
    pads: Pads,
    runs: Vec<Run>,
    master_gain: f32,
    tail: i64,                // samples left for plugin echoes after stop
    click: Click,
    count: Option<CountIn>,
    preview: Preview,
}

/// listening to one sound from the library
#[derive(Default)]
struct Preview {
    buf: Option<Arc<Vec<f32>>>,
    at: usize,
    gain: f32,
    out: bool, // fading away
}
impl Preview {
    fn next(&mut self) -> [f32; 2] {
        let Some(b) = &self.buf else { return [0.0; 2] };
        self.gain = (self.gain + if self.out { -1.0 / 300.0 } else { 1.0 / 100.0 }).clamp(0.0, 1.0);
        let v = [b[self.at * 2] * self.gain, b[self.at * 2 + 1] * self.gain];
        self.at += 1;
        if (self.at + 1) * 2 > b.len() || (self.out && self.gain == 0.0) {
            self.buf = None;
        }
        v
    }
}

impl AudioState {
    fn new() -> Self {
        crate::resample::pitch_tables(); // ready before the first drum needs them
        AudioState {
            graph: Graph { tracks: vec![], clips: vec![], total_beats: f64::INFINITY, master_fx: vec![], auto_master: vec![], auto_bpm: vec![] },
            buffers: HashMap::new(),
            fx: Vec::new(),
            master_fx: Vec::new(),
            insts: HashMap::new(),
            playing: false,
            pos: 0,
            from: 0,
            bpm: 120.0,
            tempo: Tempo::new(120.0, &vec![]),
            loop_on: false,
            loop_start: 0.0,
            loop_len: 0.0,
            looped: false,
            master_vol: 1.0,
            metronome: false,
            gate: 0.0,
            then: None,
            gains: Vec::new(),
            levels: Vec::new(),
            mic: Mic { want: 880.0, ..Default::default() },
            pads: Pads::default(),
            runs: Vec::new(),
            master_gain: 1.0,
            tail: 0,
            click: Click::default(),
            count: None,
            preview: Preview::default(),
        }
    }
    fn at(&self, beat: f64) -> i64 {
        self.tempo.frame(beat).round() as i64
    }
    fn beat(&self) -> f64 {
        self.tempo.beat(self.pos as f64)
    }
    /// the tempo changed: stay on the same beat
    fn retime(&mut self) {
        let new = Tempo::new(self.bpm, &self.graph.auto_bpm);
        let old = std::mem::replace(&mut self.tempo, new);
        let same = |p: i64| self.tempo.frame(old.beat(p as f64)).round() as i64;
        let (pos, from) = (same(self.pos), same(self.from));
        if let Some(Then::Jump(p)) = &self.then {
            self.then = Some(Then::Jump(same(*p)));
        }
        self.pos = pos;
        self.from = from;
    }
    fn loop_range(&self) -> Option<(i64, i64)> {
        let r = (self.at(self.loop_start), self.at(self.loop_start + self.loop_len));
        (self.loop_on && r.1 > r.0).then_some(r)
    }
    fn play(&mut self, beat: f64) {
        let p = self.at(beat);
        self.looped = false;
        if self.playing {
            self.then = Some(Then::Jump(p));
        } else {
            self.pos = p;
            self.from = p;
            self.playing = true;
            self.gate = 0.0;
            self.then = None;
        }
    }
    fn busy(&self) -> bool {
        self.playing || self.tail > 0 || self.mic.on || self.count.is_some() || self.pads.sounding()
    }
}

/// Metronome tick: a short tone that keeps ringing across block borders.
struct CountIn {
    beat: f64,
    left: u32,
    first: bool,
    next: usize, // samples until the next click, or until the song starts
}

#[derive(Default)]
struct Click {
    age: usize,
    left: usize,
    freq: f32,
}
impl Click {
    const LEN: usize = 2200; // 50 ms
    fn hit(&mut self, accent: bool) {
        *self = Click { age: 0, left: Self::LEN, freq: if accent { 1760.0 } else { 1174.7 } };
    }
    fn next(&mut self) -> f32 {
        if self.left == 0 {
            return 0.0;
        }
        let t = self.age as f32 / SRATE as f32;
        let attack = (self.age as f32 / 40.0).min(1.0);
        let end = (self.left as f32 / 200.0).min(1.0);
        self.age += 1;
        self.left -= 1;
        (t * std::f32::consts::TAU * self.freq).sin() * (-t * 90.0).exp() * attack * end * 0.5
    }
}

struct Shared {
    beat_bits: AtomicU64,
    playing: AtomicBool,
    ended: AtomicBool,
    alive: AtomicBool, // false once the render thread gives up (device error)
    meters: Mutex<Arc<MeterShared>>,
    previewing: AtomicBool,
    scope: Mutex<(Vec<f32>, usize)>, // the last moments of the master, for its little display
    input: Arc<Input>,
    cfg: Arc<Mutex<AudioCfg>>,
    cfg_seq: AtomicU32,
    panel: AtomicBool,
    info: Arc<Mutex<AudioInfo>>,
}

// ---------------------------------------------------------------- mixing

const BLOCK: usize = 256;
const SCOPE: usize = 4096;

/// scratch space, reused every block
/// Hearing yourself: takes the microphone in small irregular portions and
/// plays it out evenly. Two devices never run at exactly the same speed, so it
/// speeds up or slows down by a hair to keep the delay short and constant.
#[derive(Default)]
struct Mic {
    on: bool,
    want: f64, // frames kept in reserve
    had: f64,  // average reserve
    usual: f64, // what that average settled at
    age: u32,
    at: f64,
    going: bool,
    gain: f32,
    keep: Vec<[f32; 2]>,
    out: Vec<f32>,
}
impl Mic {
    fn read(&mut self, n: usize, input: &Input) {
        self.out.clear();
        self.out.resize(n * 2, 0.0);
        if let Ok(mut q) = input.live.lock() {
            self.keep.extend(q.drain(..));
        }
        if self.keep.len() as f64 > self.want * 4.0 + 2048.0 {
            let cut = self.keep.len() - self.want as usize - 4; // fell far behind: catch up
            self.keep.drain(..cut);
            self.at = 0.0;
        }
        if !self.going {
            if (self.keep.len() as f64) < self.want + 4.0 {
                return;
            }
            self.going = true;
            self.gain = 0.0;
            self.age = 0;
            self.at = 0.0;
        }
        // listen for two seconds what is normal for this pair of devices, then
        // hold on to it with changes far too small to hear
        self.age += 1;
        let share = (1.0 / self.age as f64).max(0.003);
        self.had += (self.keep.len() as f64 - self.had) * share;
        if self.age <= 350 {
            self.usual = self.had;
        }
        let step = 1.0 + ((self.had - self.usual) / 44100.0 * 0.5).clamp(-0.0008, 0.0008);
        for i in 0..n {
            let k = self.at as usize;
            if k + 3 >= self.keep.len() {
                self.going = false; // ran dry: build up the reserve again
                break;
            }
            let t = (self.at - k as f64) as f32;
            self.gain = (self.gain + 1.0 / 220.0).min(1.0);
            for c in 0..2 {
                let [a, b, d, e] = [self.keep[k][c], self.keep[k + 1][c], self.keep[k + 2][c], self.keep[k + 3][c]];
                let v = b + 0.5 * t * (d - a + t * (2.0 * a - 5.0 * b + 4.0 * d - e + t * (3.0 * (b - d) + e - a)));
                self.out[i * 2 + c] = v * self.gain;
            }
            self.at += step;
        }
        let used = (self.at as usize).min(self.keep.len());
        self.keep.drain(..used);
        self.at -= used as f64;
    }
}

pub(crate) struct Work {
    mix: Vec<f32>,
    track: Vec<f32>,
    fx: FxBuffers,
}

fn peak(a: &AtomicU32, v: f32) {
    a.fetch_max((v.min(4000.0) * 1.0e6) as u32, Ordering::Relaxed); // kept until read, so no hit is missed
}

/// Fill `out` (interleaved stereo @44100). Works in small blocks that are cut
/// exactly at loop borders, so every sample of the song is played exactly once.
fn render(st: &mut AudioState, out: &mut [f32], w: &mut Work, meters: &MeterShared, shared: &Shared) {
    let mut out = out;
    while !out.is_empty() {
        let mut n = (out.len() / 2).min(BLOCK);
        // 1, 2, 3, 4 … then the song starts on the very next beat
        if let Some(mut c) = st.count.take() {
            if c.next == 0 && c.left == 0 {
                st.playing = false;
                st.play(c.beat);
            } else {
                if c.next == 0 {
                    st.click.hit(c.first);
                    c.first = false;
                    c.left -= 1;
                    c.next = (SRATE * 60.0 / st.tempo.bpm(c.beat)).round() as usize;
                }
                n = n.min(c.next);
                c.next -= n;
                st.count = Some(c);
            }
        }
        if st.playing {
            if let Some((a, b)) = st.loop_range() {
                if st.pos == b {
                    st.pos = a;
                    st.looped = true;
                    st.pads.release();
                }
                if st.pos < b {
                    let room = (b - st.pos) as usize;
                    if room < n {
                        if let Some(c) = &mut st.count {
                            c.next += n - room;
                        }
                        n = room;
                    }
                }
            }
        }
        let (now, rest) = out.split_at_mut(n * 2);
        out = rest;
        // always run the FX chain so synths like Serum keep getting process()
        // calls even when the transport is stopped — otherwise Serum reports
        // "DAW suspended processing"
        if !st.busy() && st.click.left == 0 && st.preview.buf.is_none() {
            // nothing playing and nothing scheduled: still run the chain so
            // loaded plugins (synths) keep receiving process() calls
        }
        let beat = st.beat();
        plug::set_transport(beat, st.tempo.bpm(beat), st.playing, st.pos);
        if st.mic.on {
            st.mic.read(now.len() / 2, &shared.input);
        }
        render_block(st, now, w, meters);
        if st.playing {
            st.pos += n as i64;
            if st.gate == 0.0 {
                match st.then.take() {
                    Some(Then::Stop) => {
                        st.playing = false;
                        st.pads.release();
                        let rings = st.fx.iter().any(|f| !f.is_empty()) || !st.master_fx.is_empty()
                            || st.graph.tracks.iter().filter_map(|t| t.pad.as_ref()).any(|p| p.chans.iter().any(|c| c.plugin));
                        st.tail = if rings { SRATE as i64 * 6 } else { 0 };
                    }
                    Some(Then::Jump(p)) => {
                        st.pos = p;
                        st.from = p;
                    }
                    None => {}
                }
            }
            if !st.loop_on && st.beat() >= st.graph.total_beats {
                st.playing = false;
                st.pads.release();
                shared.ended.store(true, Ordering::Relaxed);
            }
        } else {
            st.tail = (st.tail - n as i64).max(0);
        }
    }
}

fn mix_clip(c: &GraphClip, buf: &[f32], cs: i64, ce: i64, pos: i64, tempo: &Tempo, out: &mut [f32]) {
    let n = (out.len() / 2) as i64;
    let (a, b) = (cs.max(pos), ce.min(pos + n));
    let end_beat = c.start + c.len;
    let fi = (tempo.frame(c.start + c.fade_in) - tempo.frame(c.start)) as f32;
    let fo = (tempo.frame(end_beat) - tempo.frame(end_beat - c.fade_out)) as f32;
    let end = ce.min(cs + (buf.len() / 2) as i64 - c.offset as i64);
    for t in a..b.min(end) {
        let k = ((t - cs) as usize + c.offset) * 2;
        let (into, left) = ((t - cs) as f32, (end - t) as f32);
        // last 1.5 ms always fade, so cutting a clip never clicks
        let mut g = c.gain * (left / 64.0).min(1.0);
        if fi > 0.0 && into < fi {
            g *= into / fi;
        }
        let left = (ce - t) as f32;
        if fo > 0.0 && left < fo {
            g *= left / fo;
        }
        if c.offset > 0 {
            g *= (into / 32.0).min(1.0); // starts mid-recording: same at the front
        }
        let o = (t - pos) as usize * 2;
        out[o] += buf[k] * g;
        out[o + 1] += buf[k + 1] * g;
    }
}

fn render_block(st: &mut AudioState, out: &mut [f32], w: &mut Work, meters: &MeterShared) {
    let n = out.len() / 2;
    let Work { mix, track, fx } = w;
    mix.clear();
    mix.resize(n * 2, 0.0);
    let beat_now = st.tempo.beat((st.pos + n as i64) as f64); // where automation is at the end of this block
    let any_solo = st.graph.tracks.iter().any(|t| t.soloed);
    // tracks with RakuTune come last: by then the others are in the mix, and that is
    // the beat it listens to. Without one, everything runs in the usual order.
    let listener = |slots: &[FxSlot]| slots.iter().any(|s| !s.bypass && st.insts.get(&s.inst_id).is_some_and(|i| i.listens));
    let last: Vec<bool> = if st.insts.values().any(|i| i.listens) { st.fx.iter().map(|f| listener(f)).collect() } else { Vec::new() };
    let is_last = |ti: usize| last.get(ti).copied().unwrap_or(false);
    fx.has_beat = false;
    st.gains.resize(st.graph.tracks.len(), [0.0; 4]);
    st.levels.resize(st.graph.tracks.len(), 1.0);

    // clip gate: opens in 1.5 ms, closes in 6 ms
    let gate0 = st.gate;
    let step = if st.playing && st.then.is_none() { 1.0 / 64.0 } else { -1.0 / 256.0 };
    st.gate = (gate0 + step * n as f32).clamp(0.0, 1.0);

    let order = (0..st.graph.tracks.len()).filter(|&t| !is_last(t)).chain((0..st.graph.tracks.len()).filter(|&t| is_last(t)));
    for ti in order {
        let tr = &st.graph.tracks[ti];
        if is_last(ti) && !fx.has_beat {
            hear(fx, mix, n);
        }
        let on = !tr.muted && (!any_solo || tr.soloed);
        let to = if on {
            pan_gains(ride(&tr.auto_pan, beat_now).unwrap_or(tr.pan), ride(&tr.auto_volume, beat_now).unwrap_or(tr.volume))
        } else {
            [0.0; 4]
        };
        let from = st.gains[ti];
        st.gains[ti] = to;
        // (pads keep running while muted, so they are in step when they come back)
        if from == [0.0; 4] && to == [0.0; 4] && tr.pad.is_none() {
            continue; // off and already faded out
        }
        track.clear();
        track.resize(n * 2, 0.0);
        if st.playing {
            // RakuTune needs a moment to work: its track is read that much ahead,
            // around the corner where a loop ends → [(song position, place in this block, length)]
            let mut parts = [(st.pos, 0, n), (0, 0, 0)];
            if is_last(ti) {
                let ahead: i64 = st.fx[ti].iter().filter(|s| !s.bypass).filter_map(|s| st.insts.get(&s.inst_id)).map(|i| i.ahead()).sum();
                let from = st.pos + ahead;
                parts[0].0 = from;
                if let Some((a, b)) = st.loop_range().filter(|&(a, b)| st.pos < b && b - a > ahead) {
                    let left = (b - from).clamp(0, n as i64) as usize;
                    parts = [(from, 0, left), (a + (from + left as i64 - b), left, n - left)];
                }
            }
            for c in st.graph.clips.iter().filter(|c| c.track == ti && !c.pad) {
                let (cs, ce) = (st.tempo.frame(c.start).round() as i64, st.tempo.frame(c.start + c.len).round() as i64);
                for (from, at, len) in parts {
                    if len == 0 || ce <= from || cs >= from + len as i64 {
                        continue;
                    }
                    if let Some(b) = st.buffers.get(&c.buffer) {
                        mix_clip(c, b, cs, ce, from, &st.tempo, &mut track[at * 2..(at + len) * 2]);
                    }
                }
            }
            if gate0 != 1.0 || st.gate != 1.0 {
                for i in 0..n {
                    let g = (gate0 + step * i as f32).clamp(0.0, 1.0);
                    track[i * 2] *= g;
                    track[i * 2 + 1] *= g;
                }
            }
        }
        if let Some(p) = &tr.pad {
            st.runs.clear();
            st.runs.extend(st.graph.clips.iter().filter(|c| c.track == ti && c.pad).map(|c| Run { start: c.start, len: c.len, phase: c.phase }));
            let now = Moment { pos: st.pos, tempo: &st.tempo, playing: st.playing, leaving: st.then.is_some() };
            st.pads.render(p, &st.runs, &now, &st.insts, &st.buffers, track, fx);
        }
        if tr.monitor && st.mic.on {
            for (t, m) in track.iter_mut().zip(&st.mic.out) {
                *t += m;
            }
        }
        let (l0, l1) = (st.levels[ti], ride(&tr.auto_level, beat_now).unwrap_or(tr.level) as f32);
        st.levels[ti] = l1;
        if l0 != 1.0 || l1 != 1.0 {
            for i in 0..n {
                let g = l0 + (l1 - l0) * i as f32 / n as f32;
                track[i * 2] *= g;
                track[i * 2 + 1] *= g;
            }
        }
        if let Some(slots) = st.fx.get(ti) {
            run_fx_chain(slots, &st.insts, track, n, fx, beat_now);
        }
        let mut top = [0f32; 2];
        for i in 0..n {
            let k = i as f32 / n as f32;
            let g = |x: usize| from[x] + (to[x] - from[x]) * k;
            let (l, r) = (track[i * 2], track[i * 2 + 1]);
            let (a, b) = (l * g(0) + r * g(1), l * g(2) + r * g(3));
            mix[i * 2] += a;
            mix[i * 2 + 1] += b;
            top = [top[0].max(a.abs()), top[1].max(b.abs())];
        }
        if let Some(m) = meters.tracks.get(ti) {
            peak(&m[0], top[0]);
            peak(&m[1], top[1]);
        }
    }

    // master chain: whole mix → plugins → master fader. The metronome joins
    // after the plugins so its clicks stay clean.
    if listener(&st.master_fx) {
        hear(fx, mix, n);
    }
    run_fx_chain(&st.master_fx, &st.insts, mix, n, fx, beat_now);

    let (g0, g1) = (st.master_gain, ride(&st.graph.auto_master, beat_now).unwrap_or(st.master_vol) as f32);
    st.master_gain = g1;
    let mut top = [0f32; 2];
    let mut beat = st.beat().ceil() as i64;
    if st.at(beat as f64 - 1.0) == st.pos {
        beat -= 1; // exactly on one, give or take the last digit
    }
    let mut next = if st.metronome && st.playing && st.then.is_none() { st.at(beat as f64) } else { i64::MAX };
    for i in 0..n {
        if st.pos + i as i64 == next {
            st.click.hit(beat % 4 == 0);
            beat += 1;
            next = st.at(beat as f64);
        }
        let c = st.click.next();
        let g = g0 + (g1 - g0) * i as f32 / n as f32;
        let p = st.preview.next();
        let (l, r) = ((mix[i * 2] + c) * g + p[0], (mix[i * 2 + 1] + c) * g + p[1]);
        out[i * 2] = l;
        out[i * 2 + 1] = r;
        top = [top[0].max(l.abs()), top[1].max(r.abs())];
    }
    peak(&meters.master[0], top[0]);
    peak(&meters.master[1], top[1]);
}

/// what is in the mix so far, as the second input of a plugin that listens to it
fn hear(fx: &mut FxBuffers, mix: &[f32], n: usize) {
    fx.ensure(n);
    fx.has_beat = true;
    let (l, r) = (fx.beat0.slice(n), fx.beat1.slice(n));
    for i in 0..n {
        l[i] = mix[i * 2];
        r[i] = mix[i * 2 + 1];
    }
}

/// Stereo balance: in the middle the sound is untouched; turning to one side
/// folds the other side over. Same rule the export uses.
pub fn pan_gains(pan: f64, vol: f64) -> [f32; 4] {
    let (p, v) = (pan.clamp(-1.0, 1.0), vol as f32);
    let q = std::f64::consts::FRAC_PI_2;
    if p <= 0.0 {
        let (s, c) = ((p + 1.0) * q).sin_cos();
        let c = if p == 0.0 { 0.0 } else { c };
        [v, c as f32 * v, 0.0, s as f32 * v]
    } else {
        let (s, c) = (p * q).sin_cos();
        [c as f32 * v, 0.0, s as f32 * v, v]
    }
}

// Run a VST chain (track or master) over interleaved stereo audio in
// tsc. De-interleave → per-slot processReplacing → copy-back between slots →
// re-interleave. No allocation after warm-up (FxBuffers grow on demand).
fn run_fx_chain(
    slots: &[FxSlot],
    insts: &HashMap<u32, Arc<FxInstance>>,
    tsc: &mut [f32],
    frames: usize,
    bufs: &mut FxBuffers,
    beat: f64,
) {
    if slots.is_empty() || frames == 0 {
        return;
    }
    bufs.ensure(frames);
    {
        let (l, r) = (&mut bufs.in0, &mut bufs.in1);
        let (l, r) = (l.slice(frames), r.slice(frames));
        for i in 0..frames {
            l[i] = tsc[i * 2];
            r[i] = tsc[i * 2 + 1];
        }
    }
    for slot in slots {
        if slot.bypass {
            continue;
        }
        let inst = match insts.get(&slot.inst_id) {
            Some(a) => a,
            None => continue, // not loaded yet — slot passes audio through
        };
        // outputs become the next slot's inputs; a plugin that can't run
        // (crashed, synth, busy loading settings) lets the sound through
        if inst.process(bufs, frames, ride(&slot.auto_mix, beat).map_or(slot.mix, |v| v as f32)) {
            std::mem::swap(&mut bufs.in0, &mut bufs.out0);
            std::mem::swap(&mut bufs.in1, &mut bufs.out1);
        }
    }
    let (l, r) = (bufs.in0.slice(frames), bufs.in1.slice(frames));
    for i in 0..frames {
        tsc[i * 2] = l[i];
        tsc[i * 2 + 1] = r[i];
    }
}

// ---------------------------------------------------------------- audio thread

struct Device {
    en: *mut c_void,
    dev: *mut c_void,
    cl: *mut c_void,
    rc: *mut c_void,
    frames: u32,
    rate: f64,
}
impl Device {
    /// the current default output, running at its own sample rate
    unsafe fn open(id: &str) -> Option<Device> {
        let mut d = Device { en: std::ptr::null_mut(), dev: std::ptr::null_mut(), cl: std::ptr::null_mut(), rc: std::ptr::null_mut(), frames: 0, rate: SRATE };
        let ok = CoCreateInstance(&CLSID_MMDEVICE_ENUMERATOR, std::ptr::null_mut(), CLSCTX_ALL, &IID_IMMDEVICE_ENUMERATOR, &mut d.en) == 0
            && devices::pick_device(d.en, false, id).map(|x| d.dev = x).is_some()
            && device_activate(d.dev, &IID_IAUDIOCLIENT, &mut d.cl) == 0
            && {
                d.rate = ac_mix_rate(d.cl);
                let r = d.rate as u32;
                let fmt = WaveFormatEx {
                    w_format_tag: 3, // IEEE float
                    n_channels: 2,
                    n_samples_per_sec: r,
                    n_avg_bytes_per_sec: r * 8,
                    n_block_align: 8,
                    w_bits_per_sample: 32,
                    cb_size: 0,
                };
                ac_initialize(d.cl, &fmt) == 0
            }
            && ac_get_service(d.cl, &IID_IAUDIO_RENDERCLIENT, &mut d.rc) == 0
            && ac_buffer_size(d.cl, &mut d.frames) == 0
            && d.frames > 0
            && ac_start(d.cl) == 0;
        ok.then_some(d)
    }
}
impl Drop for Device {
    fn drop(&mut self) {
        unsafe {
            if !self.rc.is_null() {
                ac_stop(self.cl);
            }
            for p in [self.rc, self.cl, self.dev, self.en] {
                com_release(p);
            }
        }
    }
}

/// Everything needed to make sound, whoever asks for it: the Windows loop
/// below or an ASIO driver's own callback.
pub struct Core {
    rx: rtrb::Consumer<Cmd>,
    st: AudioState,
    w: Work,
    rs: Resampler,
    shared: Arc<Shared>,
}
impl Core {
    /// how much microphone to keep in reserve: enough to cover the gaps
    /// between the portions this device delivers
    pub fn set_reserve(&mut self, frames: f64) {
        self.st.mic.want = frames;
        self.st.mic.going = false;
    }
    pub fn set_rate(&mut self, rate: f64) {
        self.rs = Resampler::new(SRATE, rate);
    }

    /// take in what the app asked for since last time
    pub fn pump(&mut self) {
        let (st, shared) = (&mut self.st, &self.shared);
        // drain all pending commands (never blocks the render path)
        while let Ok(c) = self.rx.pop() {
            match c {
                Cmd::SetGraph(g) => {
                    // rebuild fx slots, carrying over each instance's
                    // `applied` set so unchanged params are never
                    // re-dispatched (preserves in-editor tweaks, also when
                    // a chain is reordered)
                    let mut applied: HashMap<u32, Vec<f32>> = HashMap::new();
                    for slot in std::mem::take(&mut st.fx)
                        .into_iter()
                        .flatten()
                        .chain(std::mem::take(&mut st.master_fx))
                    {
                        applied.insert(slot.inst_id, slot.applied);
                    }
                    let insts = &st.insts;
                    let mut build = |list: &Vec<GraphFx>| -> Vec<FxSlot> {
                        list.iter()
                            .map(|f| {
                                let mut slot = FxSlot {
                                    inst_id: f.id,
                                    bypass: f.bypass,
                                    params: f.params.clone(),
                                    mix: f.mix.clamp(0.0, 1.0),
                                    auto_mix: f.auto_mix.clone(),
                                    applied: applied.remove(&f.id).unwrap_or_default(),
                                };
                                if let Some(inst) = insts.get(&slot.inst_id) {
                                    apply_slot_params(inst, &mut slot);
                                }
                                slot
                            })
                            .collect()
                    };
                    st.fx = g.tracks.iter().map(|t| build(&t.fx)).collect();
                    st.master_fx = build(&g.master_fx);
                    let retime = st.graph.auto_bpm != g.auto_bpm;
                    st.graph = g;
                    if retime {
                        st.retime();
                    }
                    let pads: Vec<&PadGraph> = st.graph.tracks.iter().filter_map(|t| t.pad.as_ref()).collect();
                    st.pads.retain(&pads, &st.insts, &mut self.w.fx);
                    let hear = st.graph.tracks.iter().any(|t| t.monitor);
                    if hear != st.mic.on {
                        st.mic = Mic { on: hear, want: st.mic.want, ..Default::default() };
                        shared.input.listen.store(hear, Ordering::Relaxed);
                        if let Ok(mut q) = shared.input.live.lock() {
                            q.clear();
                        }
                    }
                    let mut m = shared.meters.lock().unwrap();
                    if m.tracks.len() != st.graph.tracks.len() {
                        *m = Arc::new(MeterShared::new(st.graph.tracks.len()));
                    }
                }
                Cmd::AddInstance(a) => {
                    let id = a.id;
                    st.insts.insert(id, a.clone());
                    for slot in st.fx.iter_mut().flatten().chain(st.master_fx.iter_mut()) {
                        if slot.inst_id == id {
                            slot.applied.clear();
                            apply_slot_params(&a, slot);
                        }
                    }
                }
                Cmd::DropInstances(ids, done) => {
                    for id in ids {
                        st.insts.remove(&id);
                    }
                    let _ = done.send(());
                }
                Cmd::SetBuffer(id, v) => {
                    st.buffers.insert(id, v);
                }
                Cmd::Play(beat, clicks) => {
                    st.count = None;
                    if clicks == 0 {
                        st.play(beat);
                    } else {
                        if st.playing {
                            st.then = Some(Then::Stop);
                        } else {
                            st.pos = st.at(beat);
                        }
                        st.count = Some(CountIn { beat, left: clicks, first: true, next: 0 });
                    }
                    shared.ended.store(false, Ordering::Relaxed);
                }
                Cmd::Stop => {
                    st.count = None;
                    if st.playing {
                        st.then = Some(Then::Stop);
                    }
                }
                Cmd::Seek(beat) => {
                    if st.playing {
                        st.play(beat);
                    } else {
                        st.pos = st.at(beat);
                    }
                }
                Cmd::SetBpm(b) => {
                    st.bpm = b;
                    st.retime();
                }
                Cmd::SetLoop(on, s, l) => {
                    st.loop_on = on;
                    st.loop_start = s;
                    st.loop_len = l;
                }
                Cmd::SetMaster(v) => st.master_vol = v,
                Cmd::SetMetronome(on) => st.metronome = on,
                Cmd::Preview(None) => st.preview.out = true,
                Cmd::Preview(Some(id)) => {
                    st.preview = Preview { buf: st.buffers.get(&id).filter(|b| b.len() >= 2).cloned(), ..Default::default() }
                }
                Cmd::Hit(pad, chan, key, vel, on) => {
                    if let Some(p) = st.graph.tracks.iter().filter_map(|t| t.pad.as_ref()).find(|p| p.id == pad) {
                        st.pads.hit(p, &chan, key, vel, on, &st.buffers);
                        if on || p.chans.iter().any(|c| c.plugin) {
                            st.tail = st.tail.max(SRATE as i64 * 6); // let it ring
                        }
                    }
                }
                Cmd::Record(beat) => shared.input.start(st.at(beat) as f64),
            }
        }

        shared.playing.store(st.playing, Ordering::Relaxed);
        if !st.busy() {
            // stopped: knob moves still have to reach the plugins
            let beat = st.beat();
            plug::set_transport(beat, st.tempo.bpm(beat), false, st.pos);
            for inst in st.insts.values() {
                inst.idle_audio();
            }
        }
        shared.previewing.store(st.preview.buf.is_some(), Ordering::Relaxed);
    }

    /// Tell everyone where the song is for the listener. `behind` = samples
    /// (44.1 kHz) still on their way to the speakers. Returns that position.
    pub fn publish(&mut self, behind: f64) -> Option<f64> {
        let st = &self.st;
        let raw = st.pos as f64 - behind - self.rs.delay();
        let steady = st.playing && st.then.is_none();
        *self.shared.input.heard.lock().unwrap() = Heard { at: devices::now(), pos: raw, valid: steady };
        let mut heard = if st.playing { raw } else { st.pos as f64 };
        if st.playing {
            match st.loop_range() {
                Some((a, b)) if st.looped && heard < a as f64 => heard += (b - a) as f64,
                _ => heard = heard.max(st.from as f64),
            }
        }
        self.shared.beat_bits.store(st.tempo.beat(heard).to_bits(), Ordering::Relaxed);
        steady.then_some(raw)
    }

    /// fill `out` (stereo, at the device's rate)
    pub fn produce(&mut self, out: &mut [f32]) {
        let meters = self.shared.meters.lock().map(|m| m.clone()).unwrap_or_else(|_| Arc::new(MeterShared::new(0)));
        let (st, w, shared) = (&mut self.st, &mut self.w, &self.shared);
        self.rs.fill(out, |chunk| {
            render(st, chunk, w, &meters, shared);
            if let Ok(mut s) = shared.scope.try_lock() {
                let (ring, at) = &mut *s;
                for f in chunk.chunks_exact(2) {
                    ring[*at] = (f[0] + f[1]) * 0.5;
                    *at = (*at + 1) % SCOPE;
                }
            }
        });
        for v in out.iter_mut() {
            *v = if v.is_finite() { v.clamp(-CEILING, CEILING) } else { 0.0 };
        }
    }
}

enum Out {
    None,
    Windows(Device),
    Asio(Asio),
}

fn audio_thread(rx: rtrb::Consumer<Cmd>, shared: Arc<Shared>, stop: Arc<AtomicBool>) {
    unsafe {
        timeBeginPeriod(1);
        CoInitializeEx(std::ptr::null_mut(), 2); // apartment threaded: ASIO drivers need it
        let task: Vec<u16> = "Pro Audio\0".encode_utf16().collect();
        AvSetMmThreadCharacteristicsW(task.as_ptr(), &mut 0);
        let core = Arc::new(Mutex::new(Core {
            rx,
            st: AudioState::new(),
            w: Work { mix: Vec::with_capacity(BLOCK * 2), track: Vec::with_capacity(BLOCK * 2), fx: FxBuffers::new(BLOCK) },
            rs: Resampler::new(SRATE, SRATE),
            shared: shared.clone(),
        }));
        let mut out = Out::None;
        let mut seq = shared.cfg_seq.load(Ordering::SeqCst);
        let mut retry = std::time::Instant::now() - Duration::from_secs(5);

        while !stop.load(Ordering::Relaxed) {
            let s = shared.cfg_seq.load(Ordering::SeqCst);
            if s != seq {
                seq = s;
                out = Out::None; // close the old device before opening the next
                retry = std::time::Instant::now() - Duration::from_secs(5);
            }
            match &mut out {
                Out::None => {
                    shared.alive.store(false, Ordering::Relaxed);
                    core.lock().unwrap().pump();
                    if retry.elapsed() < Duration::from_millis(700) {
                        thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                    retry = std::time::Instant::now();
                    let cfg = shared.cfg.lock().unwrap().clone();
                    let mut error = String::new();
                    if cfg.asio {
                        match Asio::open(&cfg, &core, &shared.input, &shared.info) {
                            Ok(a) => out = Out::Asio(a),
                            Err(e) => error = e + ". Using Windows audio instead.",
                        }
                    }
                    if let Out::None = out {
                        let d = Device::open(&cfg.output);
                        let mut i = shared.info.lock().unwrap();
                        i.asio = false;
                        i.outputs = 0;
                        i.error = if d.is_none() && error.is_empty() { "No output device found".into() } else { error };
                        if let Some(d) = d {
                            i.rate = d.rate;
                            i.delay_ms = d.frames as f64 / d.rate * 1000.0;
                            core.lock().unwrap().set_rate(d.rate);
                            core.lock().unwrap().set_reserve(880.0);
                            out = Out::Windows(d);
                        }
                    }
                }
                Out::Asio(a) => {
                    // the driver calls us; this thread only answers its windows
                    shared.alive.store(true, Ordering::Relaxed);
                    if shared.panel.swap(false, Ordering::Relaxed) {
                        a.panel();
                    }
                    pump_messages();
                    if !a.healthy() {
                        out = Out::None;
                        continue;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Out::Windows(d) => {
                    shared.alive.store(true, Ordering::Relaxed);
                    let mut core = core.lock().unwrap();
                    core.pump();
                    let mut padding: u32 = 0;
                    if ac_current_padding(d.cl, &mut padding) != 0 {
                        drop(core);
                        out = Out::None;
                        continue;
                    }
                    core.publish(padding as f64 / d.rate * SRATE);
                    // while you hear yourself, as little as possible waits in line
                    let most = if core.st.mic.on { d.frames.min((d.rate * 0.024) as u32) } else { d.frames };
                    let room = most.saturating_sub(padding);
                    if (room as usize) < (d.rate * 0.003) as usize {
                        drop(core);
                        thread::sleep(Duration::from_millis(1));
                        continue;
                    }
                    let mut p: *mut u8 = std::ptr::null_mut();
                    if rc_get_buffer(d.rc, room, &mut p) != 0 {
                        drop(core);
                        out = Out::None;
                        continue;
                    }
                    core.produce(std::slice::from_raw_parts_mut(p as *mut f32, room as usize * 2));
                    rc_release_buffer(d.rc, room, 0);
                }
            }
        }
        drop(out);
        CoUninitialize();
        shared.alive.store(false, Ordering::Relaxed);
    }
}

#[link(name = "user32")]
extern "system" {
    fn PeekMessageW(msg: *mut [usize; 6], hwnd: usize, min: u32, max: u32, remove: u32) -> i32;
    fn TranslateMessage(msg: *const [usize; 6]) -> i32;
    fn DispatchMessageW(msg: *const [usize; 6]) -> isize;
}
unsafe fn pump_messages() {
    let mut m = [0usize; 6];
    for _ in 0..50 {
        if PeekMessageW(&mut m, 0, 0, 0, 1) == 0 {
            break;
        }
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }
}

// ---------------------------------------------------------------- napi surface

#[napi]
pub struct RakuEngine {
    tx: Option<rtrb::Producer<Cmd>>,
    handle: Option<JoinHandle<()>>,
    mic: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
    stop: Arc<AtomicBool>,
    fx_seq: u32,
    fx: Arc<Mutex<FxTable>>,
    sounds: HashMap<String, Arc<Vec<f32>>>, // the same ones the audio thread has, for export
}

#[derive(Default)]
struct FxTable {
    by_id: HashMap<u32, Arc<FxInstance>>,
    by_key: HashMap<String, Arc<FxInstance>>,
    fresh: Vec<Arc<FxInstance>>, // loaded, not yet known to the audio thread
    offline: HashMap<u32, (Arc<FxInstance>, usize)>, // + samples rendered so far
    offline_pads: HashMap<u32, Arc<Mutex<PadExport>>>,
}

/// one pad track being exported
extern "C" {
    fn raku_stretch(input: *const f32, in_n: usize, output: *mut f32, out_n: usize, rate: f32);
}
pub struct StretchTask {
    audio: Vec<f32>,
    frames: usize,
}
impl Task for StretchTask {
    type Output = Vec<f32>;
    type JsValue = Float32Array;
    fn compute(&mut self) -> Result<Vec<f32>> {
        let n = self.audio.len() / 2;
        let mut out = vec![0f32; self.frames * 2];
        if n > 0 && self.frames > 0 {
            unsafe { raku_stretch(self.audio.as_ptr(), n, out.as_mut_ptr(), self.frames, SRATE as f32) };
        }
        Ok(out)
    }
    fn resolve(&mut self, _env: Env, o: Vec<f32>) -> Result<Float32Array> {
        Ok(Float32Array::new(o))
    }
}

struct PadExport {
    pad: PadGraph,
    runs: Vec<Run>,
    tempo: Tempo,
    pos: i64,
    pads: Pads,
    insts: HashMap<u32, Arc<FxInstance>>,
    buffers: HashMap<String, Arc<Vec<f32>>>,
    fx: FxBuffers,
}
#[derive(Deserialize)]
struct PadExportJob {
    pad: PadGraph,
    clips: Vec<GraphClip>,
    bpm: f64,
    #[serde(default)]
    tempo: Curve,
    /// channel → its plugin and settings
    plugins: HashMap<String, (String, Option<String>)>,
}

#[napi(object)]
pub struct FxLoad {
    pub id: u32,
    pub name: String,
    pub num_params: u32,
    pub has_editor: bool,
    /// false for synths
    pub is_effect: bool,
    /// samples its sound comes late, where Raku makes up for it
    pub ahead: u32,
}

// promises: compute() waits on a worker thread, never on the window's thread
type Reply<T> = std::sync::mpsc::Receiver<T>;
fn gone<E>(_: E) -> Error {
    Error::new(Status::GenericFailure, "the plugin crashed")
}
fn fail(e: String) -> Error {
    Error::new(Status::GenericFailure, e)
}
macro_rules! task {
    ($name:ident, $msg:ty, $out:ty, $js:ty, $wait:expr, $conv:expr) => {
        pub struct $name(Reply<$msg>);
        impl Task for $name {
            type Output = $out;
            type JsValue = $js;
            fn compute(&mut self) -> Result<Self::Output> {
                let m = self.0.recv().map_err(gone)?;
                #[allow(clippy::redundant_closure_call)]
                ($wait)(m)
            }
            fn resolve(&mut self, _env: Env, o: Self::Output) -> Result<Self::JsValue> {
                #[allow(clippy::redundant_closure_call)]
                Ok(($conv)(o))
            }
        }
    };
}
task!(LoadTask, plug::Res<Arc<FxInstance>>, Arc<FxInstance>, FxLoad, |m: plug::Res<_>| m.map_err(fail), |i: Arc<FxInstance>| FxLoad {
    id: i.id,
    name: i.name.clone(),
    num_params: i.num_params.max(0) as u32,
    has_editor: i.has_editor,
    is_effect: i.is_effect,
    ahead: i.ahead() as u32,
});
task!(UnitTask, plug::Res<()>, (), (), |m: plug::Res<()>| m.map_err(fail), |_| ());
task!(TextTask, String, String, String, Ok, |s| s);
task!(IdTask, plug::Res<u32>, u32, u32, |m: plug::Res<_>| m.map_err(fail), |i| i);
task!(AudioTask, plug::Res<Vec<f32>>, Vec<f32>, Float32Array, |m: plug::Res<_>| m.map_err(fail), Float32Array::new);

#[napi]
impl RakuEngine {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        let (tx, rx) = rtrb::RingBuffer::new(1024);
        let shared = Arc::new(Shared {
            beat_bits: AtomicU64::new(0f64.to_bits()),
            ended: AtomicBool::new(false),
            playing: AtomicBool::new(false),
            alive: AtomicBool::new(false),
            meters: Mutex::new(Arc::new(MeterShared::new(0))),
            previewing: AtomicBool::new(false),
            scope: Mutex::new((vec![0.0; SCOPE], 0)),
            input: Default::default(),
            cfg: Default::default(),
            cfg_seq: AtomicU32::new(0),
            panel: AtomicBool::new(false),
            info: Default::default(),
        });
        let stop = Arc::new(AtomicBool::new(false));
        let handle = thread::spawn({
            let shared = shared.clone();
            let stop = stop.clone();
            move || audio_thread(rx, shared, stop)
        });
        let mic = thread::spawn({
            let (i, c, n, stop) = (shared.input.clone(), shared.cfg.clone(), shared.info.clone(), stop.clone());
            move || devices::mic_thread(i, c, n, stop)
        });
        Ok(RakuEngine {
            tx: Some(tx),
            handle: Some(handle),
            mic: Some(mic),
            shared,
            stop,
            fx_seq: 0,
            fx: Default::default(),
            sounds: HashMap::new(),
        })
    }

    #[napi]
    pub fn is_alive(&mut self) -> Result<bool> {
        Ok(self.shared.alive.load(Ordering::Relaxed))
    }

    /// Replace the whole mix graph (tracks + clips) — JSON, cheap to call
    #[napi]
    pub fn set_graph_json(&mut self, json: String) -> Result<()> {
        let g: Graph = serde_json::from_str(&json)
            .map_err(|e| Error::new(Status::InvalidArg, format!("bad graph: {}", e)))?;
        self.push(Cmd::SetGraph(g));
        Ok(())
    }

    /// Stereo-interleaved f32 PCM @44100 for one clip buffer id
    #[napi]
    pub fn set_buffer(&mut self, id: String, data: Float32Array) {
        let v = Arc::new(data.to_vec());
        self.sounds.insert(id.clone(), v.clone());
        self.push(Cmd::SetBuffer(id, v));
    }

    #[napi]
    pub fn play(&mut self, beat: f64, count_in: Option<u32>) {
        self.push(Cmd::Play(beat, count_in.unwrap_or(0).min(64)));
    }
    #[napi]
    pub fn stop(&mut self) {
        self.push(Cmd::Stop);
    }
    #[napi]
    pub fn seek(&mut self, beat: f64) {
        self.push(Cmd::Seek(beat));
    }
    #[napi]
    pub fn set_bpm(&mut self, bpm: f64) {
        self.push(Cmd::SetBpm(bpm));
    }
    #[napi]
    pub fn set_loop(&mut self, on: bool, start: f64, len: f64) {
        self.push(Cmd::SetLoop(on, start, len));
    }
    #[napi]
    pub fn set_master_volume(&mut self, v: f64) {
        self.push(Cmd::SetMaster(v));
    }
    #[napi]
    pub fn set_metronome(&mut self, on: bool) {
        self.push(Cmd::SetMetronome(on));
    }

    // ---------- plugins ----------
    // Everything here returns a promise: the work happens on the plugin thread
    // (plug.rs), so the studio window never waits for a plugin.

    /// Load the plugin of a chain slot, or return it if it is already running.
    /// `key` identifies the slot, so the same plugin can be used many times.
    /// `state` = saved settings to start with.
    #[napi]
    pub fn load_fx(&mut self, path: String, key: Option<String>, state: Option<String>, instrument: Option<bool>) -> Result<AsyncTask<LoadTask>> {
        let key = key.unwrap_or_else(|| path.clone());
        let known = self.fx.lock().unwrap().by_key.get(&key).cloned();
        let rx = match known {
            Some(inst) => plug::run(move || {
                if let Some(s) = state {
                    inst.load_state(&s);
                }
                Ok(inst)
            }),
            None => {
                self.fx_seq += 1;
                let id = self.fx_seq;
                let fx = self.fx.clone();
                plug::run(move || {
                    // asked for twice before the first one finished
                    if let Some(i) = fx.lock().unwrap().by_key.get(&key) {
                        return Ok(i.clone());
                    }
                    let inst = plug::load(&path, id, false, instrument.unwrap_or(false), state.as_deref())?;
                    let mut f = fx.lock().unwrap();
                    f.by_key.insert(key, inst.clone());
                    f.by_id.insert(id, inst.clone());
                    f.fresh.push(inst.clone());
                    Ok(inst)
                })
            }
        };
        Ok(AsyncTask::new(LoadTask(rx)))
    }

    /// Hand freshly loaded plugins to the audio thread. Called right after a
    /// load finishes, before the graph that uses the new id is sent.
    #[napi]
    pub fn attach_fx(&mut self) {
        let fresh = std::mem::take(&mut self.fx.lock().unwrap().fresh);
        for i in fresh {
            self.push(Cmd::AddInstance(i));
        }
    }

    fn fx_inst(&self, id: u32) -> Result<Arc<FxInstance>> {
        self.fx.lock().unwrap().by_id.get(&id).cloned()
            .ok_or_else(|| Error::new(Status::GenericFailure, "plugin is not loaded"))
    }

    #[napi]
    pub fn fx_open_editor(&mut self, id: u32, title: String, owner_hwnd: i64, x: i32, y: i32) -> Result<AsyncTask<UnitTask>> {
        let inst = self.fx_inst(id)?;
        Ok(AsyncTask::new(UnitTask(plug::run(move || inst.open_editor(&title, owner_hwnd as usize, x, y).map(|_| ())))))
    }

    #[napi]
    pub fn fx_close_editor(&mut self, id: u32) {
        if let Ok(inst) = self.fx_inst(id) {
            plug::run(move || inst.close_editor());
        }
    }

    /// The studio window moved or changed size: its plugin windows go along
    #[napi]
    pub fn follow_studio(&mut self) {
        plug::follow_studio();
    }

    /// how often the space bar was pressed in plugin windows since the last call
    #[napi]
    pub fn take_spaces(&mut self) -> u32 {
        plug::take_spaces()
    }

    /// A longer or shorter copy of a sound at the same pitch. `audio`: left,
    /// right, left, right …; `frames`: how long it should become.
    #[napi]
    pub fn stretch(&self, audio: Float32Array, frames: u32) -> AsyncTask<StretchTask> {
        AsyncTask::new(StretchTask { audio: audio.to_vec(), frames: frames as usize })
    }

    /// ids of plugins whose window was closed since the last call
    #[napi]
    pub fn take_closed_editors(&mut self) -> Vec<u32> {
        plug::take_closed()
    }

    /// A plugin's complete settings as text, for the project file
    #[napi]
    pub fn fx_get_state(&mut self, id: u32) -> Result<AsyncTask<TextTask>> {
        let inst = self.fx_inst(id)?;
        Ok(AsyncTask::new(TextTask(plug::run(move || inst.save_state().unwrap_or_default()))))
    }

    /// Shut down every plugin whose slot is not in `keep` (after opening or
    /// starting another project)
    #[napi]
    pub fn fx_retain(&mut self, keep: Vec<String>) {
        let gone: Vec<Arc<FxInstance>> = {
            let mut f = self.fx.lock().unwrap();
            let keys: Vec<String> = f.by_key.keys().filter(|k| !keep.contains(k)).cloned().collect();
            keys.iter().filter_map(|k| f.by_key.remove(k)).collect()
        };
        if gone.is_empty() {
            return;
        }
        {
            let mut f = self.fx.lock().unwrap();
            for i in &gone {
                f.by_id.remove(&i.id);
            }
            f.fresh.retain(|x| !gone.iter().any(|g| g.id == x.id));
        }
        let (tx, rx) = std::sync::mpsc::channel();
        self.push(Cmd::DropInstances(gone.iter().map(|i| i.id).collect(), tx));
        plug::run(move || {
            let _ = rx.recv_timeout(Duration::from_secs(2));
            plug::unload_many(gone);
        });
    }

    // ---------- export: a separate copy of the plugin, run faster than realtime ----------
    #[napi]
    pub fn offline_load(&mut self, path: String, state: Option<String>, params: Option<Vec<f64>>) -> AsyncTask<LoadTask> {
        self.fx_seq += 1;
        let id = self.fx_seq;
        let fx = self.fx.clone();
        AsyncTask::new(LoadTask(plug::run(move || {
            let inst = plug::load(&path, id, true, false, state.as_deref())?;
            for (i, v) in params.unwrap_or_default().into_iter().enumerate() {
                inst.set_param(i as i32, v as f32);
            }
            fx.lock().unwrap().offline.insert(id, (inst.clone(), 0));
            Ok(inst)
        })))
    }

    /// `audio` = all left samples, then all right samples; same layout back
    /// `ride_mix`, `tempo`: automation of the mix and the tempo as beat, value, beat, value …
    #[napi]
    pub fn offline_process(&mut self, id: u32, audio: Float32Array, bpm: f64, mix: f64, ride_mix: Option<Vec<f64>>, tempo: Option<Vec<f64>>) -> AsyncTask<AudioTask> {
        let pairs = |v: Option<Vec<f64>>| -> Curve { v.unwrap_or_default().chunks_exact(2).map(|p| (p[0], p[1])).collect() };
        let tempo = Tempo::new(bpm, &pairs(tempo));
        let curve = pairs(ride_mix);
        let fx = self.fx.clone();
        let audio = audio.to_vec();
        AsyncTask::new(AudioTask(plug::run(move || {
            let (inst, done) = fx.lock().unwrap().offline.get(&id).cloned().ok_or("plugin is not loaded")?;
            let n = audio.len() / 2;
            let mut out = vec![0f32; n * 2];
            let mut bufs = FxBuffers::new(plug::MAX_BLOCK);
            let before = plug::transport();
            let mut at = 0;
            while at < n {
                let k = (n - at).min(plug::MAX_BLOCK);
                bufs.in0.slice(k).copy_from_slice(&audio[at..at + k]);
                bufs.in1.slice(k).copy_from_slice(&audio[n + at..n + at + k]);
                let beat = tempo.beat((done + at) as f64);
                plug::set_transport(beat, tempo.bpm(beat), true, (done + at) as i64);
                let now = ride(&curve, tempo.beat((done + at + k) as f64)).unwrap_or(mix);
                if inst.process(&mut bufs, k, now as f32) {
                    out[at..at + k].copy_from_slice(bufs.out0.slice(k));
                    out[n + at..n + at + k].copy_from_slice(bufs.out1.slice(k));
                } else {
                    out[at..at + k].copy_from_slice(&audio[at..at + k]);
                    out[n + at..n + at + k].copy_from_slice(&audio[n + at..n + at + k]);
                }
                at += k;
            }
            plug::set_transport(before.beat, before.bpm, before.playing, before.samples);
            if let Some(e) = fx.lock().unwrap().offline.get_mut(&id) {
                e.1 += n;
            }
            Ok(out)
        })))
    }

    #[napi]
    pub fn offline_free(&mut self, id: u32) {
        if let Some((inst, _)) = self.fx.lock().unwrap().offline.remove(&id) {
            plug::run(move || plug::unload_many(vec![inst]));
        }
    }

    /// Get a pad track ready for export; returns a number for the calls below.
    #[napi]
    pub fn pad_export_open(&mut self, json: String) -> Result<AsyncTask<IdTask>> {
        let job: PadExportJob = serde_json::from_str(&json).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
        self.fx_seq += 1 + job.plugins.len() as u32;
        let id = self.fx_seq;
        let (fx, sounds) = (self.fx.clone(), self.sounds.clone());
        Ok(AsyncTask::new(IdTask(plug::run(move || {
            let mut pad = job.pad;
            let mut insts = HashMap::new();
            for (k, c) in pad.chans.iter_mut().filter(|c| c.plugin).enumerate() {
                c.inst = 0;
                let Some((path, state)) = job.plugins.get(&c.id) else { continue };
                // an instrument that is missing on this computer stays silent, like in the app
                if let Ok(i) = plug::load(path, id - 1 - k as u32, true, true, state.as_deref()) {
                    c.inst = i.id;
                    insts.insert(i.id, i);
                }
            }
            let runs = job.clips.iter().map(|c| Run { start: c.start, len: c.len, phase: c.phase }).collect();
            let e = PadExport { pad, runs, tempo: Tempo::new(job.bpm, &job.tempo), pos: 0, pads: Pads::default(), insts, buffers: sounds, fx: FxBuffers::new(plug::MAX_BLOCK) };
            fx.lock().unwrap().offline_pads.insert(id, Arc::new(Mutex::new(e)));
            Ok(id)
        }))))
    }
    /// the next `frames` of it: all left samples, then all right samples
    #[napi]
    pub fn pad_export_read(&mut self, id: u32, frames: u32) -> AsyncTask<AudioTask> {
        let fx = self.fx.clone();
        AsyncTask::new(AudioTask(plug::run(move || {
            let e = fx.lock().unwrap().offline_pads.get(&id).cloned().ok_or("the export was closed")?;
            let mut e = e.lock().unwrap();
            let e = &mut *e;
            let n = frames as usize;
            let mut out = vec![0f32; n * 2];
            let mut block = Vec::with_capacity(BLOCK * 2);
            let before = plug::transport();
            let mut at = 0;
            while at < n {
                let k = (n - at).min(BLOCK);
                block.clear();
                block.resize(k * 2, 0.0);
                let beat = e.tempo.beat(e.pos as f64);
                plug::set_transport(beat, e.tempo.bpm(beat), true, e.pos);
                let now = Moment { pos: e.pos, tempo: &e.tempo, playing: true, leaving: false };
                e.pads.render(&e.pad, &e.runs, &now, &e.insts, &e.buffers, &mut block, &mut e.fx);
                for i in 0..k {
                    out[at + i] = block[i * 2];
                    out[n + at + i] = block[i * 2 + 1];
                }
                e.pos += k as i64;
                at += k;
            }
            plug::set_transport(before.beat, before.bpm, before.playing, before.samples);
            Ok(out)
        })))
    }
    #[napi]
    pub fn pad_export_close(&mut self, id: u32) {
        let e = self.fx.lock().unwrap().offline_pads.remove(&id);
        if let Some(e) = e {
            plug::run(move || {
                let list = e.lock().unwrap().insts.drain().map(|x| x.1).collect();
                plug::unload_many(list);
            });
        }
    }

    /// play a pad or a piano key by hand
    #[napi]
    pub fn pad_hit(&mut self, pad: String, chan: String, key: u32, vel: f64, on: bool) {
        self.push(Cmd::Hit(pad, chan, key.min(127) as u8, vel.clamp(0.0, 1.0) as f32, on));
    }

    #[napi]
    pub fn current_beat(&mut self) -> Result<f64> {
        Ok(f64::from_bits(self.shared.beat_bits.load(Ordering::Relaxed)))
    }

    // ---------- audio control ----------
    /// every sound device on this computer, as JSON
    #[napi]
    pub fn list_audio(&mut self) -> AsyncTask<TextTask> {
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(devices::list());
        });
        AsyncTask::new(TextTask(rx))
    }
    #[napi]
    pub fn set_audio(&mut self, json: String) -> Result<()> {
        let new: AudioCfg = serde_json::from_str(&json).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
        let mut cfg = self.shared.cfg.lock().unwrap();
        // picking a microphone must not interrupt the speakers (ASIO drives both)
        let same = !new.asio && !cfg.asio && new.output == cfg.output;
        *cfg = new;
        if !same {
            self.shared.cfg_seq.fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }
    /// what is running right now, as JSON
    #[napi]
    pub fn audio_info(&mut self) -> String {
        serde_json::to_string(&*self.shared.info.lock().unwrap()).unwrap_or_default()
    }
    #[napi]
    pub fn audio_panel(&mut self) {
        self.shared.panel.store(true, Ordering::Relaxed);
    }

    // ---------- microphone ----------
    /// colors of the bar above plugin windows, as 0xRRGGBB
    #[napi]
    pub fn fx_colors(&mut self, c: Vec<u32>) {
        plug::set_colors(&c);
    }
    /// the microphone is only open while this is on
    #[napi]
    pub fn mic_on(&mut self, on: bool) {
        if self.shared.input.wanted.swap(on, Ordering::Relaxed) != on {
            self.mic_level(); // forget what was heard before
        }
    }
    /// loudest since the last call: left, right
    #[napi]
    pub fn mic_level(&mut self) -> Vec<f64> {
        self.shared.input.level.iter().map(|v| f64::from(v.swap(0, Ordering::Relaxed)) / 1.0e6).collect()
    }
    #[napi]
    pub fn record(&mut self, beat: f64) {
        self.push(Cmd::Record(beat));
    }
    /// low/high pairs recorded since the last call, for drawing
    #[napi]
    pub fn record_peaks(&mut self) -> Float32Array {
        Float32Array::new(self.shared.input.fresh_peaks())
    }
    /// ends the take: interleaved stereo at 44.1 kHz
    #[napi]
    pub fn record_stop(&mut self) -> Float32Array {
        Float32Array::new(self.shared.input.stop())
    }

    /// play one uploaded sound by itself (nothing = stop)
    #[napi]
    pub fn preview(&mut self, id: Option<String>) {
        self.push(Cmd::Preview(id));
    }
    #[napi]
    pub fn is_previewing(&mut self) -> bool {
        self.shared.previewing.load(Ordering::Relaxed)
    }
    /// the last ~93 ms of the master
    #[napi]
    pub fn scope(&mut self) -> Float32Array {
        let s = self.shared.scope.lock().unwrap();
        let mut v = Vec::with_capacity(SCOPE);
        v.extend_from_slice(&s.0[s.1..]);
        v.extend_from_slice(&s.0[..s.1]);
        Float32Array::new(v)
    }

    #[napi]
    pub fn is_playing(&mut self) -> bool {
        self.shared.playing.load(Ordering::Relaxed)
    }

    /// Loudest peaks since the last call: left, right of every track, master last.
    #[napi]
    pub fn get_meters(&mut self) -> Result<Vec<f64>> {
        let arc = self
            .shared
            .meters
            .lock()
            .map(|m| m.clone())
            .unwrap_or_else(|_| Arc::new(MeterShared::new(0)));
        let out: Vec<f64> = arc.tracks.iter().flatten().chain(&arc.master).map(|t| f64::from(t.swap(0, Ordering::Relaxed)) / 1.0e6).collect();
        Ok(out)
    }

    /// True once when the arrangement plays past its end (loop off)
    #[napi]
    pub fn poll_ended(&mut self) -> Result<bool> {
        Ok(self.shared.ended.swap(false, Ordering::Relaxed))
    }

    #[napi]
    pub fn dispose(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.tx.take(); // drop producer so nothing queues after stop
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        if let Some(h) = self.mic.take() {
            let _ = h.join();
        }
        // render thread is gone — shut the plugins down, but never let a stuck
        // one keep the app from closing
        let all: Vec<Arc<FxInstance>> = {
            let mut f = self.fx.lock().unwrap();
            f.fresh.clear();
            f.by_id.clear();
            let mut v: Vec<_> = f.by_key.drain().map(|x| x.1).collect();
            v.extend(f.offline.drain().map(|x| x.1 .0));
            v
        };
        if !all.is_empty() {
            let rx = plug::run(move || plug::unload_many(all));
            let _ = rx.recv_timeout(Duration::from_secs(3));
        }
    }
}

impl RakuEngine {
    fn push(&mut self, c: Cmd) {
        if let Some(tx) = &mut self.tx {
            let _ = tx.push(c); // full ring = command dropped (ring is 1024 deep)
        }
    }
}

impl Drop for RakuEngine {
    fn drop(&mut self) {
        self.dispose();
    }
}
