// ===== Sample-rate conversion =====
// Raku mixes at 44.1 kHz; most devices run at 48 kHz. Letting Windows convert
// means overshoots that wake its limiter, so it is done here: windowed-sinc,
// 32 taps, flat to ~20 kHz, artefacts below hearing.

const TAPS: usize = 32;
const PHASES: usize = 512;

pub struct Resampler {
    step: f64, // input samples per output sample
    table: Vec<[f32; TAPS]>,
    hist: Vec<f32>, // interleaved stereo input not yet used up
    at: f64,        // read position inside hist, in samples
    chunk: Vec<f32>,
}

impl Resampler {
    pub fn new(from: f64, to: f64) -> Self {
        let step = from / to;
        // when going down in rate, everything above the new limit must go
        let cut = (1.0 / step).min(1.0) * 0.96;
        Resampler { step, table: kernel(cut), hist: vec![0.0; TAPS * 2], at: 0.0, chunk: vec![0.0; 512] }
    }

    /// how far behind the input the output is, in input samples
    pub fn delay(&self) -> f64 {
        if self.step == 1.0 { 0.0 } else { self.hist.len() as f64 / 2.0 - self.at - TAPS as f64 / 2.0 }
    }

    /// `make` renders the next stretch of 44.1 kHz stereo sound
    pub fn fill(&mut self, out: &mut [f32], mut make: impl FnMut(&mut [f32])) {
        if self.step == 1.0 {
            make(out);
            return;
        }
        for o in out.chunks_exact_mut(2) {
            let mut i = self.at as usize;
            while (i + TAPS) * 2 > self.hist.len() {
                // drop what is behind us, then append a fresh stretch
                self.hist.drain(..i * 2);
                self.at -= i as f64;
                i = 0;
                make(&mut self.chunk);
                self.hist.extend_from_slice(&self.chunk);
            }
            let f = (self.at - i as f64) * PHASES as f64;
            let p = f as usize;
            let mixf = (f - p as f64) as f32;
            let (a, b) = (&self.table[p], &self.table[p + 1]);
            let h = &self.hist[i * 2..(i + TAPS) * 2];
            let (mut l, mut r) = (0f32, 0f32);
            for k in 0..TAPS {
                let c = a[k] + (b[k] - a[k]) * mixf;
                l += h[k * 2] * c;
                r += h[k * 2 + 1] * c;
            }
            o[0] = l;
            o[1] = r;
            self.at += self.step;
        }
    }
}

/// one row of weights for every place between two samples; `cut`: 1 = keep everything
fn kernel(cut: f64) -> Vec<[f32; TAPS]> {
    let half = TAPS as f64 / 2.0;
    (0..=PHASES).map(|p| {
        let frac = p as f64 / PHASES as f64;
        let mut row = [0f64; TAPS];
        for (k, r) in row.iter_mut().enumerate() {
            let x = k as f64 - (half - 1.0) - frac;
            let sinc = if x.abs() < 1e-9 { 1.0 } else { let a = std::f64::consts::PI * x * cut; a.sin() / a };
            *r = sinc * kaiser(x / half);
        }
        let sum: f64 = row.iter().sum();
        let mut out = [0f32; TAPS];
        for (o, r) in out.iter_mut().zip(row) { *o = (r / sum) as f32; }
        out
    }).collect()
}

/// Reads a sound faster or slower than it was recorded: a drum at another pitch.
/// One set of weights for every semitone up, as less and less of the top fits.
pub const PITCH_TOP: usize = 24;
static PITCHED: std::sync::OnceLock<Vec<Vec<[f32; TAPS]>>> = std::sync::OnceLock::new();
/// (made when the engine starts, not while it plays)
pub fn pitch_tables() -> &'static [Vec<[f32; TAPS]>] {
    PITCHED.get_or_init(|| (0..=PITCH_TOP).map(|s| kernel(2f64.powf(-(s as f64) / 12.0) * 0.96)).collect())
}
/// the sound at a place between two samples (interleaved stereo; silence outside it)
#[inline]
pub fn read_at(buf: &[f32], at: f64, table: &[[f32; TAPS]]) -> (f32, f32) {
    let i = at as usize;
    let f = (at - i as f64) * PHASES as f64;
    let p = f as usize;
    let mixf = (f - p as f64) as f32;
    let (a, b) = (&table[p], &table[p + 1]);
    let first = i as isize - (TAPS as isize / 2 - 1);
    let (mut l, mut r) = (0f32, 0f32);
    let lo = (-first).max(0) as usize;
    let hi = ((buf.len() / 2) as isize - first).clamp(0, TAPS as isize) as usize;
    for k in lo..hi {
        let c = a[k] + (b[k] - a[k]) * mixf;
        let x = (first + k as isize) as usize * 2;
        l += buf[x] * c;
        r += buf[x + 1] * c;
    }
    (l, r)
}

