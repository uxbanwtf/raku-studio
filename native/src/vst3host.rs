// ===== VST3 =====
use crate::plug::*;
use crate::vst2host::file_stem;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::{Arc, Mutex};
use vst3::Steinberg::Vst::*;
use vst3::Steinberg::*;
use vst3::{Class, ComPtr, ComWrapper, Interface};

// ---------------------------------------------------------------- what the plugin sees of us

struct HostApp;
impl Class for HostApp { type Interfaces = (IHostApplication, IPlugInterfaceSupport); }
impl IHostApplicationTrait for HostApp {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        let n = &mut *name;
        n.fill(0);
        for (d, s) in n.iter_mut().zip("Raku Studio".encode_utf16()) { *d = s; }
        kResultOk
    }
    unsafe fn createInstance(&self, cid: *mut TUID, _iid: *mut TUID, obj: *mut *mut c_void) -> tresult {
        *obj = std::ptr::null_mut();
        if *cid == IMessage_iid {
            *obj = ComWrapper::new(Message::default()).to_com_ptr::<IMessage>().unwrap().into_raw() as *mut c_void;
            kResultOk
        } else if *cid == IAttributeList_iid {
            *obj = ComWrapper::new(Attrs::default()).to_com_ptr::<IAttributeList>().unwrap().into_raw() as *mut c_void;
            kResultOk
        } else { kNoInterface }
    }
}
impl IPlugInterfaceSupportTrait for HostApp {
    unsafe fn isPlugInterfaceSupported(&self, iid: *const TUID) -> tresult {
        let known = [IComponent_iid, IAudioProcessor_iid, IEditController_iid, IConnectionPoint_iid];
        if known.contains(&*iid) { kResultTrue } else { kResultFalse }
    }
}

#[derive(Clone)]
enum Attr { Int(i64), Float(f64), Str(Vec<u16>), Bin(Box<[u8]>) }
#[derive(Default)]
struct Attrs { map: RefCell<HashMap<Vec<u8>, Attr>> }
impl Class for Attrs { type Interfaces = (IAttributeList,); }
unsafe fn key(id: FIDString) -> Vec<u8> { if id.is_null() { vec![] } else { CStr::from_ptr(id).to_bytes().to_vec() } }
impl IAttributeListTrait for Attrs {
    unsafe fn setInt(&self, id: FIDString, v: int64) -> tresult { self.map.borrow_mut().insert(key(id), Attr::Int(v)); kResultOk }
    unsafe fn getInt(&self, id: FIDString, v: *mut int64) -> tresult {
        match self.map.borrow().get(&key(id)) { Some(Attr::Int(x)) => { *v = *x; kResultOk } _ => kResultFalse }
    }
    unsafe fn setFloat(&self, id: FIDString, v: f64) -> tresult { self.map.borrow_mut().insert(key(id), Attr::Float(v)); kResultOk }
    unsafe fn getFloat(&self, id: FIDString, v: *mut f64) -> tresult {
        match self.map.borrow().get(&key(id)) { Some(Attr::Float(x)) => { *v = *x; kResultOk } _ => kResultFalse }
    }
    unsafe fn setString(&self, id: FIDString, s: *const TChar) -> tresult {
        if s.is_null() { return kInvalidArgument; }
        let mut n = 0;
        while *s.add(n) != 0 { n += 1; }
        self.map.borrow_mut().insert(key(id), Attr::Str(std::slice::from_raw_parts(s, n + 1).to_vec()));
        kResultOk
    }
    unsafe fn getString(&self, id: FIDString, s: *mut TChar, bytes: uint32) -> tresult {
        match self.map.borrow().get(&key(id)) {
            Some(Attr::Str(x)) => {
                let n = x.len().min(bytes as usize / 2);
                if n == 0 { return kResultFalse; }
                std::ptr::copy_nonoverlapping(x.as_ptr(), s, n);
                *s.add(n - 1) = 0;
                kResultOk
            }
            _ => kResultFalse,
        }
    }
    unsafe fn setBinary(&self, id: FIDString, d: *const c_void, n: uint32) -> tresult {
        let v = if d.is_null() { vec![] } else { std::slice::from_raw_parts(d as *const u8, n as usize).to_vec() };
        self.map.borrow_mut().insert(key(id), Attr::Bin(v.into_boxed_slice()));
        kResultOk
    }
    unsafe fn getBinary(&self, id: FIDString, d: *mut *const c_void, n: *mut uint32) -> tresult {
        match self.map.borrow().get(&key(id)) {
            Some(Attr::Bin(x)) => { *d = x.as_ptr() as *const c_void; *n = x.len() as u32; kResultOk }
            _ => kResultFalse,
        }
    }
}
struct Message { id: RefCell<CString>, attrs: ComPtr<IAttributeList> }
impl Default for Message {
    fn default() -> Self { Message { id: Default::default(), attrs: ComWrapper::new(Attrs::default()).to_com_ptr().unwrap() } }
}
impl Class for Message { type Interfaces = (IMessage,); }
impl IMessageTrait for Message {
    unsafe fn getMessageID(&self) -> FIDString { self.id.borrow().as_ptr() }
    unsafe fn setMessageID(&self, id: FIDString) { if !id.is_null() { *self.id.borrow_mut() = CStr::from_ptr(id).to_owned(); } }
    unsafe fn getAttributes(&self) -> *mut IAttributeList { self.attrs.as_ptr() }
}

