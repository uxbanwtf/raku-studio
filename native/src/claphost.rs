// ===== CLAP =====
use crate::plug::*;
use crate::vst2host::file_stem;
use clap_sys::audio_buffer::clap_audio_buffer;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::events::*;
use clap_sys::ext::audio_ports::*;
use clap_sys::ext::gui::*;
use clap_sys::ext::latency::*;
use clap_sys::ext::log::*;
use clap_sys::ext::note_ports::*;
use clap_sys::ext::params::*;
use clap_sys::ext::state::*;
use clap_sys::ext::thread_check::*;
use clap_sys::ext::timer_support::*;
use clap_sys::factory::plugin_factory::*;
use clap_sys::fixedpoint::CLAP_BEATTIME_FACTOR;
use clap_sys::host::clap_host;
use clap_sys::plugin::clap_plugin;
use clap_sys::process::clap_process;
use clap_sys::stream::*;
use clap_sys::version::CLAP_VERSION;
use std::cell::Cell;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

thread_local! { static AUDIO: Cell<bool> = const { Cell::new(false) }; }

/// lives as long as the plugin; `raw.host_data` points back here
struct HostData { raw: clap_host, link: Arc<Link>, timers: Mutex<Vec<(u32, Duration, Instant)>>, next_timer: Mutex<u32> }
unsafe fn data<'a>(h: *const clap_host) -> &'a HostData { &*((*h).host_data as *const HostData) }

unsafe extern "C" fn get_extension(_h: *const clap_host, id: *const c_char) -> *const c_void {
    let id = CStr::from_ptr(id);
    static LOG: clap_host_log = clap_host_log { log: Some(log) };
    static CHECK: clap_host_thread_check = clap_host_thread_check { is_main_thread: Some(is_main), is_audio_thread: Some(is_audio) };
    static PARAMS: clap_host_params = clap_host_params { rescan: Some(rescan), clear: Some(clear), request_flush: Some(request_flush) };
    static STATE: clap_host_state = clap_host_state { mark_dirty: Some(nothing) };
    static LATENCY: clap_host_latency = clap_host_latency { changed: Some(nothing) };
    static GUI: clap_host_gui = clap_host_gui {
        resize_hints_changed: Some(nothing), request_resize: Some(request_resize),
        request_show: Some(no), request_hide: Some(no), closed: Some(gui_closed),
    };
    static TIMER: clap_host_timer_support = clap_host_timer_support { register_timer: Some(register_timer), unregister_timer: Some(unregister_timer) };
    if id == CLAP_EXT_LOG { &LOG as *const _ as *const c_void }
    else if id == CLAP_EXT_THREAD_CHECK { &CHECK as *const _ as *const c_void }
    else if id == CLAP_EXT_PARAMS { &PARAMS as *const _ as *const c_void }
    else if id == CLAP_EXT_STATE { &STATE as *const _ as *const c_void }
    else if id == CLAP_EXT_LATENCY { &LATENCY as *const _ as *const c_void }
    else if id == CLAP_EXT_GUI { &GUI as *const _ as *const c_void }
    else if id == CLAP_EXT_TIMER_SUPPORT { &TIMER as *const _ as *const c_void }
    else { std::ptr::null() }
}
unsafe extern "C" fn log(_h: *const clap_host, _s: clap_log_severity, _m: *const c_char) {}
unsafe extern "C" fn is_main(_h: *const clap_host) -> bool { on_plugin_thread() && !AUDIO.with(|a| a.get()) }
unsafe extern "C" fn is_audio(_h: *const clap_host) -> bool { AUDIO.with(|a| a.get()) }
unsafe extern "C" fn rescan(_h: *const clap_host, _f: clap_param_rescan_flags) {}
unsafe extern "C" fn clear(_h: *const clap_host, _p: u32, _f: clap_param_clear_flags) {}
unsafe extern "C" fn nothing(_h: *const clap_host) {}
unsafe extern "C" fn no(_h: *const clap_host) -> bool { false }
unsafe extern "C" fn gui_closed(_h: *const clap_host, _d: bool) {}
unsafe extern "C" fn request_flush(h: *const clap_host) { data(h).link.want_flush.store(true, SeqCst); }
unsafe extern "C" fn request_callback(h: *const clap_host) { data(h).link.want_main.store(true, SeqCst); }
unsafe extern "C" fn request_resize(h: *const clap_host, w: u32, hh: u32) -> bool { data(h).link.request_size(w as i32, hh as i32) }
unsafe extern "C" fn register_timer(h: *const clap_host, ms: u32, id: *mut u32) -> bool {
    let d = data(h);
    let mut n = d.next_timer.lock().unwrap();
    *n += 1;
    *id = *n;
    d.timers.lock().unwrap().push((*n, Duration::from_millis(ms.max(10) as u64), Instant::now()));
    true
}
unsafe extern "C" fn unregister_timer(h: *const clap_host, id: u32) -> bool {
    data(h).timers.lock().unwrap().retain(|t| t.0 != id);
    true
}