fn kaiser(x: f64) -> f64 {
    if x.abs() >= 1.0 { return 0.0; }
    let i0 = |v: f64| {
        let (mut s, mut t) = (1.0, 1.0);
        for k in 1..25 { t *= (v / (2.0 * k as f64)).powi(2); s += t; }
        s
    };
    const BETA: f64 = 8.0;
    i0(BETA * (1.0 - x * x).sqrt()) / i0(BETA)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clean_pitch() {
        // a steady tone, some semitones up or down, is still just one tone
        for (hz, semi) in [(1000.0, 5i32), (5000.0, 3), (9000.0, -7), (12000.0, -12), (6000.0, 12), (500.0, 24)] {
            let buf: Vec<f32> = (0..40000).flat_map(|i| { let v = (std::f64::consts::TAU * hz / 44100.0 * i as f64).sin() as f32; [v, v] }).collect();
            let rate = 2f64.powf(semi as f64 / 12.0);
            let t = &pitch_tables()[semi.max(0) as usize];
            let s: Vec<f64> = (0..8000).map(|k| read_at(&buf, 500.0 + k as f64 * rate, t).0 as f64).collect();
            let w = std::f64::consts::TAU * hz * rate / 44100.0;
            let (mut a, mut b) = (0.0, 0.0);
            for (i, v) in s.iter().enumerate() { a += v * (w * i as f64).sin(); b += v * (w * i as f64).cos(); }
            let k = 2.0 / s.len() as f64;
            let e: f64 = s.iter().enumerate().map(|(i, v)| (v - a * k * (w * i as f64).sin() - b * k * (w * i as f64).cos()).powi(2)).sum::<f64>() / s.len() as f64;
            let lin: f64 = (0..8000).map(|k| { let at = 500.0 + k as f64 * rate; let i = at as usize; let v = buf[i * 2] as f64 + (buf[i * 2 + 2] - buf[i * 2]) as f64 * (at - i as f64); let x = (std::f64::consts::TAU * hz / 44100.0 * at).sin(); (v - x).powi(2) }).sum::<f64>() / 8000.0;
            println!("{hz} Hz {semi:+}: level {:.3}, dirt {:.0} dB (before {:.0} dB)", (a * a + b * b).sqrt() * k, 10.0 * (e / 0.5).log10(), 10.0 * (lin / 0.5).log10());
            assert!(e / 0.5 < 1e-6);
        }
        // above what fits: gone, instead of coming back as a wrong tone
        let buf: Vec<f32> = (0..40000).flat_map(|i| { let v = (std::f64::consts::TAU * 15000.0 / 44100.0 * i as f64).sin() as f32; [v, v] }).collect();
        let p: f64 = (0..8000).map(|k| (read_at(&buf, 500.0 + k as f64 * 2.0, &pitch_tables()[12]).0 as f64).powi(2)).sum::<f64>() / 8000.0;
        println!("15 kHz +12: {:.0} dB", 10.0 * (p / 0.5).log10());
        assert!(p < 1e-4);
    }
    #[test]
    fn clean_sine() {
        for hz in [440.0, 5000.0, 15000.0] {
            let mut r = Resampler::new(44100.0, 48000.0);
            let mut n = 0f64;
            let mut out = vec![0f32; 48000 * 2];
            for c in out.chunks_mut(960) {
                r.fill(c, |b| for f in b.chunks_exact_mut(2) {
                    let v = (n / 44100.0 * hz * std::f64::consts::TAU).sin() as f32 * 0.5;
                    f[0] = v; f[1] = v; n += 1.0;
                });
            }
            // remove the best-fitting sine; what is left is the error
            let s: Vec<f64> = out.chunks(2).skip(2000).map(|x| x[0] as f64).collect();
            let w = hz / 48000.0 * std::f64::consts::TAU;
            let (mut a, mut b) = (0.0, 0.0);
            for (i, v) in s.iter().enumerate() { a += v * (w * i as f64).sin(); b += v * (w * i as f64).cos(); }
            let k = 2.0 / s.len() as f64;
            let e: f64 = s.iter().enumerate().map(|(i, v)| (v - a * k * (w * i as f64).sin() - b * k * (w * i as f64).cos()).powi(2)).sum::<f64>() / s.len() as f64;
            let db = 10.0 * (e / 0.125).log10();
            println!("{hz} Hz: error {db:.1} dB, level {:.4}", ((a * k).powi(2) + (b * k).powi(2)).sqrt());
            assert!(db < -65.0);
        }
    }
}
