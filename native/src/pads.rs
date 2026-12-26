// ===== Pads: the beat maker =====
// A pad track repeats a pattern of notes. Drum channels play a sound, plugin
// channels send the notes to an instrument. The same code runs live and for
// export, so both sound the same.
use crate::engine::{pan_gains, ride, Curve};
use crate::plug::{FxBuffers, FxInstance, Note};
use crate::resample::{pitch_tables, read_at, PITCH_TOP};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Deserialize, Clone)]
pub struct PadGraph {
    pub id: String,
    pub len: f64, // of the pattern, in beats
    pub chans: Vec<PadChan>,
}
#[derive(Deserialize, Clone)]
pub struct PadChan {
    pub id: String,
    /// sound to play …
    #[serde(default)]
    pub buffer: String,
    /// … or instrument to play it on (0 = not loaded yet)
    #[serde(default)]
    pub inst: u32,
    #[serde(default)]
    pub plugin: bool,
    pub volume: f64,
    pub pan: f64,
    #[serde(default)]
    pub muted: bool,
    /// start (beats), length (beats), key, strength
    pub notes: Vec<(f64, f64, u8, f32)>,
    #[serde(default)]
    pub auto_volume: Curve,
    #[serde(default)]
    pub auto_pan: Curve,
    /// semitones, for sounds. In place of what is in the key
    #[serde(default)]
    pub auto_pitch: Curve,
}

/// a stretch of the song where the pattern runs
#[derive(Clone, Copy)]
pub struct Run {
    pub start: f64,
    pub len: f64,
    pub phase: f64, // where in the pattern it begins
}

/// one struck drum sound
struct Voice {
    buf: Arc<Vec<f32>>,
    at: f64,
    rate: f64,
    top: usize, // semitones up, for its set of weights
    gain: f32,
    wait: usize, // samples into this block before it starts
    cut: f32,    // 1 → 0 once it has been told to stop
    cutting: Option<usize>, // from this sample of the block on
}
const CUT: f32 = 1.0 / 176.0; // 4 ms, no click

/// a key that is down. None = held by hand
struct Held {
    key: u8,
    left: Option<i64>,
}

#[derive(Default)]
struct Chan {
    voices: Vec<Voice>,
    held: Vec<Held>,
    queue: Vec<Note>, // on its way to the instrument
    gain: [f32; 4],
    inst: u32,
}

/// When and how the song is running during one block.
pub struct Moment<'a> {
    pub pos: i64,
    pub tempo: &'a crate::tempo::Tempo,
    pub playing: bool,
    /// about to stop or jump: nothing new starts and everything fades
    pub leaving: bool,
}

#[derive(Default)]
pub struct Pads {
    pads: HashMap<String, HashMap<String, Chan>>,
    scratch: Vec<f32>,
}
impl Pads {
    /// forget channels that are gone, leaving no key pressed behind
    pub fn retain(&mut self, now: &[&PadGraph], insts: &HashMap<u32, Arc<FxInstance>>, fx: &mut FxBuffers) {
        self.pads.retain(|id, chans| {
            let pad = now.iter().find(|p| p.id == *id);
            chans.retain(|cid, c| {
                let stays = pad.is_some_and(|p| p.chans.iter().any(|x| x.id == *cid));
                if !stays && !c.held.is_empty() {
                    if let Some(i) = insts.get(&c.inst) {
                        let off: Vec<Note> = c.held.iter().map(|h| Note { at: 0, on: false, key: h.key, vel: 0.0 }).collect();
                        i.play(&off, fx, 64);
                    }
                }
                stays
            });
            pad.is_some()
        });
    }
    /// something is still ringing or held
    pub fn sounding(&self) -> bool {
        self.pads.values().flat_map(|p| p.values()).any(|c| !c.voices.is_empty() || !c.held.is_empty() || !c.queue.is_empty())
    }
    /// the song went back to the loop start, jumped or stopped
    pub fn release(&mut self) {
        for c in self.pads.values_mut().flat_map(|p| p.values_mut()) {
            for h in &mut c.held {
                if h.left.is_some() {
                    h.left = Some(0);
                }
            }
        }
    }
    /// played by hand: a click on a pad or a piano key
    pub fn hit(&mut self, pad: &PadGraph, chan: &str, key: u8, vel: f32, on: bool, buffers: &HashMap<String, Arc<Vec<f32>>>) {
        let Some(g) = pad.chans.iter().find(|c| c.id == chan) else { return };
        let c = self.pads.entry(pad.id.clone()).or_default().entry(chan.to_string()).or_default();
        if g.plugin {
            if c.held.iter().any(|h| h.key == key) {
                c.held.retain(|h| h.key != key);
                c.queue.push(Note { at: 0, on: false, key, vel: 0.0 });
            }
            if on {
                c.held.push(Held { key, left: None });
                c.queue.push(Note { at: 0, on: true, key, vel });
            }
        } else if on {
            c.strike(buffers.get(&g.buffer), key as f64 - 60.0, vel, 0);
        }
    }