unsafe extern "C" fn no_events(_l: *const clap_input_events) -> u32 { 0 }
unsafe extern "C" fn no_event(_l: *const clap_input_events, _i: u32) -> *const clap_event_header { std::ptr::null() }
/// notes on their way in, in whichever form the plugin understands
#[repr(C)]
#[derive(Clone, Copy)]
union NoteEvent { note: clap_event_note, midi: clap_event_midi }
unsafe extern "C" fn note_count(l: *const clap_input_events) -> u32 { (&*((*l).ctx as *const Vec<NoteEvent>)).len() as u32 }
unsafe extern "C" fn note_at(l: *const clap_input_events, i: u32) -> *const clap_event_header {
    (&*((*l).ctx as *const Vec<NoteEvent>)).get(i as usize).map(|e| e as *const NoteEvent as *const clap_event_header).unwrap_or(std::ptr::null())
}
unsafe extern "C" fn drop_event(_l: *const clap_output_events, _e: *const clap_event_header) -> bool { true }

struct Audio { in_ports: Vec<u32>, out_ports: Vec<u32>, spare: Spare, clock: i64, started: bool, midi: bool, notes: Vec<NoteEvent> }
struct Clap {
    p: *const clap_plugin,
    host: Box<HostData>,
    gui: Option<&'static clap_plugin_gui>, params: Option<&'static clap_plugin_params>,
    lat: Option<&'static clap_plugin_latency>,
    state: Option<&'static clap_plugin_state>, timer: Option<&'static clap_plugin_timer_support>,
    open: AtomicBool,
    audio: Unsafe<Audio>,
    /// true for effects (have audio in+out), false for instruments (synths)
    is_effect: bool,
}
unsafe impl Send for Clap {}
unsafe impl Sync for Clap {}