/// Knob moves made in the plugin's window, waiting for the audio side.
type Edits = Arc<Mutex<Vec<(ParamID, f64)>>>;

struct Handler { edits: Edits }
impl Class for Handler { type Interfaces = (IComponentHandler,); }
impl IComponentHandlerTrait for Handler {
    unsafe fn beginEdit(&self, _id: ParamID) -> tresult { kResultOk }
    unsafe fn performEdit(&self, id: ParamID, v: ParamValue) -> tresult {
        let mut e = self.edits.lock().unwrap();
        match e.iter_mut().find(|x| x.0 == id) { Some(x) => x.1 = v, None => e.push((id, v)) }
        kResultOk
    }
    unsafe fn endEdit(&self, _id: ParamID) -> tresult { kResultOk }
    unsafe fn restartComponent(&self, _flags: int32) -> tresult { kResultOk }
}

struct Frame { link: Arc<Link> }
impl Class for Frame { type Interfaces = (IPlugFrame,); }
impl IPlugFrameTrait for Frame {
    unsafe fn resizeView(&self, view: *mut IPlugView, r: *mut ViewRect) -> tresult {
        if r.is_null() { return kInvalidArgument; }
        let mut r = *r;
        if !self.link.request_size(r.right - r.left, r.bottom - r.top) { return kResultFalse; }
        // WM_SIZE already told the view when the window really changed; plugins
        // that asked for the size they have still expect an answer
        if let Some(v) = vst3::ComRef::from_raw(view) { v.onSize(&mut r); }
        kResultOk
    }
}

#[derive(Default)]
struct Stream { data: RefCell<Vec<u8>>, pos: Cell<usize> }
impl Class for Stream { type Interfaces = (IBStream,); }
impl IBStreamTrait for Stream {
    unsafe fn read(&self, buf: *mut c_void, n: int32, got: *mut int32) -> tresult {
        let d = self.data.borrow();
        let p = self.pos.get().min(d.len());
        let k = (n.max(0) as usize).min(d.len() - p);
        std::ptr::copy_nonoverlapping(d.as_ptr().add(p), buf as *mut u8, k);
        self.pos.set(p + k);
        if !got.is_null() { *got = k as i32; }
        kResultOk
    }
    unsafe fn write(&self, buf: *mut c_void, n: int32, put: *mut int32) -> tresult {
        let n = n.max(0) as usize;
        let mut d = self.data.borrow_mut();
        let p = self.pos.get();
        if d.len() < p + n { d.resize(p + n, 0); }
        std::ptr::copy_nonoverlapping(buf as *const u8, d.as_mut_ptr().add(p), n);
        self.pos.set(p + n);
        if !put.is_null() { *put = n as i32; }
        kResultOk
    }
    unsafe fn seek(&self, pos: int64, mode: int32, res: *mut int64) -> tresult {
        let base = match mode { 0 => 0, 1 => self.pos.get() as i64, 2 => self.data.borrow().len() as i64, _ => return kInvalidArgument };
        self.pos.set((base + pos).max(0) as usize);
        if !res.is_null() { *res = self.pos.get() as i64; }
        kResultOk
    }
    unsafe fn tell(&self, pos: *mut int64) -> tresult { *pos = self.pos.get() as i64; kResultOk }
}
fn stream(d: &[u8]) -> (ComWrapper<Stream>, ComPtr<IBStream>) {
    let w = ComWrapper::new(Stream { data: RefCell::new(d.to_vec()), pos: Cell::new(0) });
    let p = w.to_com_ptr::<IBStream>().unwrap();
    (w, p)
}

