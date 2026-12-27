// ===== Shared VST2 host layer =====
// Constants, statics, and the host callback used by both lib.rs (offline
// VstSession) and fxhost.rs (realtime FxInstance). Previously duplicated
// byte-for-byte across the two modules; now lives here in one place.
#![allow(non_snake_case)]

use std::ffi::{c_void, CStr};
use std::sync::Mutex;

// ---------- VST2 constants ----------
pub const AEFFECT_MAGIC: i32 = 0x56737450; // 'VstP'

pub const EFF_OPEN: i32 = 0;
pub const EFF_CLOSE: i32 = 1;
pub const EFF_GET_PARAM_LABEL: i32 = 6;
pub const EFF_GET_PARAM_DISPLAY: i32 = 7;
pub const EFF_GET_PARAM_NAME: i32 = 8;
pub const EFF_SET_SAMPLE_RATE: i32 = 10;
pub const EFF_SET_BLOCK_SIZE: i32 = 11;
pub const EFF_MAINS_CHANGED: i32 = 12;
pub const EFF_EDIT_GET_RECT: i32 = 13;
pub const EFF_EDIT_OPEN: i32 = 14;
pub const EFF_EDIT_CLOSE: i32 = 15;
pub const EFF_EDIT_IDLE: i32 = 19;
pub const EFF_GET_EFFECT_NAME: i32 = 45;
pub const EFF_GET_VENDOR_STRING: i32 = 47;
pub const EFF_GET_PRODUCT_STRING: i32 = 48;
pub const EFF_GET_VST_VERSION: i32 = 58;
pub const EFF_START_PROCESS: i32 = 71; // host signals "audio is about to flow"
pub const EFF_SET_PROCESS_PRECISION: i32 = 74; // 0 = 32-bit float, 1 = 64-bit

pub const FLAGS_HAS_EDITOR: i32 = 1;
pub const FLAGS_IS_SYNTH: i32 = 1 << 8;
pub const FLAGS_CAN_REPLACING: i32 = 1 << 4;

// ---------- FFI types (effect pointer is *mut c_void so both modules can
// pass their own AEffect pointer type without type mismatches) ---------->
pub type DispatcherProc = unsafe extern "C" fn(*mut c_void, i32, i32, i32, *mut c_void, f32) -> isize;
pub type ProcessProc = unsafe extern "C" fn(*mut c_void, *const *const f32, *mut *mut f32, i32);
pub type ProcessProcF64 = unsafe extern "C" fn(*mut c_void, *const *const f64, *mut *mut f64, i32);
pub type SetParameterProc = unsafe extern "C" fn(*mut c_void, i32, f32);
pub type GetParameterProc = unsafe extern "C" fn(*mut c_void, i32) -> f32;

// ---------- shared host data (sample rate + block size) ----------
pub struct HostData {
    pub sample_rate: f32,
    pub block_size: i32,
}
pub static HOST_DATA: Mutex<HostData> = Mutex::new(HostData {
    sample_rate: 44100.0,
    block_size: 512,
});
// VstTimeInfo handed to plugins that ask for it (opcode 7).
pub static TIME_INFO: Mutex<[u8; 96]> = Mutex::new([0u8; 96]);

/// The VST2 host callback: what plugins call into the host for.
/// `effect` is `*mut c_void` so both lib.rs and fxhost.rs can pass their
/// own AEffect pointer type. Cast internally when reading fields.
pub unsafe extern "C" fn host_callback(
    _effect: *mut c_void,
    opcode: i32,
    _index: i32,
    _value: i32,
    ptr: *mut c_void,
    _opt: f32,
) -> isize {
    match opcode {
        0 => 0, // audioMasterAutomate
        1 => 2400, // audioMasterVersion: we speak VST 2.4
        2 => 1, // audioMasterCurrentId (only meaningful for shell plugins)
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

// ---------- shared helpers ----------
pub fn uid_str(id: i32) -> String {
    id.to_be_bytes()
        .iter()
        .map(|&c| if c.is_ascii_graphic() { c as char } else { '?' })
        .collect()
}