pub fn load(path: &str, instrument: bool) -> Res<Loaded> {
    unsafe {
        let module = Module::load(path)?;
        let entry = module.sym("clap_entry") as *const clap_plugin_entry;
        if entry.is_null() { module.free(); return Err("this file has no CLAP plugin in it".into()); }
        let cpath = CString::new(path).map_err(|_| "bad path")?;
        if !(*entry).init.map(|f| f(cpath.as_ptr())).unwrap_or(false) { return Err("the plugin refused to start".into()); }
        let factory = (*entry).get_factory.map(|f| f(CLAP_PLUGIN_FACTORY_ID.as_ptr())).unwrap_or(std::ptr::null()) as *const clap_plugin_factory;
        if factory.is_null() { return Err("this file has no CLAP plugin in it".into()); }
        let n = (*factory).get_plugin_count.map(|f| f(factory)).unwrap_or(0);
        // first plugin in the file of the kind that was asked for
        let mut pick: *const clap_sys::plugin::clap_plugin_descriptor = std::ptr::null();
        let mut fx = false;
        for i in 0..n {
            let d = (*factory).get_plugin_descriptor.unwrap()(factory, i);
            if d.is_null() { continue; }
            let mut synth = false;
            let mut f = (*d).features;
            while !f.is_null() && !(*f).is_null() { synth |= CStr::from_ptr(*f).to_bytes() == b"instrument"; f = f.add(1); }
            if pick.is_null() || synth == instrument { pick = d; fx = !synth; }
            if synth == instrument { break; }
        }
        if pick.is_null() { return Err("this file has no audio plugin in it".into()); }
        let link = Arc::new(Link::default());
        let mut host = Box::new(HostData {
            raw: clap_host {
                clap_version: CLAP_VERSION, host_data: std::ptr::null_mut(),
                name: b"Raku Studio\0".as_ptr() as *const c_char, vendor: b"Raku\0".as_ptr() as *const c_char,
                url: b"\0".as_ptr() as *const c_char, version: b"0.1\0".as_ptr() as *const c_char,
                get_extension: Some(get_extension), request_restart: Some(nothing), request_process: Some(nothing), request_callback: Some(request_callback),
            },
            link: link.clone(), timers: Default::default(), next_timer: Default::default(),
        });
        host.raw.host_data = &*host as *const HostData as *mut c_void;
        let p = (*factory).create_plugin.unwrap()(factory, &host.raw, (*pick).id);
        if p.is_null() { return Err("the plugin could not be created".into()); }
        if !(*p).init.map(|f| f(p)).unwrap_or(false) { return Err("the plugin failed to start up".into()); }
        let ext = |id: &CStr| (*p).get_extension.map(|f| f(p, id.as_ptr())).unwrap_or(std::ptr::null());
        let ports = (ext(CLAP_EXT_AUDIO_PORTS) as *const clap_plugin_audio_ports).as_ref();
        let list = |input: bool| -> Vec<u32> {
            let Some(e) = ports else { return vec![2] };
            (0..e.count.map(|f| f(p, input)).unwrap_or(0)).map(|i| {
                let mut info: clap_audio_port_info = std::mem::zeroed();
                if e.get.map(|f| f(p, i, input, &mut info)).unwrap_or(false) { info.channel_count.min(64) } else { 2 }
            }).collect()
        };
        // older plugins only take notes as raw MIDI
        let midi = (ext(CLAP_EXT_NOTE_PORTS) as *const clap_plugin_note_ports).as_ref().is_some_and(|e| {
            let mut info: clap_note_port_info = std::mem::zeroed();
            e.get.map(|f| f(p, 0, true, &mut info)).unwrap_or(false) && info.supported_dialects & CLAP_NOTE_DIALECT_CLAP == 0
        });
        let audio = Audio { midi, notes: Vec::with_capacity(MAX_NOTES), in_ports: list(true), out_ports: list(false), spare: Spare::new(), clock: 0, started: false };
        let is_effect = fx && audio.in_ports.first().is_some_and(|c| *c > 0) && audio.out_ports.first().is_some_and(|c| *c > 0);
        let gui = (ext(CLAP_EXT_GUI) as *const clap_plugin_gui).as_ref()
            .filter(|g| g.is_api_supported.map(|f| f(p, CLAP_WINDOW_API_WIN32.as_ptr(), false)).unwrap_or(false));
        let params = (ext(CLAP_EXT_PARAMS) as *const clap_plugin_params).as_ref();
        let state = (ext(CLAP_EXT_STATE) as *const clap_plugin_state).as_ref();
        let lat = (ext(CLAP_EXT_LATENCY) as *const clap_plugin_latency).as_ref();
        let timer = (ext(CLAP_EXT_TIMER_SUPPORT) as *const clap_plugin_timer_support).as_ref();
        if !(*p).activate.map(|f| f(p, SRATE, 1, MAX_BLOCK as u32)).unwrap_or(false) { return Err("the plugin could not be switched on".into()); }
        let name = { let s = CStr::from_ptr((*pick).name).to_string_lossy().to_string(); if s.is_empty() { file_stem(path) } else { s } };
        Ok(Loaded {
            name, num_params: params.and_then(|e| e.count).map(|f| f(p) as i32).unwrap_or(0), has_editor: gui.is_some(), is_effect, link,
            plug: Box::new(Clap { p, host, gui, params, lat, state, timer, open: AtomicBool::new(false), audio: Unsafe::new(audio), is_effect }),
        })
    }
}