// knob moves handed to process(); allocated once, reused every block
const MAX_CHANGES: usize = 256;
struct Queue { id: Cell<u32>, value: Cell<f64> }
impl Class for Queue { type Interfaces = (IParamValueQueue,); }
impl IParamValueQueueTrait for Queue {
    unsafe fn getParameterId(&self) -> ParamID { self.id.get() }
    unsafe fn getPointCount(&self) -> int32 { 1 }
    unsafe fn getPoint(&self, i: int32, at: *mut int32, v: *mut ParamValue) -> tresult {
        if i != 0 { return kResultFalse; }
        *at = 0; *v = self.value.get();
        kResultOk
    }
    unsafe fn addPoint(&self, _at: int32, v: ParamValue, i: *mut int32) -> tresult {
        self.value.set(v);
        if !i.is_null() { *i = 0; }
        kResultOk
    }
}
struct Changes { q: Vec<(ComWrapper<Queue>, ComPtr<IParamValueQueue>)>, n: Cell<usize> }
impl Changes {
    fn new(cap: usize) -> ComWrapper<Changes> {
        ComWrapper::new(Changes { n: Cell::new(0), q: (0..cap).map(|_| {
            let w = ComWrapper::new(Queue { id: Cell::new(0), value: Cell::new(0.0) });
            let p = w.to_com_ptr::<IParamValueQueue>().unwrap();
            (w, p)
        }).collect() })
    }
}
impl Class for Changes { type Interfaces = (IParameterChanges,); }
impl IParameterChangesTrait for Changes {
    unsafe fn getParameterCount(&self) -> int32 { self.n.get() as i32 }
    unsafe fn getParameterData(&self, i: int32) -> *mut IParamValueQueue {
        if i < 0 || i as usize >= self.n.get() { std::ptr::null_mut() } else { self.q[i as usize].1.as_ptr() }
    }
    unsafe fn addParameterData(&self, id: *const ParamID, i: *mut int32) -> *mut IParamValueQueue {
        let n = self.n.get();
        if n >= self.q.len() { return std::ptr::null_mut(); }
        self.q[n].0.id.set(*id);
        self.n.set(n + 1);
        if !i.is_null() { *i = n as i32; }
        self.q[n].1.as_ptr()
    }
}
struct NoEvents;
impl Class for NoEvents { type Interfaces = (IEventList,); }
impl IEventListTrait for NoEvents {
    unsafe fn getEventCount(&self) -> int32 { 0 }
    unsafe fn getEvent(&self, _i: int32, _e: *mut Event) -> tresult { kResultFalse }
    unsafe fn addEvent(&self, _e: *mut Event) -> tresult { kResultOk }
}

/// notes for the current block; the plugin reads them during process()
struct Notes { list: RefCell<Vec<Event>> }
impl Class for Notes { type Interfaces = (IEventList,); }
impl IEventListTrait for Notes {
    unsafe fn getEventCount(&self) -> int32 { self.list.borrow().len() as i32 }
    unsafe fn getEvent(&self, i: int32, e: *mut Event) -> tresult {
        match self.list.borrow().get(i as usize) { Some(x) if !e.is_null() => { *e = *x; kResultOk } _ => kResultFalse }
    }
    unsafe fn addEvent(&self, _e: *mut Event) -> tresult { kResultFalse }
}

// ---------------------------------------------------------------- the plugin

