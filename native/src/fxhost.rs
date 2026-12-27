// ===== VST2 host for the realtime engine =====
// One live instance per unique plugin path, Arc-shared between the WASAPI
// render thread (processReplacing only) and the main thread (dispatcher:
// editors, parameter reads). Shared host constants/callback live in
// crate::vsthost; this module carries the realtime instance lifecycle and
// no napi surface of its own.
#![allow(non_snake_case)]

use napi::{Error, Result, Status};
use std::ffi::{c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use crate::vsthost::{
    AEFFECT_MAGIC, EFF_CLOSE, EFF_EDIT_CLOSE, EFF_EDIT_GET_RECT, EFF_EDIT_OPEN, EFF_EDIT_IDLE,
    EFF_GET_EFFECT_NAME, EFF_MAINS_CHANGED, EFF_OPEN, EFF_SET_BLOCK_SIZE, EFF_SET_PROCESS_PRECISION,
    EFF_SET_SAMPLE_RATE, EFF_START_PROCESS, FLAGS_CAN_REPLACING, FLAGS_HAS_EDITOR,
    host_callback, uid_str,
};

// ---------- FFI types ----------
type DispatcherProc = unsafe extern "C" fn(*mut c_void, i32, i32, i32, *mut c_void, f32) -> isize;
type ProcessProc = unsafe extern "C" fn(*mut c_void, *const *const f32, *mut *mut f32, i32);
type SetParameterProc = unsafe extern "C" fn(*mut c_void, i32, f32);
type GetParameterProc = unsafe extern "C" fn(*mut c_void, i32) -> f32;

extern "system" {
    fn LoadLibraryW(name: *const u16) -> usize;
    fn GetProcAddress(module: usize, name: *const u8) -> usize;
    fn FreeLibrary(module: usize) -> i32;
    fn GetModuleHandleW(name: *const u16) -> usize;
}

#[link(name = "user32")]
extern "system" {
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
const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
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

/// Bare AEffect layout — same as lib.rs (verified against the VST 2.4 header).
/// Kept separate from lib.rs's copy because the two modules use different
/// field visibility; the shared callback in vsthost.rs takes *mut c_void.
#[repr(C)]
pub struct AEffect {
    pub magic: i32,
    _pad: i32,
    pub dispatcher: DispatcherProc,
    pub process: ProcessProc,
    pub set_parameter: SetParameterProc,
    pub get_parameter: GetParameterProc,
    pub num_programs: i32,
    pub num_params: i32,
    pub num_inputs: i32,
    pub num_outputs: i32,
    pub flags: i32,
    _reserved1: usize,
    _reserved2: usize,
    pub initial_delay: i32,
    _real_qualities: i32,
    _off_qualities: i32,
    _io_ratio: f32,
    pub object: usize,
    pub user: usize,
    pub unique_id: i32,
    pub version: i32,
    pub process_replacing: ProcessProc,
    _process_f64: usize,
    _future: [u8; 56],
}

// ---------- helpers ----------

pub fn dispatch(effect: *mut AEffect, opcode: i32, index: i32, value: i32, ptr: *mut c_void, opt: f32) -> isize {
    unsafe {
        let d = (*effect).dispatcher;
        if d as usize == 0 {
            return 0;
        }
        d(effect as *mut c_void, opcode, index, value, ptr, opt)
    }
}

fn dispatch_string(effect: *mut AEffect, opcode: i32, index: i32) -> String {
    let mut buf = [0u8; 64];
    unsafe {
        let _r = dispatch(effect, opcode, index, 0, buf.as_mut_ptr() as *mut c_void, 0.0);
    }
    unsafe { CStr::from_ptr(buf.as_ptr() as *const i8) }.to_string_lossy().to_string()
}

// ---------- the shared instance ----------
pub struct FxInstance {
    pub id: u32,
    pub module: usize,
    pub eff: *mut AEffect,
    pub name: String,
    pub num_params: i32,
    pub num_inputs: i32,
    pub num_outputs: i32,
    pub can_replacing: bool,
    pub has_editor: bool,
    pub process_replacing: ProcessProc,
    pub process: ProcessProc,
    /// HWND of the open editor (main thread only writes; atomics keep the
    /// Arc shareable with the render thread)
    pub editor_hwnd: AtomicUsize,
    /// Set true when the plugin panicked during process; the render thread
    /// skips it from then on so one bad plugin can't kill the whole mix.
    pub dead: AtomicBool,
}
unsafe impl Send for FxInstance {}
unsafe impl Sync for FxInstance {}
// Send+Sync justification: `eff` and the fn pointers are immutable after
// load; the only cross-thread mutation is editor_hwnd (atomic). The audio
// thread touches processReplacing exclusively; the main thread touches the
// dispatcher exclusively — the standard VST2 host split.

pub fn fx_load(path: &str, id: u32, sample_rate: f32, block_size: i32) -> Result<FxInstance> {
    if !path.to_lowercase().ends_with(".dll") {
        return Err(Error::new(
            Status::InvalidArg,
            format!("not a VST2 .dll (refusing to load): {}", path),
        ));
    }
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let module = catch_unwind(AssertUnwindSafe(|| unsafe { LoadLibraryW(wide.as_ptr()) }))
        .unwrap_or(0);
    if module == 0 {
        return Err(Error::new(
            Status::GenericFailure,
            format!("failed to load DLL: {}", path),
        ));
    }
    // CLAP plugins on Windows ship as .dll but export clap_entry / clap_plugin_entry.
    // Detect them before touching any VST2 entry point.
    let clap_entry = unsafe { GetProcAddress(module, b"clap_entry\0".as_ptr()) };
    if clap_entry != 0 {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(
            Status::InvalidArg,
            format!("CLAP plugin detected — only VST2 plugins are supported: {}", path),
        ));
    }
    let mut entry = unsafe { GetProcAddress(module, b"VSTPluginMain\0".as_ptr()) };
    if entry == 0 {
        entry = unsafe { GetProcAddress(module, b"main\0".as_ptr()) };
    }
    if entry == 0 {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(Status::GenericFailure, "no VST2 entry point"));
    }
    {
        let mut host = crate::vsthost::HOST_DATA.lock().unwrap();
        host.sample_rate = sample_rate;
        host.block_size = block_size;
    }
    let entry_fn: unsafe extern "C" fn(usize) -> *mut AEffect = unsafe { std::mem::transmute(entry) };
    let effect = catch_unwind(AssertUnwindSafe(|| unsafe {
        entry_fn(host_callback as *const () as usize)
    })).unwrap_or(std::ptr::null_mut());
    if effect.is_null() {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(Status::GenericFailure, "plugin entry returned null or crashed"));
    }
    let magic = catch_unwind(AssertUnwindSafe(|| unsafe { (*effect).magic })).unwrap_or(0);
    if magic != AEFFECT_MAGIC {
        unsafe { FreeLibrary(module) };
        return Err(Error::new(Status::GenericFailure, "bad AEffect magic — not VST2"));
    }
    // same init order as lib.rs (proven against the user's 54 plugins)
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        dispatch(effect, EFF_SET_SAMPLE_RATE, 0, 0, std::ptr::null_mut(), sample_rate);
        dispatch(effect, EFF_SET_BLOCK_SIZE, 0, block_size, std::ptr::null_mut(), 0.0);
        dispatch(effect, EFF_OPEN, 0, 0, std::ptr::null_mut(), 0.0);
        dispatch(effect, EFF_SET_PROCESS_PRECISION, 0, 0, std::ptr::null_mut(), 0.0);
        dispatch(effect, EFF_MAINS_CHANGED, 0, 0, std::ptr::null_mut(), 0.0);
        dispatch(effect, EFF_MAINS_CHANGED, 0, 1, std::ptr::null_mut(), 0.0);
        dispatch(effect, EFF_START_PROCESS, 0, 0, std::ptr::null_mut(), 0.0);
    }));

    let (name, num_params, num_inputs, num_outputs, flags, proc_repl, proc_acc) = unsafe {
        let mut n = dispatch_string(effect, EFF_GET_EFFECT_NAME, 0);
        if n.is_empty() {
            n = uid_str((*effect).unique_id);
        }
        (
            n,
            (*effect).num_params,
            (*effect).num_inputs,
            (*effect).num_outputs,
            (*effect).flags,
            (*effect).process_replacing,
            (*effect).process,
        )
    };
    Ok(FxInstance {
        id,
        module,
        eff: effect,
        name,
        num_params,
        num_inputs,
        num_outputs,
        can_replacing: (flags & FLAGS_CAN_REPLACING) != 0 && proc_repl as usize != 0,
        has_editor: (flags & FLAGS_HAS_EDITOR) != 0,
        process_replacing: proc_repl,
        process: proc_acc,
        editor_hwnd: AtomicUsize::new(0),
        dead: AtomicBool::new(false),
    })
}