    /// add `n` frames of this pad to `out` (interleaved stereo)
    pub fn render(
        &mut self,
        pad: &PadGraph,
        runs: &[Run],
        now: &Moment,
        insts: &HashMap<u32, Arc<FxInstance>>,
        buffers: &HashMap<String, Arc<Vec<f32>>>,
        out: &mut [f32],
        fx: &mut FxBuffers,
    ) {
        let n = out.len() / 2;
        let chans = self.pads.entry(pad.id.clone()).or_default();
        for g in &pad.chans {
            if !chans.contains_key(&g.id) {
                chans.insert(g.id.clone(), Chan { gain: pan_gains(g.pan, g.volume), ..Default::default() });
            }
            let c = chans.get_mut(&g.id).unwrap();
            c.inst = g.inst;
            if now.playing && now.leaving {
                for v in &mut c.voices {
                    v.cutting.get_or_insert(0);
                }
                for h in &mut c.held {
                    if h.left.is_some() {
                        h.left = Some(0);
                    }
                }
            }
            // keys whose time is up
            let Chan { held, queue, .. } = c;
            held.retain_mut(|h| match &mut h.left {
                Some(l) if *l < n as i64 => {
                    queue.push(Note { at: *l as u32, on: false, key: h.key, vel: 0.0 });
                    false
                }
                Some(l) => {
                    *l -= n as i64;
                    true
                }
                None => true,
            });
            if now.playing && !now.leaving && pad.len > 0.0 {
                for run in runs {
                    c.sequence(g, pad.len, run, now, n, buffers);
                }
            }
            c.sound(g, n, insts, out, fx, &mut self.scratch, now.tempo.beat((now.pos + n as i64) as f64));
        }
    }
}

impl Chan {
    fn strike(&mut self, buf: Option<&Arc<Vec<f32>>>, semitones: f64, vel: f32, at: usize) {
        let Some(buf) = buf.filter(|b| b.len() >= 4) else { return };
        // the same drum struck again takes over from itself
        for v in &mut self.voices {
            v.cutting.get_or_insert(at);
        }
        let rate = 2f64.powf(semitones / 12.0);
        let top = (semitones.ceil().max(0.0) as usize).min(PITCH_TOP);
        self.voices.push(Voice { buf: buf.clone(), at: 0.0, rate, top, gain: vel, wait: at, cut: 1.0, cutting: None });
    }

