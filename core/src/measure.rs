//! DR (Dynamic Range, zoals de foobar2000 DR Meter / dr14_tmeter) en
//! loudness (EBU R128 / ITU-R BS.1770-4: geïntegreerde LUFS en LRA).
//!
//! Beide werken stromend op 16-bit stereo-samples (little-endian, L R).

use serde::Serialize;

const FS: f64 = 44100.0;
/// DR: blokken van 3 seconden.
const DR_BLOCK: usize = 3 * 44100;
/// Loudness: subblokken van 100 ms.
const SUB: usize = 4410;

/// Biquad (directe vorm II getransponeerd).
#[derive(Clone, Copy, Default)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 3],
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn run(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.z1;
        self.z1 = self.b[1] * x - self.a[1] * y + self.z2;
        self.z2 = self.b[2] * x - self.a[2] * y;
        y
    }
}

/// K-weighting (BS.1770-4), coëfficiënten voor 44,1 kHz berekend zoals
/// libebur128 dat doet.
fn k_weighting() -> [Biquad; 2] {
    use std::f64::consts::PI;
    let (f0, g, q) = (1681.974450955533, 3.999843853973347, 0.7071752369554196);
    let k = (PI * f0 / FS).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0],
        a: [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
        ..Default::default()
    };
    let (f0, q) = (38.13547087602444, 0.5003270373238773);
    let k = (PI * f0 / FS).tan();
    let d = 1.0 + k / q + k * k;
    let hp = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [1.0, 2.0 * (k * k - 1.0) / d, (1.0 - k / q + k * k) / d],
        ..Default::default()
    };
    [shelf, hp]
}

fn energy_to_lufs(e: f64) -> f64 {
    if e <= 0.0 {
        f64::NEG_INFINITY
    } else {
        -0.691 + 10.0 * e.log10()
    }
}

/// Meter voor één track.
pub struct Meter {
    // DR
    dr_sq: [f64; 2],
    dr_peak: [f64; 2],
    dr_n: usize,
    dr_blocks: Vec<([f64; 2], [f64; 2])>,
    peak: f64,
    sum_sq: f64,
    frames: u64,
    // Loudness
    filters: [[Biquad; 2]; 2],
    sub_sum: f64,
    sub_n: usize,
    subs: Vec<f64>,
    /// Energie van elk 400 ms-blok (75% overlap).
    pub blocks: Vec<f64>,
    /// Energie van elk 3 s-blok (stap 100 ms), voor LRA.
    pub short: Vec<f64>,
}

impl Default for Meter {
    fn default() -> Self {
        let k = k_weighting();
        Meter {
            dr_sq: [0.0; 2],
            dr_peak: [0.0; 2],
            dr_n: 0,
            dr_blocks: Vec::new(),
            peak: 0.0,
            sum_sq: 0.0,
            frames: 0,
            filters: [k, k],
            sub_sum: 0.0,
            sub_n: 0,
            subs: Vec::new(),
            blocks: Vec::new(),
            short: Vec::new(),
        }
    }
}

/// Uitslag van een track.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct TrackLevels {
    /// DR onafgerond (gemiddelde van de kanalen).
    pub dr_exact: f64,
    /// DR zoals getoond (afgerond).
    pub dr: u32,
    /// Geïntegreerde loudness in LUFS.
    pub lufs: f64,
    /// Hoogste samplewaarde in dBFS.
    pub peak_db: f64,
    /// RMS van de hele track (×√2, zoals de DR Meter), gemiddeld over de kanalen, in dB.
    pub rms_db: f64,
    /// Loudness Range van de track in LU.
    pub lra: f64,
}

impl Meter {
    /// Verwerkt bytes met hele stereo-frames (4 bytes per frame).
    pub fn update(&mut self, data: &[u8]) {
        for f in data.as_chunks::<4>().0 {
            let l = f64::from(i16::from_le_bytes([f[0], f[1]])) / 32768.0;
            let r = f64::from(i16::from_le_bytes([f[2], f[3]])) / 32768.0;
            self.frame(l, r);
        }
    }