/// Full teardown — call only from the main thread with the render thread
/// already stopped (or the instance no longer referenced by the graph).
pub fn fx_unload(inst: &FxInstance) {
    fx_editor_close(inst);
    if !inst.eff.is_null() {
        dispatch(inst.eff, EFF_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
    }
    if inst.module != 0 {
        unsafe { FreeLibrary(inst.module) };
    }
}

pub fn fx_set_param(inst: &FxInstance, index: i32, value: f32) {
    if inst.dead.load(Ordering::Relaxed) {
        return;
    }
    unsafe {
        let sp = (*inst.eff).set_parameter;
        if sp as usize != 0 {
            sp(inst.eff as *mut c_void, index, value);
        }
    }
}

pub fn fx_get_param(inst: &FxInstance, index: i32) -> f32 {
    if inst.dead.load(Ordering::Relaxed) {
        return 0.0;
    }
    unsafe {
        let gp = (*inst.eff).get_parameter;
        if gp as usize == 0 {
            0.0
        } else {
            gp(inst.eff as *mut c_void, index)
        }
    }
}

/// Process `frames` of stereo audio through the plugin: reads bufs.in0/in1
/// (planar), writes bufs.out0/out1. Caller copies outputs back for chaining.
/// Chunked at the declared block size (512) so plugins never see more than
/// they were told to expect.
pub fn fx_process(inst: &FxInstance, bufs: &mut FxBuffers, frames: usize) {
    if frames == 0 || inst.eff.is_null() || inst.dead.load(Ordering::Relaxed) {
        return;
    }
    let ni = inst.num_inputs.max(0) as usize;
    let no = inst.num_outputs.max(0) as usize;
    if no == 0 {
        return; // nothing to write into: not an instrument or effect
    }
    unsafe {
        let eff = inst.eff;
        let mut start = 0usize;
        while start < frames {
            let n = (frames - start).min(512);
            let i0 = bufs.in0.as_mut_ptr().add(start) as *const f32;
            let i1 = bufs.in1.as_mut_ptr().add(start) as *const f32;
            let o0 = bufs.out0.as_mut_ptr().add(start);
            let o1 = bufs.out1.as_mut_ptr().add(start);
            let mut outs: [*mut f32; 2] = [o0, o1];
            if ni >= 2 {
                let inps: [*const f32; 2] = [i0, i1];
                if inst.can_replacing {
                    if let Err(_) = catch_unwind(AssertUnwindSafe(|| {
                        (inst.process_replacing)(eff as *mut c_void, inps.as_ptr(), outs.as_mut_ptr(), n as i32);
                    })) {
                        inst.dead.store(true, Ordering::Relaxed);
                        return;
                    }
                } else if inst.process as usize != 0 {
                    // accumulating process: outputs must start at zero
                    std::ptr::write_bytes(o0, 0, n * 4);
                    std::ptr::write_bytes(o1, 0, n * 4);
                    if let Err(_) = catch_unwind(AssertUnwindSafe(|| {
                        (inst.process)(eff as *mut c_void, inps.as_ptr(), outs.as_mut_ptr(), n as i32);
                    })) {
                        inst.dead.store(true, Ordering::Relaxed);
                        return;
                    }
                }
            } else {
                // mono-input plugin: reads channel 0 only (engine pre-mixes L+R)
                let inps: [*const f32; 2] = [i0, i0];
                if inst.can_replacing {
                    if let Err(_) = catch_unwind(AssertUnwindSafe(|| {
                        (inst.process_replacing)(eff as *mut c_void, inps.as_ptr(), outs.as_mut_ptr(), n as i32);
                    })) {
                        inst.dead.store(true, Ordering::Relaxed);
                        return;
                    }
                } else if inst.process as usize != 0 {
                    // accumulating process: outputs must start at zero
                    std::ptr::write_bytes(o0, 0, n * 4);
                    std::ptr::write_bytes(o1, 0, n * 4);
                    if let Err(_) = catch_unwind(AssertUnwindSafe(|| {
                        (inst.process)(eff as *mut c_void, inps.as_ptr(), outs.as_mut_ptr(), n as i32);
                    })) {
                        inst.dead.store(true, Ordering::Relaxed);
                        return;
                    }
                }
            }
            start += n;
        }
    }
}

// ---------- editor (main thread only) ----------

#[repr(C)]
struct ERect {
    top: i16,
    left: i16,
    bottom: i16,
    right: i16,
}

pub fn fx_editor_open(inst: &FxInstance, title: &str, owner_hwnd: usize, x: i32, y: i32) -> Result<(i32, i32)> {
    unsafe {
        let effect = inst.eff;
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
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class_name.as_ptr(),
            title_w.as_ptr(),
            style,
            x,
            y,
            wr.right - wr.left,
            wr.bottom - wr.top,
            owner_hwnd,
            0,
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null_mut(),
        );
        if hwnd == 0 {
            return Err(Error::new(Status::GenericFailure, "failed to create editor window"));
        }
        dispatch(effect, EFF_EDIT_OPEN, 0, 0, hwnd as *mut c_void, 0.0);
        inst.editor_hwnd.store(hwnd, Ordering::Relaxed);
        Ok((w, h))
    }
}

