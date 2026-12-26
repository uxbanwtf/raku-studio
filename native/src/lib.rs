// raku_vst — native core for Raku Studio.
// 1) VST2 hosting: loads VST2 .dll plugins via the bare AEffect struct (no
//    Steinberg SDK needed), exposes scan + offline-style session processing.
// 2) Realtime engine (engine.rs): WASAPI render thread mixing sample-clip
//    tracks with transport, loop, meters.
#![allow(non_snake_case)]

mod tempo;
mod engine;
mod plug;
mod resample;
mod devices;
mod pads;
mod vst2host;
mod vst3host;
mod claphost;

use napi::{Error, Result, Status};
use napi_derive::napi;
use std::ffi::{c_void, CStr};
use std::sync::Mutex;

// ---------- VST2 constants ----------
const AEFFECT_MAGIC: i32 = 0x56737450; // 'VstP' — the VST2 AEffect magic (little-endian)

// dispatcher opcodes
const EFF_OPEN: i32 = 0;
const EFF_CLOSE: i32 = 1;
const EFF_GET_PARAM_LABEL: i32 = 6;
const EFF_GET_PARAM_DISPLAY: i32 = 7;
const EFF_GET_PARAM_NAME: i32 = 8;
const EFF_SET_SAMPLE_RATE: i32 = 10;
const EFF_SET_BLOCK_SIZE: i32 = 11;
const EFF_MAINS_CHANGED: i32 = 12;
const EFF_EDIT_GET_RECT: i32 = 13;
const EFF_EDIT_OPEN: i32 = 14;
const EFF_EDIT_CLOSE: i32 = 15;
const EFF_EDIT_IDLE: i32 = 19;
const EFF_GET_EFFECT_NAME: i32 = 45;
const EFF_GET_VENDOR_STRING: i32 = 47;
const EFF_GET_PRODUCT_STRING: i32 = 48;
const EFF_GET_VST_VERSION: i32 = 58;
const EFF_START_PROCESS: i32 = 71; // host signals "audio is about to flow"
const EFF_SET_PROCESS_PRECISION: i32 = 74; // value 0 = 32-bit float, 1 = 64-bit

// AEffect flags
const FLAGS_HAS_EDITOR: i32 = 1;
const FLAGS_IS_SYNTH: i32 = 1 << 8;
const FLAGS_CAN_REPLACING: i32 = 1 << 4;

// ---------- FFI types ----------
type DispatcherProc = unsafe extern "C" fn(*mut AEffect, i32, i32, i32, *mut c_void, f32) -> isize;
type ProcessProc = unsafe extern "C" fn(*mut AEffect, *const *const f32, *mut *mut f32, i32);
type ProcessProcF64 = unsafe extern "C" fn(*mut AEffect, *const *const f64, *mut *mut f64, i32);
type SetParameterProc = unsafe extern "C" fn(*mut AEffect, i32, f32);
type GetParameterProc = unsafe extern "C" fn(*mut AEffect, i32) -> f32;

/// Bare AEffect layout — copied from the official Steinberg VST 2.4 header
/// (cross-checked against the `vst` crate's api.rs, which mirrors aeffectx.h).
#[repr(C)]
struct AEffect {
    magic: i32,                            // +0    'VstP'
    _pad: i32,                             // +4    (pointer alignment)
    dispatcher: DispatcherProc,            // +8
    process: ProcessProc,                  // +16   (accumulating; deprecated in 2.4)
    set_parameter: SetParameterProc,       // +24
    get_parameter: GetParameterProc,       // +32
    num_programs: i32,                     // +40
    num_params: i32,                       // +44
    num_inputs: i32,                       // +48
    num_outputs: i32,                      // +52
    flags: i32,                            // +56
    _reserved1: usize,                     // +64   (host must set 0)
    _reserved2: usize,                     // +72
    initial_delay: i32,                    // +80
    _real_qualities: i32,                  // +84
    _off_qualities: i32,                   // +88
    _io_ratio: f32,                        // +92
    object: usize,                         // +96
    user: usize,                           // +104
    unique_id: i32,                        // +112
    version: i32,                          // +116
    process_replacing: ProcessProc,        // +120
    process_replacing_f64: ProcessProcF64, // +128
    _future: [u8; 56],                     // +136
}