    fn frame(&mut self, l: f64, r: f64) {
        for (c, x) in [l, r].into_iter().enumerate() {
            self.dr_sq[c] += x * x;
            self.dr_peak[c] = self.dr_peak[c].max(x.abs());
            self.peak = self.peak.max(x.abs());
            self.sum_sq += x * x;
            let [a, b] = &mut self.filters[c];
            let y = b.run(a.run(x));
            self.sub_sum += y * y;
        }
        self.frames += 1;
        self.dr_n += 1;
        if self.dr_n == DR_BLOCK {
            self.end_dr_block();
        }
        self.sub_n += 1;
        if self.sub_n == SUB {
            self.subs.push(self.sub_sum / SUB as f64);
            self.sub_sum = 0.0;
            self.sub_n = 0;
            let n = self.subs.len();
            if n >= 4 {
                self.blocks.push(self.subs[n - 4..].iter().sum::<f64>() / 4.0);
            }
            if n >= 30 {
                self.short.push(self.subs[n - 30..].iter().sum::<f64>() / 30.0);
            }
        }
    }

    fn end_dr_block(&mut self) {
        let n = self.dr_n.max(1) as f64;
        let rms = [(2.0 * self.dr_sq[0] / n).sqrt(), (2.0 * self.dr_sq[1] / n).sqrt()];
        self.dr_blocks.push((rms, self.dr_peak));
        self.dr_sq = [0.0; 2];
        self.dr_peak = [0.0; 2];
        self.dr_n = 0;
    }

    /// Rondt af. Zoals dr14_tmeter: het laatste (onvolledige) blok telt mee,
    /// ook als het leeg is; gebruikt de 20% luidste blokken en de op één na
    /// hoogste piek.
    pub fn finish(&mut self) -> TrackLevels {
        if self.dr_n > 0 {
            self.end_dr_block();
        } else {
            self.dr_blocks.push(([0.0; 2], [0.0; 2]));
        }
        let seg = self.dr_blocks.len();
        let mut dr_exact = 0.0;
        if seg >= 3 {
            let n_blk = ((seg as f64 * 0.2).floor() as usize).max(1);
            let mut sum = 0.0;
            for c in 0..2 {
                let mut rms: Vec<f64> = self.dr_blocks.iter().map(|b| b.0[c]).collect();
                let mut peaks: Vec<f64> = self.dr_blocks.iter().map(|b| b.1[c]).collect();
                rms.sort_by(f64::total_cmp);
                peaks.sort_by(f64::total_cmp);
                let top: f64 = rms[seg - n_blk..].iter().map(|r| r * r).sum::<f64>() / n_blk as f64;
                let p = peaks[seg - 2];
                if top > 0.0 && p > 0.0 {
                    sum += -20.0 * (top.sqrt() / p).log10();
                }
            }
            dr_exact = sum / 2.0;
        }
        TrackLevels {
            dr_exact,
            dr: dr_exact.round().max(0.0) as u32,
            lufs: integrated(&self.blocks),
            peak_db: if self.peak > 0.0 { 20.0 * self.peak.log10() } else { f64::NEG_INFINITY },
            rms_db: if self.sum_sq > 0.0 {
                10.0 * (2.0 * self.sum_sq / (2.0 * self.frames as f64)).log10()
            } else {
                f64::NEG_INFINITY
            },
            lra: loudness_range(&self.short),
        }
    }
}

/// Geïntegreerde loudness met absolute (-70) en relatieve (-10 LU) poort.
pub fn integrated(blocks: &[f64]) -> f64 {
    let abs_gate: Vec<f64> = blocks.iter().copied().filter(|&e| energy_to_lufs(e) > -70.0).collect();
    if abs_gate.is_empty() {
        return f64::NEG_INFINITY;
    }
    let rel = energy_to_lufs(abs_gate.iter().sum::<f64>() / abs_gate.len() as f64) - 10.0;
    let gated: Vec<f64> = abs_gate.into_iter().filter(|&e| energy_to_lufs(e) > rel).collect();
    if gated.is_empty() {
        return f64::NEG_INFINITY;
    }
    energy_to_lufs(gated.iter().sum::<f64>() / gated.len() as f64)
}