pub fn fx_editor_idle(inst: &FxInstance) {
    let hwnd = inst.editor_hwnd.load(Ordering::Relaxed);
    if hwnd != 0 && unsafe { IsWindow(hwnd) != 0 } {
        dispatch(inst.eff, EFF_EDIT_IDLE, 0, 0, std::ptr::null_mut(), 0.0);
    }
}

/// Returns true while the editor window is alive. If the user closed it,
/// runs effEditClose exactly once and returns false.
pub fn fx_editor_poll(inst: &FxInstance) -> bool {
    let hwnd = inst.editor_hwnd.load(Ordering::Relaxed);
    if hwnd != 0 && unsafe { IsWindow(hwnd) } == 0 {
        inst.editor_hwnd.store(0, Ordering::Relaxed);
        dispatch(inst.eff, EFF_EDIT_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
        return false;
    }
    hwnd != 0
}

pub fn fx_editor_close(inst: &FxInstance) {
    let hwnd = inst.editor_hwnd.swap(0, Ordering::Relaxed);
    if hwnd != 0 {
        unsafe {
            if IsWindow(hwnd) != 0 {
                DestroyWindow(hwnd);
            }
        }
        dispatch(inst.eff, EFF_EDIT_CLOSE, 0, 0, std::ptr::null_mut(), 0.0);
    }
}

/// Reset a previously-panicked plugin instance so the render thread resumes
/// processing it. Returns true if the instance was dead and is now reset.
pub fn fx_reset(inst: &FxInstance) -> bool {
    let was_dead = inst.dead.swap(false, Ordering::Relaxed);
    if was_dead {
        // clear any stale editor HWND so the editor path re-opens cleanly
        inst.editor_hwnd.store(0, Ordering::Relaxed);
    }
    was_dead
}

// 16-byte-aligned float storage — plugins use SSE loads that fault on
// unaligned pointers (same rationale as lib.rs's AlignedF32)
pub struct AlignedF32 {
    storage: Vec<f32>,
}
impl AlignedF32 {
    pub fn new(len: usize) -> AlignedF32 {
        AlignedF32 { storage: vec![0.0f32; len + 3] }
    }
    pub fn as_mut_ptr(&mut self) -> *mut f32 {
        let base = self.storage.as_mut_ptr() as usize;
        ((base + 15) & !15) as *mut f32
    }
    pub fn zero(&mut self, n: usize) {
        unsafe {
            std::ptr::write_bytes(self.as_mut_ptr(), 0, n);
        }
    }
    pub fn set(&mut self, i: usize, v: f32) {
        unsafe {
            *self.as_mut_ptr().add(i) = v;
        }
    }
    pub fn get(&self, i: usize) -> f32 {
        unsafe {
            let p = ((self.storage.as_ptr() as usize + 15) & !15) as *const f32;
            *p.add(i)
        }
    }
    fn len(&self) -> usize {
        self.storage.len().saturating_sub(3)
    }
}

/// Per-instance scratch: de-interleaved track audio in, plugin output out.
/// One per AudioState, reused across slots/tracks — no allocation on the
/// render path after warm-up.
pub struct FxBuffers {
    pub in0: AlignedF32,
    pub in1: AlignedF32,
    pub out0: AlignedF32,
    pub out1: AlignedF32,
}
impl FxBuffers {
    pub fn new(max_frames: usize) -> FxBuffers {
        FxBuffers {
            in0: AlignedF32::new(max_frames),
            in1: AlignedF32::new(max_frames),
            out0: AlignedF32::new(max_frames),
            out1: AlignedF32::new(max_frames),
        }
    }
    pub fn ensure(&mut self, frames: usize) {
        if self.in0.len() < frames {
            self.in0 = AlignedF32::new(frames);
            self.in1 = AlignedF32::new(frames);
            self.out0 = AlignedF32::new(frames);
            self.out1 = AlignedF32::new(frames);
        }
    }
}