struct Audio {
    in_bus: Vec<i32>, out_bus: Vec<i32>, // channels per bus
    spare: Spare,
    changes: ComWrapper<Changes>, changes_p: ComPtr<IParameterChanges>,
    out_changes: ComWrapper<Changes>, out_changes_p: ComPtr<IParameterChanges>,
    events: ComPtr<IEventList>, notes: ComWrapper<Notes>, notes_p: ComPtr<IEventList>,
    ctx: ProcessContext, clock: i64, mode: i32,
    ptrs_in: Vec<*mut f32>, ptrs_out: Vec<*mut f32>,
    bufs_in: Vec<AudioBusBuffers>, bufs_out: Vec<AudioBusBuffers>,
}
struct Vst3 {
    comp: ComPtr<IComponent>,
    proc_: ComPtr<IAudioProcessor>,
    ctrl: Option<ComPtr<IEditController>>,
    separate: bool,
    is_effect: bool,
    links: Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>,
    view: RefCell<Option<ComPtr<IPlugView>>>,
    attached: Cell<bool>,
    frame: ComPtr<IPlugFrame>,
    edits: Edits,
    audio: Unsafe<Audio>,
    idle_counter: Cell<u32>,
    _handler: ComPtr<IComponentHandler>, _host: ComPtr<IHostApplication>, _factory: ComPtr<IPluginFactory>,
}
unsafe impl Send for Vst3 {}
unsafe impl Sync for Vst3 {}

fn text8(b: &[c_char]) -> String {
    let v: Vec<u8> = b.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    String::from_utf8_lossy(&v).to_string()
}
/// a .vst3 is either one file or a folder with the real file inside
fn binary_path(path: &str) -> Res<String> {
    let p = std::path::Path::new(path);
    if p.is_file() { return Ok(path.into()); }
    let dir = p.join("Contents").join("x86_64-win");
    let exact = dir.join(p.file_name().unwrap_or_default());
    if exact.is_file() { return Ok(exact.to_string_lossy().into()); }
    std::fs::read_dir(&dir).ok()
        .and_then(|d| d.flatten().map(|e| e.path()).find(|f| f.extension().map(|x| x.eq_ignore_ascii_case("vst3")).unwrap_or(false)))
        .map(|f| f.to_string_lossy().into()).ok_or_else(|| "no 64-bit Windows version inside this .vst3".into())
}
unsafe fn create<I: Interface>(f: &ComPtr<IPluginFactory>, cid: &TUID) -> Option<ComPtr<I>> {
    let mut obj: *mut c_void = std::ptr::null_mut();
    f.createInstance(cid.as_ptr(), I::IID.as_ptr() as FIDString, &mut obj);
    ComPtr::from_raw(obj as *mut I)
}