/// Loudness Range (EBU Tech 3342): 95e min 10e percentiel van de
/// kortetermijnwaarden boven -70 LUFS en boven (gemiddelde - 20 LU).
pub fn loudness_range(short: &[f64]) -> f64 {
    let abs_gate: Vec<f64> = short.iter().copied().filter(|&e| energy_to_lufs(e) > -70.0).collect();
    if abs_gate.is_empty() {
        return 0.0;
    }
    let rel = energy_to_lufs(abs_gate.iter().sum::<f64>() / abs_gate.len() as f64) - 20.0;
    let mut l: Vec<f64> = abs_gate.into_iter().map(energy_to_lufs).filter(|&v| v > rel).collect();
    if l.is_empty() {
        return 0.0;
    }
    l.sort_by(f64::total_cmp);
    let pct = |p: f64| l[((l.len() - 1) as f64 * p).round() as usize];
    pct(0.95) - pct(0.10)
}

/// Uitslag van de hele cd.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct AlbumLevels {
    /// Gemiddelde van de afgeronde track-DR's, afgerond.
    pub dr: u32,
    pub dr_exact: f64,
    pub lufs: f64,
    pub lra: f64,
    pub peak_db: f64,
}

pub fn album(tracks: &[(TrackLevels, &Meter)]) -> AlbumLevels {
    if tracks.is_empty() {
        return AlbumLevels::default();
    }
    let dr_exact = tracks.iter().map(|t| f64::from(t.0.dr)).sum::<f64>() / tracks.len() as f64;
    let blocks: Vec<f64> = tracks.iter().flat_map(|t| t.1.blocks.iter().copied()).collect();
    let short: Vec<f64> = tracks.iter().flat_map(|t| t.1.short.iter().copied()).collect();
    AlbumLevels {
        dr: dr_exact.round() as u32,
        dr_exact,
        lufs: integrated(&blocks),
        lra: loudness_range(&short),
        peak_db: tracks.iter().map(|t| t.0.peak_db).fold(f64::NEG_INFINITY, f64::max),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm(seconds: f64, f: impl Fn(usize) -> (f64, f64)) -> Vec<u8> {
        let n = (seconds * FS) as usize;
        let mut out = Vec::with_capacity(n * 4);
        for i in 0..n {
            let (l, r) = f(i);
            out.extend_from_slice(&((l * 32767.0).round() as i16).to_le_bytes());
            out.extend_from_slice(&((r * 32767.0).round() as i16).to_le_bytes());
        }
        out
    }

    #[test]
    fn ebu_sine_minus_23() {
        // EBU Tech 3341, test 1: stereo sinus 1 kHz op -23 dBFS = -23,0 LUFS.
        let a = 10f64.powf(-23.0 / 20.0);
        let data = pcm(20.0, |i| {
            let x = a * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / FS).sin();
            (x, x)
        });
        let mut m = Meter::default();
        m.update(&data);
        let t = m.finish();
        assert!((t.lufs + 23.0).abs() < 0.1, "{}", t.lufs);
    }

    #[test]
    fn ebu_lra() {
        // EBU Tech 3342, test 1: 20 s op -20 dBFS en 20 s op -30 dBFS = LRA 10 LU.
        let data = pcm(40.0, |i| {
            let a = 10f64.powf(if i < 20 * 44100 { -20.0 } else { -30.0 } / 20.0);
            let x = a * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / FS).sin();
            (x, x)
        });
        let mut m = Meter::default();
        m.update(&data);
        let t = m.finish();
        let alb = album(&[(t, &m)]);
        assert!((alb.lra - 10.0).abs() < 0.2, "{}", alb.lra);
    }

    #[test]
    fn dr_sine_is_zero_and_quiet_part_counts() {
        // Een constante sinus: RMS·√2 = piek, dus DR 0.
        let data = pcm(30.0, |i| {
            let x = 0.5 * (2.0 * std::f64::consts::PI * 440.0 * i as f64 / FS).sin();
            (x, x)
        });
        let mut m = Meter::default();
        m.update(&data);
        assert_eq!(m.finish().dr, 0);
        // 27 s zacht (0,1) met korte pieken van 1,0 in twee blokken:
        // luidste 20% blokken hebben RMS 0,1 -> DR = 20 dB.
        let data = pcm(30.0, |i| {
            let x = if i % 44100 == 0 && i < 6 * 44100 { 1.0 } else { 0.1 * if i % 2 == 0 { 1.0 } else { -1.0 } };
            (x, x)
        });
        let mut m = Meter::default();
        m.update(&data);
        let t = m.finish();
        assert!((t.dr_exact - 20.0 * (0.1f64 * 2f64.sqrt()).log10().abs()).abs() < 0.1, "{}", t.dr_exact);
    }
}
