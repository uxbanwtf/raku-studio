// ===== VST2 (.dll) =====  no SDK: the plugin is driven through the bare AEffect struct
use crate::plug::*;
use std::ffi::{c_void, CStr};
use std::sync::atomic::Ordering::SeqCst;
use std::sync::{Arc, Mutex};

#[repr(C)]
struct AEffect {
    magic: i32,
    dispatcher: Option<unsafe extern "C" fn(*mut AEffect, i32, i32, isize, *mut c_void, f32) -> isize>,
    process: Option<ProcessProc>,
    set_parameter: Option<unsafe extern "C" fn(*mut AEffect, i32, f32)>,
    get_parameter: Option<unsafe extern "C" fn(*mut AEffect, i32) -> f32>,
    num_programs: i32, num_params: i32, num_inputs: i32, num_outputs: i32, flags: i32,
    reserved1: isize, reserved2: isize,
    initial_delay: i32, real_q: i32, off_q: i32, io_ratio: f32,
    object: *mut c_void, user: *mut c_void,
    unique_id: i32, version: i32,
    process_replacing: Option<ProcessProc>,
    process_double: usize,
    future: [u8; 56],
}
type ProcessProc = unsafe extern "C" fn(*mut AEffect, *const *mut f32, *const *mut f32, i32);

const HAS_EDITOR: i32 = 1;
const CAN_REPLACING: i32 = 1 << 4;
const USES_CHUNKS: i32 = 1 << 5;
const IS_SYNTH: i32 = 1 << 8;

// plugin pointer → its window link, for callbacks
static LINKS: Mutex<Vec<(usize, Arc<Link>)>> = Mutex::new(Vec::new());

#[repr(C)]
struct TimeInfo {
    sample_pos: f64, sample_rate: f64, nanos: f64, ppq: f64, tempo: f64, bar_start: f64, cycle_start: f64, cycle_end: f64,
    sig_num: i32, sig_den: i32, smpte: i32, smpte_rate: i32, to_clock: i32, flags: i32,
}
thread_local! { static TIME: std::cell::UnsafeCell<TimeInfo> = const { std::cell::UnsafeCell::new(TimeInfo {
    sample_pos: 0.0, sample_rate: SRATE, nanos: 0.0, ppq: 0.0, tempo: 120.0, bar_start: 0.0, cycle_start: 0.0, cycle_end: 0.0,
    sig_num: 4, sig_den: 4, smpte: 0, smpte_rate: 0, to_clock: 0, flags: 0 }) }; }