unsafe extern "C" fn put(s: *const clap_ostream, buf: *const c_void, n: u64) -> i64 {
    (*((*s).ctx as *mut Vec<u8>)).extend_from_slice(std::slice::from_raw_parts(buf as *const u8, n as usize));
    n as i64
}
unsafe extern "C" fn take(s: *const clap_istream, buf: *mut c_void, n: u64) -> i64 {
    let r = &mut *((*s).ctx as *mut &[u8]);
    let k = (n as usize).min(r.len());
    std::ptr::copy_nonoverlapping(r.as_ptr(), buf as *mut u8, k);
    *r = &r[k..];
    k as i64
}

impl Clap {
    fn gui_size(&self) -> Option<(i32, i32)> {
        let (mut w, mut h) = (0, 0);
        let ok = unsafe { self.gui?.get_size.map(|f| f(self.p, &mut w, &mut h)).unwrap_or(false) };
        (ok && w > 0 && h > 0).then_some((w as i32, h as i32))
    }
}
impl Plugin for Clap {
    fn latency(&self) -> usize { unsafe { self.lat.and_then(|e| e.get).map(|f| f(self.p) as usize).unwrap_or(0) } }
    fn save(&self) -> Option<Vec<u8>> {
        let mut v: Vec<u8> = Vec::new();
        let s = clap_ostream { ctx: &mut v as *mut _ as *mut c_void, write: Some(put) };
        unsafe { self.state?.save?(self.p, &s) }.then_some(v)
    }
    fn load(&self, d: &[u8]) -> bool {
        let mut r = d;
        let s = clap_istream { ctx: &mut r as *mut _ as *mut c_void, read: Some(take) };
        unsafe { self.state.and_then(|e| e.load).map(|f| f(self.p, &s)).unwrap_or(false) }
    }
    fn editor_size(&self, scale: f64) -> Res<(i32, i32)> {
        let g = self.gui.ok_or("this plugin has no window")?;
        unsafe {
            if !g.create.map(|f| f(self.p, CLAP_WINDOW_API_WIN32.as_ptr(), false)).unwrap_or(false) { return Err("the plugin could not open its window".into()); }
            self.open.store(true, SeqCst);
            if let Some(f) = g.set_scale { f(self.p, scale); }
        }
        Ok(self.gui_size().unwrap_or((600, 400)))
    }
    fn editor_attach(&self, hwnd: Hwnd) -> Res<()> {
        let g = self.gui.unwrap();
        unsafe {
            let w = clap_window { api: CLAP_WINDOW_API_WIN32.as_ptr(), specific: clap_window_handle { win32: hwnd as *mut c_void } };
            if !g.set_parent.map(|f| f(self.p, &w)).unwrap_or(false) { return Err("the plugin could not open its window".into()); }
            if let Some(f) = g.show { f(self.p); }
        }
        Ok(())
    }
    fn editor_live_size(&self) -> Option<(i32, i32)> { self.gui_size() }
    fn editor_close(&self) {
        if !self.open.swap(false, SeqCst) { return; }
        let g = self.gui.unwrap();
        unsafe {
            if let Some(f) = g.hide { f(self.p); }
            if let Some(f) = g.destroy { f(self.p); }
        }
    }
    fn editor_resizable(&self) -> bool { unsafe { self.gui.and_then(|g| g.can_resize).map(|f| f(self.p)).unwrap_or(false) } }
    fn editor_fit(&self, w: i32, h: i32) -> (i32, i32) {
        let (mut a, mut b) = (w.max(1) as u32, h.max(1) as u32);
        unsafe { if let Some(f) = self.gui.and_then(|g| g.adjust_size) { f(self.p, &mut a, &mut b); } }
        (a as i32, b as i32)
    }
    fn editor_resized(&self, w: i32, h: i32) {
        if !self.open.load(SeqCst) || self.gui_size() == Some((w, h)) || !self.editor_resizable() { return; }
        unsafe { if let Some(f) = self.gui.and_then(|g| g.set_size) { f(self.p, w as u32, h as u32); } }
    }
    fn idle(&self) {
        unsafe {
            if self.host.link.want_main.swap(false, SeqCst) { if let Some(f) = (*self.p).on_main_thread { f(self.p); } }
            if let Some(f) = self.timer.and_then(|t| t.on_timer) {
                let now = Instant::now();
                let due: Vec<u32> = self.host.timers.lock().unwrap().iter_mut()
                    .filter(|t| now - t.2 >= t.1).map(|t| { t.2 = now; t.0 }).collect();
                for id in due { f(self.p, id); }
            }
        }
    }
    fn unload(&self) {
        unsafe {
            if self.audio.get().started {
                AUDIO.with(|a| a.set(true));
                if let Some(f) = (*self.p).stop_processing { f(self.p); }
                AUDIO.with(|a| a.set(false));
            }
            if let Some(f) = (*self.p).deactivate { f(self.p); }
            if let Some(f) = (*self.p).destroy { f(self.p); }
        }
    }
    fn process(&self, b: &mut Block) {
        let a = self.audio.get();
        AUDIO.with(|x| x.set(true));
        unsafe {
            if !a.started { a.started = (*self.p).start_processing.map(|f| f(self.p)).unwrap_or(true); }
            let pos = transport();
            let mut t: clap_event_transport = std::mem::zeroed();
            t.header.size = std::mem::size_of::<clap_event_transport>() as u32;
            t.header.type_ = CLAP_EVENT_TRANSPORT;
            t.flags = CLAP_TRANSPORT_HAS_TEMPO | CLAP_TRANSPORT_HAS_BEATS_TIMELINE | CLAP_TRANSPORT_HAS_TIME_SIGNATURE
                | if pos.playing { CLAP_TRANSPORT_IS_PLAYING } else { 0 };
            t.song_pos_beats = (pos.beat * CLAP_BEATTIME_FACTOR as f64) as i64;
            t.tempo = pos.bpm;
            t.bar_number = (pos.beat / 4.0).floor() as i32;
            t.bar_start = t.bar_number as i64 * 4 * CLAP_BEATTIME_FACTOR;
            t.tsig_num = 4; t.tsig_denom = 4;

            if a.in_ports.first() == Some(&1) { mono_in(b); }
            let mut store = [[std::ptr::null_mut::<f32>(); 64]; 16];
            let (np, op) = (a.in_ports.len().min(8), a.out_ports.len().min(8));
            let mut bufs: [clap_audio_buffer; 16] = std::mem::zeroed();
            for k in 0..np + op {
                let input = k < np;
                let port = if input { k } else { k - np };
                let ch = if input { a.in_ports[port] } else { a.out_ports[port] } as usize;
                let rest = if input { a.spare.silent.ptr() } else { a.spare.bin.ptr() };
                for c in 0..ch { store[k][c] = if port == 0 && c < 2 { if input { b.i[c] } else { b.o[c] } } else { rest }; }
                bufs[k].data32 = store[k].as_mut_ptr();
                bufs[k].channel_count = ch as u32;
                if input && port > 0 { bufs[k].constant_mask = u64::MAX; }
            }
            a.notes.clear();
            for q in b.notes {
                let header = |size: usize, type_| clap_event_header { size: size as u32, time: q.at, space_id: CLAP_CORE_EVENT_SPACE_ID, type_, flags: CLAP_EVENT_IS_LIVE };
                a.notes.push(if a.midi {
                    let data = if q.on { [0x90, q.key & 127, (q.vel * 127.0).round().clamp(1.0, 127.0) as u8] } else { [0x80, q.key & 127, 64] };
                    NoteEvent { midi: clap_event_midi { header: header(std::mem::size_of::<clap_event_midi>(), CLAP_EVENT_MIDI), port_index: 0, data } }
                } else {
                    NoteEvent { note: clap_event_note {
                        header: header(std::mem::size_of::<clap_event_note>(), if q.on { CLAP_EVENT_NOTE_ON } else { CLAP_EVENT_NOTE_OFF }),
                        note_id: -1, port_index: 0, channel: 0, key: q.key as i16, velocity: if q.on { q.vel.clamp(0.0, 1.0) as f64 } else { 0.0 },
                    } }
                });
            }
            let ein = clap_input_events { ctx: &mut a.notes as *mut Vec<NoteEvent> as *mut c_void, size: Some(note_count), get: Some(note_at) };
            let eout = clap_output_events { ctx: std::ptr::null_mut(), try_push: Some(drop_event) };
            let d = clap_process {
                steady_time: a.clock, frames_count: b.n as u32, transport: &t,
                audio_inputs: bufs.as_ptr(), audio_outputs: bufs.as_mut_ptr().add(np),
                audio_inputs_count: np as u32, audio_outputs_count: op as u32, in_events: &ein, out_events: &eout,
            };
            self.host.link.want_flush.store(false, SeqCst);
            if let Some(f) = (*self.p).process { f(self.p, &d); }
            a.clock += b.n as i64;
            if a.out_ports.first() == Some(&1) { mono_out(b); }
        }
        AUDIO.with(|x| x.set(false));
    }
    fn idle_audio(&self) {
        if !self.host.link.want_flush.swap(false, SeqCst) { return; }
        let ein = clap_input_events { ctx: std::ptr::null_mut(), size: Some(no_events), get: Some(no_event) };
        let eout = clap_output_events { ctx: std::ptr::null_mut(), try_push: Some(drop_event) };
        AUDIO.with(|x| x.set(true));
        unsafe {
            if let Some(f) = self.params.and_then(|e| e.flush) { f(self.p, &ein, &eout); }
            // synths (is_effect == false) keep receiving process() calls with 0 frames
            // while transport is stopped so they can audition sounds / respond to MIDI
            // from their UI without the host playing; effects are skipped to save CPU
            if !self.is_effect {
                let a = self.audio.get();
                let pos = transport();
                let mut t: clap_event_transport = std::mem::zeroed();
                t.header.size = std::mem::size_of::<clap_event_transport>() as u32;
                t.header.type_ = CLAP_EVENT_TRANSPORT;
                t.flags = CLAP_TRANSPORT_HAS_TEMPO | CLAP_TRANSPORT_HAS_BEATS_TIMELINE | CLAP_TRANSPORT_HAS_TIME_SIGNATURE
                    | if pos.playing { CLAP_TRANSPORT_IS_PLAYING } else { 0 };
                t.song_pos_beats = (pos.beat * CLAP_BEATTIME_FACTOR as f64) as i64;
                t.tempo = pos.bpm;
                t.bar_number = (pos.beat / 4.0).floor() as i32;
                t.bar_start = t.bar_number as i64 * 4 * CLAP_BEATTIME_FACTOR;
                t.tsig_num = 4; t.tsig_denom = 4;
                let (np, op) = (a.in_ports.len().min(8), a.out_ports.len().min(8));
                let mut store = [[std::ptr::null_mut::<f32>(); 64]; 16];
                let mut bufs: [clap_audio_buffer; 16] = std::mem::zeroed();
                for k in 0..np + op {
                    let input = k < np;
                    let port = if input { k } else { k - np };
                    let ch = if input { a.in_ports[port] } else { a.out_ports[port] } as usize;
                    let rest = if input { a.spare.silent.ptr() } else { a.spare.bin.ptr() };
                    for c in 0..ch { store[k][c] = rest; }
                    bufs[k].data32 = store[k].as_mut_ptr();
                    bufs[k].channel_count = ch as u32;
                }
                let d = clap_process {
                    steady_time: a.clock, frames_count: 0, transport: &t,
                    audio_inputs: bufs.as_ptr(), audio_outputs: bufs.as_mut_ptr().add(np),
                    audio_inputs_count: np as u32, audio_outputs_count: op as u32, in_events: &ein, out_events: &eout,
                };
                if let Some(f) = (*self.p).process { f(self.p, &d); }
            }
        }
        AUDIO.with(|x| x.set(false));
    }
}