    /// start the notes that fall into this block
    fn sequence(&mut self, g: &PadChan, len: f64, run: &Run, now: &Moment, n: usize, buffers: &HashMap<String, Arc<Vec<f32>>>) {
        let (from, to) = (now.pos, now.pos + n as i64);
        let (a, b) = (now.tempo.frame(run.start).round() as i64, now.tempo.frame(run.start + run.len).round() as i64);
        if b <= from || a >= to {
            return;
        }
        let beat0 = now.tempo.beat(from as f64);
        let base = run.start - run.phase.rem_euclid(len);
        for &(t, d, key, vel) in &g.notes {
            if t >= len || t < 0.0 {
                continue; // outside a pattern that was made shorter
            }
            let first = ((beat0 - base - t) / len).floor() as i64;
            for k in first..=first + 1 {
                let beat = base + t + k as f64 * len;
                let s = now.tempo.frame(beat).round() as i64;
                if s < from || s >= to || s < a || s >= b {
                    continue;
                }
                let at = (s - from) as usize;
                if g.plugin {
                    // never past the end of the pattern or of the clip
                    let end = (now.tempo.frame(beat + d.min(len - t)).round() as i64).min(b);
                    if let Some(i) = self.held.iter().position(|h| h.key == key) {
                        self.held.remove(i);
                        self.queue.push(Note { at: at as u32, on: false, key, vel: 0.0 });
                    }
                    self.queue.push(Note { at: at as u32, on: true, key, vel });
                    let left = (end - s).max(32);
                    if at as i64 + left < n as i64 {
                        self.queue.push(Note { at: (at as i64 + left) as u32, on: false, key, vel: 0.0 });
                    } else {
                        self.held.push(Held { key, left: Some(at as i64 + left - n as i64) });
                    }
                } else {
                    self.strike(buffers.get(&g.buffer), ride(&g.auto_pitch, beat).map_or(key as f64 - 60.0, f64::round), vel, at);
                }
            }
        }
    }

    fn sound(&mut self, g: &PadChan, n: usize, insts: &HashMap<u32, Arc<FxInstance>>, out: &mut [f32], fx: &mut FxBuffers, tmp: &mut Vec<f32>, beat: f64) {
        let to = if g.muted {
            [0.0; 4]
        } else {
            pan_gains(ride(&g.auto_pan, beat).unwrap_or(g.pan), ride(&g.auto_volume, beat).unwrap_or(g.volume))
        };
        let from = std::mem::replace(&mut self.gain, to);
        tmp.clear();
        tmp.resize(n * 2, 0.0);
        if g.plugin {
            let Some(i) = insts.get(&g.inst) else {
                self.queue.clear(); // still loading
                self.held.clear();
                return;
            };
            // in order of time; at the same moment, let go before pressing again
            self.queue.sort_by_key(|q| (q.at, q.on));
            for q in &mut self.queue {
                q.at = q.at.min(n as u32 - 1);
            }
            if i.play(&self.queue, fx, n) {
                self.queue.clear();
                let (l, r) = (fx.out0.slice(n), fx.out1.slice(n));
                for k in 0..n {
                    tmp[k * 2] = l[k];
                    tmp[k * 2 + 1] = r[k];
                }
            } else {
                // busy (loading its settings): the notes wait for the next block
                for q in &mut self.queue {
                    q.at = 0;
                }
                if self.queue.len() > 256 {
                    self.queue.retain(|q| !q.on);
                }
            }
        } else {
            for v in &mut self.voices {
                v.mix(tmp);
            }
            self.voices.retain(|v| v.cut > 0.0 && (v.at as usize) < v.buf.len() / 2);
        }
        for k in 0..n {
            let t = k as f32 / n as f32;
            let m = |x: usize| from[x] + (to[x] - from[x]) * t;
            let (l, r) = (tmp[k * 2], tmp[k * 2 + 1]);
            out[k * 2] += l * m(0) + r * m(1);
            out[k * 2 + 1] += l * m(2) + r * m(3);
        }
    }
}

impl Voice {
    fn mix(&mut self, out: &mut [f32]) {
        let n = out.len() / 2;
        let frames = self.buf.len() / 2;
        let whole = self.rate == 1.0;
        let table = &pitch_tables()[self.top];
        for k in self.wait..n {
            if self.cutting.is_some_and(|c| k >= c) {
                self.cut -= CUT;
                if self.cut <= 0.0 {
                    self.cut = 0.0;
                    break;
                }
            }
            let i = self.at as usize;
            if i >= frames {
                break;
            }
            // recordings that end abruptly still end softly
            let end = ((frames - i) as f32 / 64.0).min(1.0);
            let g = self.gain * self.cut * end;
            let (l, r) = if whole { (self.buf[i * 2], self.buf[i * 2 + 1]) } else { read_at(&self.buf, self.at, table) };
            out[k * 2] += l * g;
            out[k * 2 + 1] += r * g;
            self.at += self.rate;
        }
        self.wait = 0;
        if self.cutting.is_some() {
            self.cutting = Some(0);
        }
    }
}