pub fn load(path: &str, offline: bool, instrument: bool) -> Res<Loaded> {
    unsafe {
        let module = Module::load(&binary_path(path)?)?;
        let init = module.sym("InitDll");
        if init != 0 { std::mem::transmute::<usize, extern "system" fn() -> bool>(init)(); }
        let get = module.sym("GetPluginFactory");
        if get == 0 { module.free(); return Err("this file has no VST3 plugin in it".into()); }
        let get: unsafe extern "system" fn() -> *mut IPluginFactory = std::mem::transmute(get);
        let factory = ComPtr::from_raw(get()).ok_or("the plugin refused to start")?;
        let host = ComWrapper::new(HostApp).to_com_ptr::<IHostApplication>().unwrap();
        let ctx = host.as_ptr() as *mut FUnknown;
        if let Some(f3) = factory.cast::<IPluginFactory3>() { f3.setHostContext(ctx); }

        // pick the first audio class, preferring the kind that was asked for
        let f2 = factory.cast::<IPluginFactory2>();
        let mut pick: Option<(TUID, String, bool)> = None;
        for i in 0..factory.countClasses() {
            let mut c: PClassInfo = std::mem::zeroed();
            if factory.getClassInfo(i, &mut c) != kResultOk || text8(&c.category) != "Audio Module Class" { continue; }
            let mut sub = String::new();
            if let Some(f2) = &f2 {
                let mut c2: PClassInfo2 = std::mem::zeroed();
                if f2.getClassInfo2(i, &mut c2) == kResultOk { sub = text8(&c2.subCategories); }
            }
            let fx = !sub.contains("Instrument");
            if pick.is_none() || (fx != instrument && pick.as_ref().unwrap().2 == instrument) { pick = Some((c.cid, text8(&c.name), fx)); }
        }
        let (cid, mut name, fx) = pick.ok_or("this file has no audio plugin in it")?;
        if name.is_empty() { name = file_stem(path); }

        let comp: ComPtr<IComponent> = create(&factory, &cid).ok_or("the plugin could not be created")?;
        if comp.initialize(ctx) != kResultOk { return Err("the plugin failed to start up".into()); }
        let proc_ = comp.cast::<IAudioProcessor>().ok_or("the plugin has no audio processing")?;

        // the controller (knobs + window) is either part of the component or its own object
        let mut separate = false;
        let mut ctrl = comp.cast::<IEditController>();
        if ctrl.is_none() {
            let mut ccid: TUID = [0; 16];
            if comp.getControllerClassId(&mut ccid) == kResultOk {
                ctrl = create::<IEditController>(&factory, &ccid);
                if let Some(c) = &ctrl { c.initialize(ctx); separate = true; }
            }
        }
        let edits: Edits = Default::default();
        let link = Arc::new(Link::default());
        let handler = ComWrapper::new(Handler { edits: edits.clone() }).to_com_ptr::<IComponentHandler>().unwrap();
        let mut links = None;
        if let Some(c) = &ctrl {
            c.setComponentHandler(handler.as_ptr());
            if separate {
                if let (Some(a), Some(b)) = (comp.cast::<IConnectionPoint>(), c.cast::<IConnectionPoint>()) {
                    a.connect(b.as_ptr());
                    b.connect(a.as_ptr());
                    links = Some((a, b));
                }
                let (w, s) = stream(&[]);
                if comp.getState(s.as_ptr()) == kResultOk { w.pos.set(0); c.setComponentState(s.as_ptr()); }
            }
        }

        // stereo in, stereo out; extra buses (side-chain) keep their own layout but stay off
        let (audio, din, dout) = (MediaTypes_::kAudio as i32, BusDirections_::kInput as i32, BusDirections_::kOutput as i32);
        let (ni, no) = (comp.getBusCount(audio, din), comp.getBusCount(audio, dout));
        let arr = |dir: i32, n: i32| -> Vec<SpeakerArrangement> {
            (0..n).map(|i| {
                if i == 0 { return 3; } // left + right
                let mut a = 0;
                proc_.getBusArrangement(dir, i, &mut a);
                a
            }).collect()
        };
        let (mut ai, mut ao) = (arr(din, ni), arr(dout, no));
        proc_.setBusArrangements(ai.as_mut_ptr(), ni, ao.as_mut_ptr(), no);
        let channels = |dir: i32, n: i32| -> Vec<i32> {
            (0..n).map(|i| {
                let mut b: BusInfo = std::mem::zeroed();
                if comp.getBusInfo(audio, dir, i, &mut b) == kResultOk { b.channelCount.clamp(0, 64) } else { 2 }
            }).collect()
        };
        let (in_bus, out_bus) = (channels(din, ni), channels(dout, no));
        let listens = name == crate::plug::LISTENER;
        for i in 0..ni { comp.activateBus(audio, din, i, (i == 0 || (i == 1 && listens)) as TBool); }
        for i in 0..no { comp.activateBus(audio, dout, i, (i == 0) as TBool); }
        let keys = comp.getBusCount(MediaTypes_::kEvent as i32, din);
        for i in 0..keys { comp.activateBus(MediaTypes_::kEvent as i32, din, i, (i == 0) as TBool); }
        let mode = if offline { ProcessModes_::kOffline as i32 } else { ProcessModes_::kRealtime as i32 };
        let mut setup = ProcessSetup { processMode: mode, symbolicSampleSize: 0, maxSamplesPerBlock: MAX_BLOCK as i32, sampleRate: SRATE };
        proc_.setupProcessing(&mut setup);
        if comp.setActive(1) != kResultOk { return Err("the plugin does not accept stereo at 44.1 kHz".into()); }
        proc_.setProcessing(1);

        let changes = Changes::new(MAX_CHANGES);
        let out_changes = Changes::new(MAX_CHANGES);
        let notes = ComWrapper::new(Notes { list: RefCell::new(Vec::with_capacity(MAX_NOTES)) });
        let total = |b: &[i32]| b.iter().sum::<i32>() as usize;
        let zero = || AudioBusBuffers { numChannels: 0, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: std::ptr::null_mut() } };
        let a = Audio {
            spare: Spare::new(),
            changes_p: changes.to_com_ptr().unwrap(), changes,
            out_changes_p: out_changes.to_com_ptr().unwrap(), out_changes,
            events: ComWrapper::new(NoEvents).to_com_ptr().unwrap(),
            notes_p: notes.to_com_ptr().unwrap(), notes,
            ctx: std::mem::zeroed(), clock: 0, mode,
            ptrs_in: vec![std::ptr::null_mut(); total(&in_bus)], ptrs_out: vec![std::ptr::null_mut(); total(&out_bus)],
            bufs_in: in_bus.iter().map(|_| zero()).collect(), bufs_out: out_bus.iter().map(|_| zero()).collect(),
            in_bus, out_bus,
        };
        let is_effect = fx && a.in_bus.first().is_some_and(|c| *c > 0) && a.out_bus.first().is_some_and(|c| *c > 0);
        let num_params = ctrl.as_ref().map(|c| c.getParameterCount()).unwrap_or(0);
        let has_editor = ctrl.is_some();
        let frame = ComWrapper::new(Frame { link: link.clone() }).to_com_ptr::<IPlugFrame>().unwrap();
        Ok(Loaded { name, num_params, has_editor, is_effect, link, plug: Box::new(Vst3 {
            comp, proc_, ctrl, separate, is_effect, links, view: RefCell::new(None), attached: Cell::new(false), frame,
            edits,
            audio: Unsafe::new(a), idle_counter: Cell::new(0),
            _handler: handler, _host: host, _factory: factory,
        }) })
    }
}

