//! Where every beat of the song is, in samples. The tempo can be automated:
//! then it glides in straight lines from point to point (over beats), and both
//! directions are exact formulas, so nothing drifts. (tempo.js does the same.)
use crate::engine::Curve;
use crate::plug::SRATE;

#[derive(Clone, Copy)]
struct Part {
    beat: f64,
    frame: f64,
    bpm: f64,
    slope: f64, // bpm per beat
}

#[derive(Clone)]
pub struct Tempo {
    parts: Vec<Part>,
}
impl Tempo {
    pub fn new(bpm: f64, curve: &Curve) -> Self {
        let sane = |b: f64| if b.is_finite() { b.clamp(10.0, 1000.0) } else { 120.0 };
        let mut parts = vec![Part { beat: 0.0, frame: 0.0, bpm: sane(curve.first().map_or(bpm, |p| p.1)), slope: 0.0 }];
        for (i, &(beat, v)) in curve.iter().enumerate() {
            let last = parts[parts.len() - 1];
            let (v, beat) = (sane(v), beat.max(last.beat));
            let to = curve.get(i + 1).map(|q| (q.0, sane(q.1)));
            let slope = to.map_or(0.0, |(b, w)| if b - beat > 1e-9 { (w - v) / (b - beat) } else { 0.0 });
            parts.push(Part { beat, frame: last.frame_at(beat), bpm: v, slope });
        }
        Tempo { parts }
    }
    pub fn frame(&self, beat: f64) -> f64 {
        let i = self.parts.partition_point(|p| p.beat <= beat).max(1);
        self.parts[i - 1].frame_at(beat)
    }
    pub fn beat(&self, frame: f64) -> f64 {
        let i = self.parts.partition_point(|p| p.frame <= frame).max(1);
        let p = &self.parts[i - 1];
        let d = frame - p.frame;
        p.beat + if p.slope.abs() < 1e-9 { d / p.fpb() } else { p.bpm / p.slope * (p.slope * d / (60.0 * SRATE)).exp_m1() }
    }
    pub fn bpm(&self, beat: f64) -> f64 {
        let i = self.parts.partition_point(|p| p.beat <= beat).max(1);
        let p = &self.parts[i - 1];
        p.bpm + p.slope * (beat - p.beat)
    }
}
impl Part {
    fn fpb(&self) -> f64 {
        SRATE * (60.0 / self.bpm) // samples per beat
    }
    fn frame_at(&self, beat: f64) -> f64 {
        let d = beat - self.beat;
        self.frame + if self.slope.abs() < 1e-9 { d * self.fpb() } else { 60.0 * SRATE / self.slope * (self.slope * d / self.bpm).ln_1p() }
    }
}