unsafe extern "C" fn host_callback(e: *mut AEffect, op: i32, index: i32, value: isize, ptr: *mut c_void, _opt: f32) -> isize {
    match op {
        1 => 2400, // host speaks VST 2.4
        7 => TIME.with(|t| {
            let t = &mut *t.get();
            let p = transport();
            t.sample_pos = p.samples as f64; t.ppq = p.beat; t.tempo = p.bpm;
            t.bar_start = (p.beat / 4.0).floor() * 4.0;
            // tempo, position, bar start and time signature are valid.
            // Always report transport as active so synths like Serum don't
            // declare themselves "DAW suspended processing" when stopped.
            // Matches the shared vsthost.rs flags (1539 = playing, cycle,
            // ppq-pos valid, tempo valid).
            t.flags = 1539;
            t as *mut TimeInfo as isize
        }),
        15 => { // resize the window
            let link = LINKS.lock().ok().and_then(|l| l.iter().find(|x| x.0 == e as usize).map(|x| x.1.clone()));
            link.map(|l| l.request_size(index, value as i32) as isize).unwrap_or(0)
        }
        16 => SRATE as isize,
        17 => MAX_BLOCK as isize,
        23 => if on_plugin_thread() { 1 } else { 2 },
        27 | 28 => { // vendor / product name
            if !ptr.is_null() { std::ptr::copy_nonoverlapping(b"Raku Studio\0".as_ptr(), ptr as *mut u8, 12); }
            1
        }
        2 => 1, // audioMasterCurrentId
        14 => 0, // audioMasterNeedIdle
        29 => 1, // audioMasterGetVendorVersion
        32 => { // can do?
            if ptr.is_null() { return 0; }
            matches!(CStr::from_ptr(ptr as *const _).to_bytes(),
                b"sendVstEvents" | b"sendVstMidiEvent" | b"sendVstTimeInfo"
                | b"receiveVstEvents" | b"receiveVstMidiEvent" | b"receiveVstTimeInfo"
                | b"supplyIdle" | b"reportConnectionChanges" | b"acceptIOChanges"
                | b"startStopProcess" | b"supportShell" | b"shellCategory"
                | b"sizeWindow" | b"offline" | b"openFileSelector" | b"closeFileSelector"
                | b"editFile" | b"ioChanged" | b"numAutomatableParameters"
                | b"parameterQuantization" | b"getProgress") as isize
        }
        33 => 1, // language: English
        34 => 1, // openWindow: supported
        6 | 42 | 43 | 44 => 1,
        _ => 0,
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MidiEvent { kind: i32, size: i32, at: i32, flags: i32, len: i32, offset: i32, data: [u8; 4], detune: i8, off_vel: i8, res: [i8; 2] }
#[repr(C)]
struct Events { n: i32, reserved: isize, list: [*mut MidiEvent; MAX_NOTES] }
struct Midi { events: Vec<MidiEvent>, list: Box<Events> }
unsafe impl Send for Midi {}
impl Midi {
    fn new() -> Midi {
        let mut events = vec![MidiEvent { kind: 1, size: 32, at: 0, flags: 0, len: 0, offset: 0, data: [0; 4], detune: 0, off_vel: 0, res: [0; 2] }; MAX_NOTES];
        let mut list = Box::new(Events { n: 0, reserved: 0, list: [std::ptr::null_mut(); MAX_NOTES] });
        for (p, e) in list.list.iter_mut().zip(events.iter_mut()) { *p = e; }
        Midi { events, list }
    }
}

struct Vst2 { midi: Unsafe<Midi>, e: *mut AEffect, spare: Unsafe<Spare>, editing: std::sync::atomic::AtomicBool }
unsafe impl Send for Vst2 {}
unsafe impl Sync for Vst2 {}

impl Vst2 {
    fn d(&self, op: i32, index: i32, value: isize, ptr: *mut c_void, opt: f32) -> isize {
        unsafe { (*self.e).dispatcher.map(|f| f(self.e, op, index, value, ptr, opt)).unwrap_or(0) }
    }
    fn rect(&self) -> Option<(i32, i32)> {
        let mut r: *const [i16; 4] = std::ptr::null(); // top, left, bottom, right
        self.d(13, 0, 0, &mut r as *mut _ as *mut c_void, 0.0);
        if r.is_null() { return None; }
        let r = unsafe { *r };
        let s = ((r[3] - r[1]) as i32, (r[2] - r[0]) as i32);
        (s.0 > 0 && s.1 > 0).then_some(s)
    }
}

pub fn load(path: &str) -> Res<Loaded> {
    unsafe {
        let module = Module::load(path)?;
        let mut entry = module.sym("VSTPluginMain");
        if entry == 0 { entry = module.sym("main"); }
        if entry == 0 { module.free(); return Err("this .dll is not a VST2 plugin".into()); }
        let link = Arc::new(Link::default());
        let main: unsafe extern "C" fn(usize) -> *mut AEffect = std::mem::transmute(entry);
        let e = main(host_callback as *const () as usize);
        if e.is_null() || (*e).magic != 0x5673_7450 { module.free(); return Err("the plugin refused to start".into()); }
        LINKS.lock().unwrap().push((e as usize, link.clone()));
        let v = Vst2 { midi: Unsafe::new(Midi::new()), e, spare: Unsafe::new(Spare::new()), editing: Default::default() };
        v.d(0, 0, 0, std::ptr::null_mut(), 0.0);              // open
        v.d(10, 0, 0, std::ptr::null_mut(), SRATE as f32);    // sample rate
        v.d(11, 0, MAX_BLOCK as isize, std::ptr::null_mut(), 0.0);
        v.d(12, 0, 0, std::ptr::null_mut(), 0.0);             // mains off
        v.d(12, 0, 1, std::ptr::null_mut(), 0.0);             // mains on
        v.d(71, 0, 0, std::ptr::null_mut(), 0.0);             // start processing
        let mut buf = [0u8; 256];
        v.d(45, 0, 0, buf.as_mut_ptr() as *mut c_void, 0.0);
        buf[255] = 0;
        let mut name = CStr::from_ptr(buf.as_ptr() as *const _).to_string_lossy().trim().to_string();
        if name.is_empty() { name = file_stem(path); }
        let is_effect = (*e).num_outputs > 0; // synths have 0 inputs; they still make sound
        Ok(Loaded { name, num_params: (*e).num_params, has_editor: (*e).flags & HAS_EDITOR != 0, is_effect, link, plug: Box::new(v) })
    }
}
pub fn file_stem(path: &str) -> String {
    std::path::Path::new(path).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Plugin".into())
}

impl Plugin for Vst2 {
    fn latency(&self) -> usize { unsafe { (*self.e).initial_delay.max(0) as usize } }
    fn save(&self) -> Option<Vec<u8>> {
        unsafe {
            if (*self.e).flags & USES_CHUNKS != 0 {
                let mut p: *mut u8 = std::ptr::null_mut();
                let n = self.d(23, 0, 0, &mut p as *mut _ as *mut c_void, 0.0);
                if n > 0 && !p.is_null() {
                    let mut out = b"C".to_vec();
                    out.extend_from_slice(std::slice::from_raw_parts(p, n as usize));
                    return Some(out);
                }
            }
            let get = (*self.e).get_parameter?;
            let mut out = b"P".to_vec();
            for i in 0..(*self.e).num_params { out.extend_from_slice(&get(self.e, i).to_le_bytes()); }
            Some(out)
        }
    }
    fn load(&self, data: &[u8]) -> bool {
        match data.split_first() {
            Some((b'C', d)) => { self.d(24, 0, d.len() as isize, d.as_ptr() as *mut c_void, 0.0); true }
            Some((b'P', d)) => {
                for (i, c) in d.chunks_exact(4).enumerate() { self.set_param(i as i32, f32::from_le_bytes([c[0], c[1], c[2], c[3]])); }
                true
            }
            _ => false,
        }
    }
    fn set_param(&self, i: i32, v: f32) {
        unsafe { if i < (*self.e).num_params { if let Some(f) = (*self.e).set_parameter { f(self.e, i, v.clamp(0.0, 1.0)); } } }
    }
    fn editor_size(&self, _scale: f64) -> Res<(i32, i32)> { Ok(self.rect().unwrap_or((400, 300))) }
    fn editor_attach(&self, hwnd: Hwnd) -> Res<()> {
        self.d(14, 0, 0, hwnd as *mut c_void, 0.0);
        self.editing.store(true, SeqCst);
        Ok(())
    }
    fn editor_live_size(&self) -> Option<(i32, i32)> { self.rect() }
    fn editor_close(&self) { if self.editing.swap(false, SeqCst) { self.d(15, 0, 0, std::ptr::null_mut(), 0.0); } }
    fn idle(&self) { if self.editing.load(SeqCst) { self.d(19, 0, 0, std::ptr::null_mut(), 0.0); } }
    fn unload(&self) {
        self.d(72, 0, 0, std::ptr::null_mut(), 0.0);
        self.d(12, 0, 0, std::ptr::null_mut(), 0.0);
        let e = self.e as usize;
        self.d(1, 0, 0, std::ptr::null_mut(), 0.0);
        LINKS.lock().unwrap().retain(|x| x.0 != e);
        // the .dll itself stays loaded: some plugins leave threads behind, and
        // pulling the code from under them would crash the app
    }
    fn process(&self, b: &mut Block) {
        if !b.notes.is_empty() {
            // must stay in place until the block is done: the plugin keeps the pointers
            let m = self.midi.get();
            for (e, q) in m.events.iter_mut().zip(b.notes) {
                e.at = q.at as i32;
                e.data = if q.on { [0x90, q.key & 127, (q.vel * 127.0).round().clamp(1.0, 127.0) as u8, 0] } else { [0x80, q.key & 127, 64, 0] };
            }
            m.list.n = b.notes.len() as i32;
            self.d(25, 0, 0, &mut *m.list as *mut Events as *mut c_void, 0.0);
        }
        unsafe {
            let (ni, no) = ((*self.e).num_inputs as usize, (*self.e).num_outputs as usize);
            let s = self.spare.get();
            let (silent, bin) = (s.silent.ptr(), s.bin.ptr());
            // give the plugin exactly as many channels as it says it has
            let mut i = [silent; 64];
            let mut o = [bin; 64];
            if ni > 64 || no > 64 { return; }
            i[..2].copy_from_slice(&b.i); o[..2].copy_from_slice(&b.o);
            if ni == 1 { mono_in(b); }
            let e = self.e;
            match (*e).process_replacing {
                Some(f) if (*e).flags & CAN_REPLACING != 0 => f(e, i.as_ptr(), o.as_ptr(), b.n as i32),
                _ => {
                    for c in b.o { std::ptr::write_bytes(c, 0, b.n); }
                    std::ptr::write_bytes(bin, 0, MAX_BLOCK);
                    if let Some(f) = (*e).process { f(e, i.as_ptr(), o.as_ptr(), b.n as i32); }
                }
            }
            if no == 1 { mono_out(b); }
        }
    }
}