impl Vst3 {
    fn run(&self, b: Option<&mut Block>) {
        let a = self.audio.get();
        unsafe {
            // move waiting knob changes into this block (never waits for the window)
            a.changes.n.set(0);
            a.out_changes.n.set(0);
            if let Ok(mut e) = self.edits.try_lock() {
                let n = e.len().min(MAX_CHANGES);
                for (i, (id, v)) in e.drain(..n).enumerate() {
                    a.changes.q[i].0.id.set(id);
                    a.changes.q[i].0.value.set(v);
                }
                a.changes.n.set(n);
            }
            if b.is_none() && a.changes.n.get() == 0 { return; }
            let p = transport();
            use ProcessContext_::StatesAndFlags_ as F;
            a.ctx.state = (F::kTempoValid | F::kTimeSigValid | F::kProjectTimeMusicValid | F::kBarPositionValid | F::kContTimeValid) as u32
                | if p.playing { F::kPlaying as u32 } else { 0 };
            a.ctx.sampleRate = SRATE;
            a.ctx.projectTimeSamples = p.samples;
            a.ctx.continousTimeSamples = a.clock;
            a.ctx.projectTimeMusic = p.beat;
            a.ctx.barPositionMusic = (p.beat / 4.0).floor() * 4.0;
            a.ctx.tempo = p.bpm;
            a.ctx.timeSigNumerator = 4;
            a.ctx.timeSigDenominator = 4;

            {
                let mut l = a.notes.list.borrow_mut();
                l.clear();
                for q in b.as_ref().map(|b| b.notes).unwrap_or(&[]) {
                    let mut e: Event = std::mem::zeroed();
                    e.sampleOffset = q.at as i32;
                    e.ppqPosition = p.beat;
                    e.flags = 1; // live
                    let (pitch, vel) = (q.key as i16, q.vel.clamp(0.0, 1.0));
                    if q.on {
                        e.r#type = Event_::EventTypes_::kNoteOnEvent as u16;
                        e.__field0.noteOn = NoteOnEvent { channel: 0, pitch, tuning: 0.0, velocity: vel, length: 0, noteId: -1 };
                    } else {
                        e.r#type = Event_::EventTypes_::kNoteOffEvent as u16;
                        e.__field0.noteOff = NoteOffEvent { channel: 0, pitch, velocity: 0.0, noteId: -1, tuning: 0.0 };
                    }
                    l.push(e);
                }
            }
            let mut n = 0;
            let (mut ni, mut no) = (0, 0);
            if let Some(b) = &b {
                n = b.n;
                if a.in_bus.first() == Some(&1) { mono_in(b); }
                let (silent, bin) = (a.spare.silent.ptr(), a.spare.bin.ptr());
                let lay = |bus: &[i32], ptrs: &mut Vec<*mut f32>, bufs: &mut Vec<AudioBusBuffers>, main: [*mut f32; 2], beat: Option<[*mut f32; 2]>, rest: *mut f32| {
                    let mut at = 0;
                    for (k, c) in bus.iter().enumerate() {
                        let c = *c as usize;
                        for ch in 0..c { ptrs[at + ch] = match beat { _ if k == 0 && ch < 2 => main[ch], Some(b) if k == 1 && ch < 2 => b[ch], _ => rest }; }
                        bufs[k].numChannels = c as i32;
                        bufs[k].silenceFlags = if k == 0 || (k == 1 && beat.is_some()) { 0 } else { (1u64 << c.min(63)) - 1 };
                        bufs[k].__field0.channelBuffers32 = ptrs.as_mut_ptr().add(at);
                        at += c;
                    }
                };
                lay(&a.in_bus, &mut a.ptrs_in, &mut a.bufs_in, b.i, b.beat, silent);
                lay(&a.out_bus, &mut a.ptrs_out, &mut a.bufs_out, b.o, None, bin);
                for x in &mut a.bufs_out { x.silenceFlags = 0; }
                (ni, no) = (a.bufs_in.len() as i32, a.bufs_out.len() as i32);
            }
            let mut d = ProcessData {
                processMode: a.mode, symbolicSampleSize: 0, numSamples: n as i32, numInputs: ni, numOutputs: no,
                inputs: if ni > 0 { a.bufs_in.as_mut_ptr() } else { std::ptr::null_mut() },
                outputs: if no > 0 { a.bufs_out.as_mut_ptr() } else { std::ptr::null_mut() },
                inputParameterChanges: a.changes_p.as_ptr(), outputParameterChanges: a.out_changes_p.as_ptr(),
                inputEvents: a.notes_p.as_ptr(), outputEvents: a.events.as_ptr(), processContext: &mut a.ctx,
            };
            self.proc_.process(&mut d);
            a.clock += n as i64;
            if let Some(b) = b { if a.out_bus.first() == Some(&1) { mono_out(b); } }
        }
    }