extern "system" {
    fn LoadLibraryW(name: *const u16) -> usize;
    fn GetProcAddress(module: usize, name: *const u8) -> usize;
    fn FreeLibrary(module: usize) -> i32;
    fn GetModuleHandleW(name: *const u16) -> usize;
}

#[link(name = "user32")]
extern "system" {
    fn FindWindowExW(parent: usize, after: usize, class: *const u16, title: *const u16) -> usize;
    fn GetClassNameW(hwnd: usize, buf: *mut u16, max: i32) -> i32;
    fn IsWindowVisible(hwnd: usize) -> i32;
    fn GetWindowRect(hwnd: usize, rect: *mut RECTI) -> i32;
    fn RegisterClassW(class: *const WNDCLASSW) -> u16;
    fn CreateWindowExW(
        ex_style: u32,
        class: *const u16,
        title: *const u16,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        parent: usize,
        menu: usize,
        instance: usize,
        param: *mut c_void,
    ) -> usize;
    fn DefWindowProcW(hwnd: usize, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn DestroyWindow(hwnd: usize) -> i32;
    fn IsWindow(hwnd: usize) -> i32;
    fn AdjustWindowRect(rect: *mut RECTI, style: u32, menu: i32) -> i32;
}

const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;

#[link(name = "gdi32")]
extern "system" {
    fn CreateSolidBrush(color: u32) -> usize;
}

#[repr(C)]
struct RECTI {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

/// Native top-level window that hosts a plugin's editor. Owning the window
/// ourselves (instead of parenting into an Electron BrowserWindow) sidesteps
/// Chromium's DirectComposition surface drawing over every child HWND.
#[repr(C)]
struct WNDCLASSW {
    style: u32,
    wnd_proc: unsafe extern "system" fn(usize, u32, usize, isize) -> isize,
    cls_extra: i32,
    wnd_extra: i32,
    instance: usize,
    icon: usize,
    cursor: usize,
    background: usize,
    menu_name: *const u16,
    class_name: *const u16,
}

const WS_OVERLAPPEDWINDOW: u32 = 0x00CF_0000;
const WS_VISIBLE: u32 = 0x1000_0000;
const CW_USEDEFAULT: i32 = 0x8000_0000u32 as i32;
const WM_CLOSE: u32 = 0x0010;

unsafe extern "system" fn editor_wndproc(hwnd: usize, msg: u32, wparam: usize, lparam: isize) -> isize {
    if msg == WM_CLOSE {
        DestroyWindow(hwnd);
        return 0;
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

static EDITOR_CLASS_NAME: std::sync::OnceLock<Vec<u16>> = std::sync::OnceLock::new();
static EDITOR_CLASS_OK: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn ensure_editor_class() -> bool {
    use std::sync::atomic::Ordering;
    if EDITOR_CLASS_OK.load(Ordering::Relaxed) == 1 {
        return true;
    }
    let name: Vec<u16> = "RakuPluginHost\0".encode_utf16().collect();
    let wc = WNDCLASSW {
        style: 0,
        wnd_proc: editor_wndproc,
        cls_extra: 0,
        wnd_extra: 0,
        instance: unsafe { GetModuleHandleW(std::ptr::null()) },
        icon: 0,
        cursor: 0,
        // dark background — avoids a white flash before the plugin paints
        background: unsafe { CreateSolidBrush(0x001a_1a1a) },
        menu_name: std::ptr::null(),
        class_name: name.as_ptr(),
    };
    let atom = unsafe { RegisterClassW(&wc) };
    if atom == 0 {
        return false;
    }
    let _ = EDITOR_CLASS_NAME.set(name);
    EDITOR_CLASS_OK.store(1, Ordering::Relaxed);
    true
}

/// Debug helper: list the direct child windows of `hwnd` (class, visibility,
/// position/size in screen coords) so we can see whether a plugin actually
/// created its editor window and where it landed.
#[napi(object)]
pub struct ChildWin {
    pub class_name: String,
    pub visible: bool,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[napi]
pub fn debug_children(hwnd: i64) -> Vec<ChildWin> {
    let mut out = Vec::new();
    unsafe {
        let mut after: usize = 0;
        loop {
            let child = FindWindowExW(hwnd as usize, after, std::ptr::null(), std::ptr::null());
            if child == 0 {
                break;
            }
            let mut buf = [0u16; 256];
            GetClassNameW(child, buf.as_mut_ptr(), 256);
            let len = buf.iter().position(|&c| c == 0).unwrap_or(0);
            let class_name = String::from_utf16_lossy(&buf[..len]);
            let mut r = RECTI { left: 0, top: 0, right: 0, bottom: 0 };
            GetWindowRect(child, &mut r);
            out.push(ChildWin {
                class_name,
                visible: IsWindowVisible(child) != 0,
                x: r.left,
                y: r.top,
                w: r.right - r.left,
                h: r.bottom - r.top,
            });
            after = child;
        }
    }
    out
}

/// Electron paints web content into a "Chrome_RenderWidgetHostHWND" child of
/// the top-level window and keeps raising it above sibling HWNDs — a plugin
/// editor parented to the top-level window ends up buried under it. Parenting
/// to the render widget itself puts the plugin inside that hierarchy, where
/// it always draws above the page. Returns null if not found.
#[napi]
pub fn find_render_widget(top_level_hwnd: i64) -> Option<i64> {
    let class: Vec<u16> = "Chrome_RenderWidgetHostHWND\0".encode_utf16().collect();
    let found = unsafe { FindWindowExW(top_level_hwnd as usize, 0, class.as_ptr(), std::ptr::null()) };
    if found == 0 { None } else { Some(found as i64) }
}

/// ERect from aeffectx.h — the plugin's editor size, in screen pixels.
#[repr(C)]
struct ERect {
    top: i16,
    left: i16,
    bottom: i16,
    right: i16,
}

// ---------- host callback (what the plugin asks us) ----------
struct HostData {
    sample_rate: f32,
    block_size: i32,
}
static HOST_DATA: Mutex<HostData> = Mutex::new(HostData {
    sample_rate: 44100.0,
    block_size: 512,
});
// VstTimeInfo handed to plugins that ask for it (opcode 7): playing transport,
// 120 BPM, ppq + tempo marked valid. The sample rate is refreshed per request.
static TIME_INFO: Mutex<[u8; 96]> = Mutex::new([0u8; 96]);

unsafe extern "C" fn host_callback(
    _effect: *mut AEffect,
    opcode: i32,
    _index: i32,
    _value: i32,
    ptr: *mut c_void,
    _opt: f32,
) -> isize {
    match opcode {
        0 => 0,    // audioMasterAutomate
        1 => 2400, // audioMasterVersion: we speak VST 2.4
        2 => 1,    // audioMasterCurrentId (only meaningful for shell plugins)
        7 => {
            // audioMasterGetTime: return our time info (or null).
            match TIME_INFO.lock() {
                Ok(mut ti) => {
                    let sr = HOST_DATA.lock().map(|h| h.sample_rate as f64).unwrap_or(44100.0);
                    let put_f64 = |ti: &mut [u8; 96], off: usize, v: f64| {
                        ti[off..off + 8].copy_from_slice(&v.to_bits().to_le_bytes());
                    };
                    put_f64(&mut ti, 0, 0.0); // samplePos
                    put_f64(&mut ti, 8, sr); // sampleRate
                    put_f64(&mut ti, 24, 0.0); // ppqPos
                    put_f64(&mut ti, 32, 120.0); // tempo
                    // kVstTransportChanged | kVstTransportPlaying | kVstPpqPosValid | kVstTempoValid
                    ti[84..88].copy_from_slice(&1539i32.to_le_bytes());
                    ti.as_ptr() as usize as isize
                }
                Err(_) => 0,
            }
        }
        14 => 0, // audioMasterNeedIdle
        15 => 0, // audioMasterSizeWindow: we don't support editor resizing
        16 => HOST_DATA.lock().map(|h| h.sample_rate as isize).unwrap_or(44100),
        17 => HOST_DATA.lock().map(|h| h.block_size as isize).unwrap_or(512),
        27 | 28 => {
            // audioMasterGetVendorString / GetProductString
            if !ptr.is_null() {
                let s = b"Raku Studio\0";
                std::ptr::copy_nonoverlapping(s.as_ptr(), ptr as *mut u8, s.len());
            }
            1
        }
        29 => 1, // audioMasterGetVendorVersion
        32 => {
            // audioMasterCanDo
            if ptr.is_null() {
                return 0;
            }
            let want = CStr::from_ptr(ptr as *const i8).to_string_lossy();
            match want.as_ref() {
                "sendVstEvents" | "sendVstMidiEvent" | "sendVstTimeInfo"
                | "receiveVstEvents" | "receiveVstMidiEvent" | "receiveVstTimeInfo"
                | "supplyIdle" | "reportConnectionChanges" | "acceptIOChanges"
                | "startStopProcess" | "supportShell" | "shellCategory"
                | "sizeWindow" | "offline" | "openFileSelector" | "closeFileSelector"
                | "editFile" | "ioChanged" | "numAutomatableParameters"
                | "parameterQuantization" | "getProgress" => 1,
                _ => 0,
            }
        }
        33 => 1, // audioMasterGetLanguage: kVstLangEnglish
        _ => 0,
    }
}

// ---------- helpers ----------
fn dispatch(effect: *mut AEffect, opcode: i32, index: i32, value: i32, ptr: *mut c_void, opt: f32) -> isize {
    unsafe {
        let d = (*effect).dispatcher;
        if d as usize == 0 {
            return 0;
        }
        d(effect, opcode, index, value, ptr, opt)
    }
}

fn dispatch_string(effect: *mut AEffect, opcode: i32, index: i32) -> String {
    let mut buf = [0u8; 64];
    let _r = dispatch(effect, opcode, index, 0, buf.as_mut_ptr() as *mut c_void, 0.0);
    let s = unsafe { CStr::from_ptr(buf.as_ptr() as *const i8) }.to_string_lossy().to_string();
    s
}

fn uid_str(id: i32) -> String {
    id.to_be_bytes()
        .iter()
        .map(|&c| if c.is_ascii_graphic() { c as char } else { '?' })
        .collect()
}

struct LoadedPlugin {
    module: usize,
    effect: *mut AEffect,
}

fn load_plugin(path: &str, sample_rate: f32, block_size: i32) -> Result<LoadedPlugin> {
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let module = unsafe { LoadLibraryW(wide.as_ptr()) };
    if module == 0 {
        return Err(Error::new(
            Status::GenericFailure,
            format!("failed to load DLL (bad path, missing dependencies, or wrong architecture): {}", path),
        ));
    }

    let mut entry = unsafe { GetProcAddress(module, b"VSTPluginMain\0".as_ptr()) };
    if entry == 0 {
        entry = unsafe { GetProcAddress(module, b"main\0".as_ptr()) };
    }
    if entry == 0 {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(Status::GenericFailure, "no VST2 entry point (VSTPluginMain/main) in this DLL"));
    }

    // plugins may query the host from inside their entry point
    {
        let mut host = HOST_DATA.lock().unwrap();
        host.sample_rate = sample_rate;
        host.block_size = block_size;
    }

    let entry_fn: unsafe extern "C" fn(usize) -> *mut AEffect = unsafe { std::mem::transmute(entry) };
    let effect = unsafe { entry_fn(host_callback as *const () as usize) };
    if effect.is_null() {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(Status::GenericFailure, "plugin entry point returned null"));
    }
    let magic = unsafe { (*effect).magic };
    if magic != AEFFECT_MAGIC {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(
            Status::GenericFailure,
            format!("bad AEffect magic 0x{:08x} — not a VST2 plugin", magic),
        ));
    }

    // order matters: sample rate and block size must be known before effOpen
    // (plugins allocate their DSP state using them inside open)
    dispatch(effect, EFF_SET_SAMPLE_RATE, 0, 0, std::ptr::null_mut(), sample_rate);
    dispatch(effect, EFF_SET_BLOCK_SIZE, 0, block_size, std::ptr::null_mut(), 0.0);
    dispatch(effect, EFF_OPEN, 0, 0, std::ptr::null_mut(), 0.0);
    // standard host startup: declare 32-bit float processing, then a
    // suspend→resume pair — some wrappers only build their DSP chain on the
    // suspend→resume transition
    dispatch(effect, EFF_SET_PROCESS_PRECISION, 0, 0, std::ptr::null_mut(), 0.0);
    dispatch(effect, EFF_MAINS_CHANGED, 0, 0, std::ptr::null_mut(), 0.0);
    dispatch(effect, EFF_MAINS_CHANGED, 0, 1, std::ptr::null_mut(), 0.0);
    // we advertise startStopProcess support, so honour it: audio is flowing
    dispatch(effect, EFF_START_PROCESS, 0, 0, std::ptr::null_mut(), 0.0);

    Ok(LoadedPlugin { module, effect })
}

impl LoadedPlugin {
    fn close(&mut self) {
        if !self.effect.is_null() {
            dispatch(self.effect, EFF_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
            self.effect = std::ptr::null_mut();
        }
        if self.module != 0 {
            unsafe { FreeLibrary(self.module) };
            self.module = 0;
        }
    }
}
impl Drop for LoadedPlugin {
    fn drop(&mut self) {
        self.close();
    }
}

// ---------- public API ----------
#[napi(object)]
pub struct PluginInfo {
    pub name: String,
    pub vendor: String,
    pub product: String,
    pub unique_id: String,
    pub version: i32,
    pub num_params: u32,
    pub num_inputs: u32,
    pub num_outputs: u32,
    pub has_editor: bool,
    pub is_synth: bool,
    pub can_replacing: bool,
    pub param_names: Vec<String>,
}

/// Size of a plugin's editor window, from effEditGetRect.
#[napi(object)]
pub struct EditorInfo {
    pub width: i32,
    pub height: i32,
}

fn query_info(effect: *mut AEffect) -> PluginInfo {
    unsafe {
        let mut name = dispatch_string(effect, EFF_GET_EFFECT_NAME, 0);
        if name.is_empty() {
            name = uid_str((*effect).unique_id);
        }
        let param_names: Vec<String> = (0..(*effect).num_params.max(0))
            .map(|i| dispatch_string(effect, EFF_GET_PARAM_NAME, i))
            .collect();
        PluginInfo {
            name,
            vendor: dispatch_string(effect, EFF_GET_VENDOR_STRING, 0),
            product: dispatch_string(effect, EFF_GET_PRODUCT_STRING, 0),
            unique_id: uid_str((*effect).unique_id),
            version: (*effect).version,
            num_params: (*effect).num_params.max(0) as u32,
            num_inputs: (*effect).num_inputs.max(0) as u32,
            num_outputs: (*effect).num_outputs.max(0) as u32,
            has_editor: ((*effect).flags & FLAGS_HAS_EDITOR) != 0,
            is_synth: ((*effect).flags & FLAGS_IS_SYNTH) != 0,
            can_replacing: ((*effect).flags & FLAGS_CAN_REPLACING) != 0,
            param_names,
        }
    }
}

/// One-shot: load, describe, unload. Proves the hosting chain end-to-end.
#[napi]
pub fn scan_plugin(path: String) -> Result<PluginInfo> {
    let mut p = load_plugin(&path, 44100.0, 512)?;
    let info = query_info(p.effect);
    p.close();
    Ok(info)
}

/// 16-byte-aligned float buffer. Plugins process audio with SSE instructions
/// (movaps etc.) that fault on unaligned float pointers — a plain Vec<f32>
/// only guarantees 4-byte alignment.
struct AlignedF32 {
    storage: Vec<f32>, // len + 3 extra floats so an aligned run of len always fits
}
impl AlignedF32 {
    fn new(len: usize) -> AlignedF32 {
        AlignedF32 { storage: vec![0.0f32; len + 3] }
    }
    fn as_ptr(&self) -> *const f32 {
        let base = self.storage.as_ptr() as usize;
        ((base + 15) & !15) as *const f32
    }
    fn as_mut_ptr(&mut self) -> *mut f32 {
        let base = self.storage.as_mut_ptr() as usize;
        ((base + 15) & !15) as *mut f32
    }
    fn set(&mut self, i: usize, v: f32) {
        unsafe { *self.as_mut_ptr().add(i) = v; }
    }
    fn get(&self, i: usize) -> f32 {
        unsafe { *self.as_ptr().add(i) }
    }
}

/// Persistent plugin instance for offline-style processing.
#[napi]
pub struct VstSession {
    inner: LoadedPlugin,
    block_size: i32,
    editor_open: bool,
    editor_hwnd: usize,
}

#[napi]
impl VstSession {
    #[napi(constructor)]
    pub fn new(path: String, sample_rate: f64, block_size: u32) -> Result<VstSession> {
        if block_size == 0 || block_size > 65536 {
            return Err(Error::new(Status::GenericFailure, "block_size out of range (1..65536)"));
        }
        let inner = load_plugin(&path, sample_rate as f32, block_size as i32)?;
        Ok(VstSession {
            inner,
            block_size: block_size as i32,
            editor_open: false,
            editor_hwnd: 0,
        })
    }

    #[napi]
    pub fn info(&self) -> Result<PluginInfo> {
        Ok(query_info(self.inner.effect))
    }

    #[napi]
    pub fn set_parameter(&mut self, index: u32, value: f64) -> Result<()> {
        unsafe {
            let sp = (*self.inner.effect).set_parameter;
            if sp as usize == 0 {
                return Ok(());
            }
            sp(self.inner.effect, index as i32, value.clamp(0.0, 1.0) as f32);
        }
        Ok(())
    }

    #[napi]
    pub fn get_parameter(&self, index: u32) -> Result<f64> {
        unsafe {
            let gp = (*self.inner.effect).get_parameter;
            if gp as usize == 0 {
                return Ok(0.0);
            }
            Ok(gp(self.inner.effect, index as i32) as f64)
        }
    }

    #[napi]
    pub fn get_param_label(&self, index: u32) -> Result<String> {
        Ok(dispatch_string(self.inner.effect, EFF_GET_PARAM_LABEL, index as i32))
    }

    #[napi]
    pub fn get_param_display(&self, index: u32) -> Result<String> {
        Ok(dispatch_string(self.inner.effect, EFF_GET_PARAM_DISPLAY, index as i32))
    }

    #[napi]
    pub fn get_vst_version(&self) -> Result<u32> {
        Ok(dispatch(self.inner.effect, EFF_GET_VST_VERSION, 0, 0, std::ptr::null_mut(), 0.0).max(0) as u32)
    }

    /// Process one chunk of audio. `input` is a planar f64 array — all of
    /// channel 0, then all of channel 1, etc. `frames` is the length of one
    /// channel. Returns a planar output array (numOutputs × frames).
    /// (f64 at the NAPI boundary because napi-rs has no FromNapiValue for f32;
    /// converted to f32 internally, which is what VST2 speaks.)
    #[napi]
    pub fn process(&mut self, input: Option<Vec<f64>>, frames: u32) -> Result<Vec<f64>> {
        let input = input.unwrap_or_default();
        let frames = frames as usize;
        unsafe {
            let effect = self.inner.effect;
            let num_in = (*effect).num_inputs.max(0) as usize;
            let num_out = (*effect).num_outputs.max(0) as usize;
            if num_out == 0 || frames == 0 {
                return Ok(vec![0.0f64; num_out * frames]);
            }
            let block = self.block_size as usize;

            // de-planar input into per-channel f32 buffers (zero-padded if host
            // supplied fewer channels than the plugin wants)
            let mut in_bufs: Vec<AlignedF32> = Vec::with_capacity(num_in);
            for ch in 0..num_in {
                let mut buf = AlignedF32::new(frames);
                let start = ch * frames;
                if start < input.len() {
                    let end = (start + frames).min(input.len());
                    for i in 0..(end - start) {
                        buf.set(i, input[start + i] as f32);
                    }
                }
                in_bufs.push(buf);
            }
            let mut out_bufs: Vec<AlignedF32> = (0..num_out).map(|_| AlignedF32::new(frames)).collect();

            let can_replacing = ((*effect).flags & FLAGS_CAN_REPLACING) != 0
                && ((*effect).process_replacing as usize) != 0;

            let mut start = 0usize;
            while start < frames {
                let n = (frames - start).min(block);
                let in_ptrs: Vec<*const f32> = in_bufs.iter().map(|b| b.as_ptr().add(start)).collect();
                let out_ptrs: Vec<*mut f32> =
                    out_bufs.iter_mut().map(|b| b.as_mut_ptr().add(start)).collect();
                let out_args = out_ptrs.as_ptr() as *mut *mut f32;
                if can_replacing {
                    ((*effect).process_replacing)(effect, in_ptrs.as_ptr(), out_args, n as i32);
                } else if ((*effect).process as usize) != 0 {
                    // accumulation process adds into outputs; ours start at zero
                    ((*effect).process)(effect, in_ptrs.as_ptr(), out_args, n as i32);
                }
                start += n;
            }

            let mut out = Vec::with_capacity(num_out * frames);
            for b in out_bufs.iter_mut() {
                for i in 0..frames {
                    out.push(b.get(i) as f64);
                }
            }
            Ok(out)
        }
    }

    // ---------- plugin editor (the plugin's own UI) ----------
    // We create a real Win32 top-level window, hand its HWND to effEditOpen,
    // and pump edit_idle() at ~30 Hz from JS. JS polls editor_poll(), which
    // detects user-closes and runs effEditClose exactly once, on the thread
    // that owns everything. No Electron window is involved, so Chromium's
    // compositor can't bury the plugin's UI.

    /// FL-Studio-style plugin window: an owned top-level window (owner = the
    /// main studio window) with no taskbar entry, placed inside the studio.
    /// It always floats above the studio, minimizes with it, and never
    /// appears on the taskbar — it reads as part of the app, but keeps its
    /// own native surface so Chromium can't cover it.
    #[napi]
    pub fn open_editor_native(&mut self, title: String, owner_hwnd: i64, x: i32, y: i32) -> Result<EditorInfo> {
        unsafe {
            let effect = self.inner.effect;
            // plugins report their size via a pointer written into `ptr`
            let mut rect_ptr: *mut ERect = std::ptr::null_mut();
            dispatch(
                effect,
                EFF_EDIT_GET_RECT,
                0,
                0,
                &mut rect_ptr as *mut *mut ERect as *mut c_void,
                0.0,
            );
            if rect_ptr.is_null() {
                return Err(Error::new(Status::GenericFailure, "plugin reported no editor rect"));
            }
            let (w, h) = {
                let r = &*rect_ptr;
                ((r.right - r.left) as i32, (r.bottom - r.top) as i32)
            };
            if !ensure_editor_class() {
                return Err(Error::new(Status::GenericFailure, "failed to register editor window class"));
            }
            let class_name = EDITOR_CLASS_NAME.get().unwrap();
            let title_w: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
            let style = WS_OVERLAPPEDWINDOW | WS_VISIBLE;
            let mut wr = RECTI { left: 0, top: 0, right: w, bottom: h };
            AdjustWindowRect(&mut wr, style, 0);
            // for a top-level window, CreateWindowExW's `parent` arg is the OWNER:
            // owned windows float above their owner and hide with it
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW,
                class_name.as_ptr(),
                title_w.as_ptr(),
                style,
                x,
                y,
                wr.right - wr.left,
                wr.bottom - wr.top,
                owner_hwnd as usize,
                0,
                GetModuleHandleW(std::ptr::null()),
                std::ptr::null_mut(),
            );
            if hwnd == 0 {
                return Err(Error::new(Status::GenericFailure, "failed to create editor window"));
            }
            dispatch(effect, EFF_EDIT_OPEN, 0, 0, hwnd as *mut c_void, 0.0);
            self.editor_hwnd = hwnd;
            self.editor_open = true;
            Ok(EditorInfo { width: w, height: h })
        }
    }

    #[napi]
    pub fn edit_idle(&mut self) -> Result<()> {
        if self.editor_open {
            dispatch(self.inner.effect, EFF_EDIT_IDLE, 0, 0, std::ptr::null_mut(), 0.0);
        }
        Ok(())
    }

    /// Returns true while the editor window is alive. If the user closed the
    /// window, runs effEditClose exactly once and returns false.
    #[napi]
    pub fn editor_poll(&mut self) -> Result<bool> {
        if self.editor_hwnd != 0 {
            unsafe {
                if IsWindow(self.editor_hwnd) == 0 {
                    self.editor_hwnd = 0;
                    self.editor_open = false;
                    dispatch(self.inner.effect, EFF_EDIT_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
                    return Ok(false);
                }
            }
        }
        Ok(self.editor_open)
    }

    #[napi]
    pub fn close_editor(&mut self) -> Result<()> {
        if self.editor_hwnd != 0 {
            let hwnd = self.editor_hwnd;
            self.editor_hwnd = 0;
            self.editor_open = false;
            unsafe {
                if IsWindow(hwnd) != 0 {
                    DestroyWindow(hwnd);
                }
                dispatch(self.inner.effect, EFF_EDIT_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
            }
        }
        Ok(())
    }

    #[napi]
    pub fn dispose(&mut self) -> Result<()> {
        // the editor must be gone before effClose — most plugins crash otherwise
        self.close_editor().ok();
        self.inner.close();
        Ok(())
    }
}