    fn idle_audio(&self) {
        // effects are skipped to save CPU; instruments get a small-block process() call
        // so synths like Serum stay alive while the transport is stopped AND can process
        // internal MIDI events from UI key clicks (a 0-frame process() does neither).
        // Rate-limited so we don't starve play() of the gate lock on every pump().
        if self.is_effect { return; }
        const IDLE_RATE: u32 = 10;
        let c = self.idle_counter.get();
        self.idle_counter.set(c.wrapping_add(1));
        if c % IDLE_RATE != 0 { return; }
        const IDLE_FRAMES: usize = 64;
        let (silent, bin) = {
            let a = self.audio.get();
            (a.spare.silent.ptr(), a.spare.bin.ptr())
        };
        let mut block = Block { i: [silent, silent], o: [bin, bin], n: IDLE_FRAMES, notes: &[], beat: None };
        self.run(Some(&mut block));
    }
}

impl Plugin for Vst3 {
    fn latency(&self) -> usize { unsafe { self.proc_.getLatencySamples() as usize } }
    fn save(&self) -> Option<Vec<u8>> {
        unsafe {
            let (w, s) = stream(&[]);
            if self.comp.getState(s.as_ptr()) != kResultOk { return None; }
            let comp = w.data.borrow().clone();
            let mut out = (comp.len() as u32).to_le_bytes().to_vec();
            out.extend(comp);
            if let (true, Some(c)) = (self.separate, &self.ctrl) {
                let (w, s) = stream(&[]);
                if c.getState(s.as_ptr()) == kResultOk { out.extend(w.data.borrow().iter()); }
            }
            Some(out)
        }
    }
    fn load(&self, data: &[u8]) -> bool {
        if data.len() < 4 { return false; }
        let n = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
        let rest = &data[4..];
        if n > rest.len() { return false; }
        let (comp, ctrl) = rest.split_at(n);
        unsafe {
            self.edits.lock().unwrap().clear();
            let ok = self.comp.setState(stream(comp).1.as_ptr()) == kResultOk;
            if let Some(c) = &self.ctrl {
                c.setComponentState(stream(comp).1.as_ptr());
                if self.separate && !ctrl.is_empty() { c.setState(stream(ctrl).1.as_ptr()); }
            }
            ok
        }
    }
    fn editor_size(&self, scale: f64) -> Res<(i32, i32)> {
        unsafe {
            let c = self.ctrl.as_ref().ok_or("this plugin has no window")?;
            let v = ComPtr::from_raw(c.createView(ViewType::kEditor)).ok_or("this plugin has no window")?;
            if v.isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue { return Err("this plugin's window does not support Windows".into()); }
            v.setFrame(self.frame.as_ptr());
            if let Some(s) = v.cast::<IPlugViewContentScaleSupport>() { s.setContentScaleFactor(scale as f32); }
            let mut r: ViewRect = std::mem::zeroed();
            v.getSize(&mut r);
            *self.view.borrow_mut() = Some(v);
            let s = (r.right - r.left, r.bottom - r.top);
            Ok(if s.0 > 0 && s.1 > 0 { s } else { (600, 400) })
        }
    }
    fn editor_attach(&self, hwnd: Hwnd) -> Res<()> {
        let v = self.view.borrow().clone().ok_or("no view")?;
        unsafe {
            if v.attached(hwnd as *mut c_void, kPlatformTypeHWND) != kResultOk { return Err("the plugin could not open its window".into()); }
        }
        self.attached.set(true);
        Ok(())
    }
    fn editor_close(&self) {
        let v = self.view.borrow_mut().take();
        if let Some(v) = v {
            unsafe {
                if self.attached.replace(false) { v.removed(); }
                v.setFrame(std::ptr::null_mut());
            }
        }
    }
    fn editor_live_size(&self) -> Option<(i32, i32)> {
        let v = self.view.borrow().clone()?;
        unsafe {
            let mut r: ViewRect = std::mem::zeroed();
            (v.getSize(&mut r) == kResultOk).then_some((r.right - r.left, r.bottom - r.top))
        }
    }
    fn editor_resizable(&self) -> bool {
        self.view.borrow().as_ref().map(|v| unsafe { v.canResize() == kResultTrue }).unwrap_or(false)
    }
    fn editor_fit(&self, w: i32, h: i32) -> (i32, i32) {
        let Some(v) = self.view.borrow().clone() else { return (w, h) };
        let mut r = ViewRect { left: 0, top: 0, right: w, bottom: h };
        unsafe { v.checkSizeConstraint(&mut r); }
        (r.right - r.left, r.bottom - r.top)
    }
    fn editor_resized(&self, w: i32, h: i32) {
        if !self.attached.get() { return; }
        let Some(v) = self.view.borrow().clone() else { return };
        unsafe {
            let mut now: ViewRect = std::mem::zeroed();
            v.getSize(&mut now);
            if (now.right - now.left, now.bottom - now.top) == (w, h) { return; }
            v.onSize(&mut ViewRect { left: 0, top: 0, right: w, bottom: h });
        }
    }
    fn unload(&self) {
        unsafe {
            self.proc_.setProcessing(0);
            self.comp.setActive(0);
            if let Some((a, b)) = &self.links { a.disconnect(b.as_ptr()); b.disconnect(a.as_ptr()); }
            if let Some(c) = &self.ctrl {
                c.setComponentHandler(std::ptr::null_mut());
                if self.separate { c.terminate(); }
            }
            self.comp.terminate();
        }
    }
    fn process(&self, b: &mut Block) { self.run(Some(b)); }
    fn idle_audio(&self) { self.run(None); }
}
