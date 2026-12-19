//! Dynamiek en luidheid van de rip: DR (de DR14-methode van de TT DR
//! Meter, zoals in foobar2000) en EBU R128 (LUFS, loudness range, true peak).

use ebur128::{EbuR128, Mode};
use serde::Serialize;

const RATE: u32 = 44_100;
/// DR-blokken van "3 seconden": 132480 samples, zoals in de officiële
/// beschrijving van de DR Meter (en zo rekent foobar2000 ook; nagerekend
/// op een echte track: DR per kanaal en RMS komen exact overeen).
const DR_BLOCK: usize = 132_480;

/// DR van één kanaal: per blok de RMS (×√2) en de piek.
#[derive(Default)]
struct DrChannel {
    sum_sq: f64,
    peak: f64,
    n: usize,
    rms: Vec<f64>,
    peaks: Vec<f64>,
}

impl DrChannel {
    fn add(&mut self, x: f64) {
        self.sum_sq += x * x;
        self.peak = self.peak.max(x.abs());
        self.n += 1;
        if self.n == DR_BLOCK {
            self.close();
        }
    }

    fn close(&mut self) {
        if self.n > 0 {
            self.rms.push((2.0 * self.sum_sq / self.n as f64).sqrt());
            self.peaks.push(self.peak);
        }
        self.sum_sq = 0.0;
        self.peak = 0.0;
        self.n = 0;
    }

    /// DR in dB (of `None` bij stilte) en de RMS van het kanaal: het
    /// kwadratisch gemiddelde van de blok-RMS'en (het laatste, kortere blok
    /// telt als een volwaardig blok, net als in de DR Meter).
    fn finish(mut self) -> (Option<f64>, f64) {
        self.close();
        if self.rms.is_empty() {
            return (None, 0.0);
        }
        let rms_all = (self.rms.iter().map(|r| r * r).sum::<f64>() / self.rms.len() as f64).sqrt();
        let mut rms = self.rms;
        rms.sort_by(|a, b| b.total_cmp(a));
        let top = ((rms.len() as f64 * 0.2).floor() as usize).max(1);
        let rms_top = (rms[..top].iter().map(|r| r * r).sum::<f64>() / top as f64).sqrt();
        let mut peaks = self.peaks;
        peaks.sort_by(|a, b| b.total_cmp(a));
        let peak2 = if peaks.len() > 1 { peaks[1] } else { peaks[0] };
        if rms_top <= 0.0 || peak2 <= 0.0 {
            return (None, rms_all);
        }
        (Some(20.0 * (peak2 / rms_top).log10()), rms_all)
    }
}

/// Meting van één track.
#[derive(Debug, Clone, Serialize, Default)]
pub struct TrackLoudness {
    pub number: u8,
    /// DR afgerond, zoals de DR Meter hem toont (0 = niet te bepalen).
    pub dr: u32,
    pub dr_exact: f64,
    /// DR per kanaal (links, rechts), zoals de kolommen DR (FL) en DR (FR).
    pub dr_ch: [f64; 2],
    pub peak_db: f64,
    /// RMS met de sinusreferentie van de DR Meter (+3 dB): een sinus op
    /// vol niveau heeft RMS 0 dBFS. Ook per kanaal.
    pub rms_db: f64,
    pub rms_ch_db: [f64; 2],
    pub lufs: f64,
    pub lra: f64,
    pub true_peak_db: f64,
    pub seconds: f64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct DiscLoudness {
    pub tracks: Vec<TrackLoudness>,
    /// "Official DR value": gemiddelde van de tracks, afgerond.
    pub dr: u32,
    /// Gemiddelde gewogen naar tracklengte (de "unofficial improvement" van foobar2000).
    pub dr_weighted: f64,
    pub lufs: f64,
    pub lra: f64,
    pub true_peak_db: f64,
}

/// Meet één track; voer de samples (stereo, interleaved) in stukken aan.
pub struct TrackMeter {
    number: u8,
    dr: [DrChannel; 2],
    peak: f64,
    frames: u64,
    ebu: EbuR128,
}

impl TrackMeter {
    pub fn new(number: u8) -> anyhow::Result<Self> {
        Ok(Self {
            number,
            dr: Default::default(),
            peak: 0.0,
            frames: 0,
            ebu: EbuR128::new(2, RATE, Mode::I | Mode::LRA | Mode::TRUE_PEAK)?,
        })
    }

    pub fn add(&mut self, samples: &[i16]) -> anyhow::Result<()> {
        let frames = samples.len() / 2;
        for f in samples[..frames * 2].as_chunks::<2>().0 {
            for (c, &s) in f.iter().enumerate() {
                let x = f64::from(s) / 32768.0;
                self.dr[c].add(x);
                self.peak = self.peak.max(x.abs());
            }
        }
        self.frames += frames as u64;
        self.ebu.add_frames_i16(&samples[..frames * 2])?;
        Ok(())
    }

    fn finish(self) -> anyhow::Result<(TrackLoudness, EbuR128)> {
        let [l, r] = self.dr;
        let ((dl, rms_l), (dr_r, rms_r)) = (l.finish(), r.finish());
        let dr = match (dl, dr_r) {
            (Some(a), Some(b)) => (a + b) / 2.0,
            (Some(a), None) | (None, Some(a)) => a,
            (None, None) => 0.0,
        };
        let db = |x: f64| if x > 0.0 { 20.0 * x.log10() } else { f64::NEG_INFINITY };
        // Blok-RMS'en hebben de sinusreferentie (×2 onder de wortel) al.
        let rms_ch = [db(rms_l), db(rms_r)];
        let rms = ((rms_l * rms_l + rms_r * rms_r) / 2.0).sqrt();
        let tp = self.ebu.true_peak(0)?.max(self.ebu.true_peak(1)?);
        let t = TrackLoudness {
            number: self.number,
            dr: dr.round() as u32,
            dr_exact: dr,
            dr_ch: [dl.unwrap_or(0.0), dr_r.unwrap_or(0.0)],
            peak_db: db(self.peak),
            rms_db: db(rms),
            rms_ch_db: rms_ch,
            lufs: self.ebu.loudness_global()?,
            lra: self.ebu.loudness_range()?,
            true_peak_db: db(tp),
            seconds: self.frames as f64 / f64::from(RATE),
        };
        Ok((t, self.ebu))
    }
}

/// Rondt de metingen van alle tracks af tot een meting van de cd.
pub fn finish(meters: Vec<TrackMeter>) -> anyhow::Result<DiscLoudness> {
    let mut tracks = Vec::new();
    let mut states = Vec::new();
    for m in meters {
        let (t, e) = m.finish()?;
        tracks.push(t);
        states.push(e);
    }
    let with_dr: Vec<f64> = tracks.iter().filter(|t| t.dr > 0).map(|t| t.dr_exact).collect();
    let dr = if with_dr.is_empty() { 0 } else { (with_dr.iter().sum::<f64>() / with_dr.len() as f64).round() as u32 };
    let (wsum, wlen) = tracks
        .iter()
        .filter(|t| t.dr > 0)
        .fold((0.0, 0.0), |(a, b), t| (a + t.dr_exact * t.seconds, b + t.seconds));
    Ok(DiscLoudness {
        dr,
        dr_weighted: if wlen > 0.0 { wsum / wlen } else { 0.0 },
        lufs: EbuR128::loudness_global_multiple(states.iter())?,
        lra: EbuR128::loudness_range_multiple(states.iter())?,
        true_peak_db: tracks.iter().map(|t| t.true_peak_db).fold(f64::NEG_INFINITY, f64::max),
        tracks,
    })
}

fn mmss(s: f64) -> String {
    let s = s.round() as u64;
    format!("{}:{:02}", s / 60, s % 60)
}

fn num(x: f64) -> String {
    if x.is_finite() { format!("{x:.2}") } else { "-inf".into() }
}

/// Tekst voor dr.txt (zelfde opzet als de DR Meter in foobar2000).
pub fn dr_text(d: &DiscLoudness, title: &str) -> String {
    let mut s = String::new();
    s.push_str(&format!("CD-Ripper – Dynamic Range (DR14-methode)\r\n{title}\r\n\r\n"));
    let line = "------------------------------------------------------------------------------------------------\r\n";
    s.push_str("DR         Piek          RMS      Duur  Track    DR (FL)    DR (FR)       RMS (FL)       RMS (FR)\r\n");
    s.push_str(line);
    for t in &d.tracks {
        let dr = if t.dr > 0 { format!("DR{}", t.dr) } else { "–".into() };
        s.push_str(&format!(
            "{dr:<6} {:>7} dBFS {:>7} dBFS {:>6}  {:02}    {:>6} dB  {:>6} dB  {:>7} dBFS  {:>7} dBFS\r\n",
            num(t.peak_db),
            num(t.rms_db),
            mmss(t.seconds),
            t.number,
            num(t.dr_ch[0]),
            num(t.dr_ch[1]),
            num(t.rms_ch_db[0]),
            num(t.rms_ch_db[1]),
        ));
    }
    s.push_str(line);
    s.push_str(&format!("Aantal tracks:  {}\r\n", d.tracks.len()));
    s.push_str(&format!("DR van de cd:   DR{}\r\n", d.dr));
    s.push_str(&format!("Gewogen naar tracklengte: DR{} ({:.2})\r\n", d.dr_weighted.round(), d.dr_weighted));
    s.push_str("\r\nDR = verschil tussen de piek en het luidste deel van de muziek. Hoger is dynamischer;\r\nonder DR8 is meestal sterk gecomprimeerd (loudness war).\r\n");
    s
}

/// Tekst voor lufs.txt (EBU R128).
pub fn lufs_text(d: &DiscLoudness, title: &str) -> String {
    let mut s = String::new();
    s.push_str(&format!("CD-Ripper – Luidheid volgens EBU R128\r\n{title}\r\n\r\n"));
    s.push_str("Track   Luidheid (LUFS)   Loudness range (LU)   True peak (dBTP)   Duur\r\n");
    s.push_str("-------------------------------------------------------------------------\r\n");
    for t in &d.tracks {
        s.push_str(&format!(
            "{:02}      {:>15}   {:>19}   {:>16}   {:>5}\r\n",
            t.number,
            num(t.lufs),
            num(t.lra),
            num(t.true_peak_db),
            mmss(t.seconds)
        ));
    }
    s.push_str("-------------------------------------------------------------------------\r\n");
    s.push_str(&format!(
        "Hele cd {:>15}   {:>19}   {:>16}\r\n",
        num(d.lufs),
        num(d.lra),
        num(d.true_peak_db)
    ));
    s.push_str("\r\nLUFS = gemeten luidheid (integrated, met gating). Streamingdiensten spelen af rond -14 LUFS.\r\nTrue peak boven 0 dBTP kan bij omzetten naar mp3/aac vervorming geven.\r\n");
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sinus van 1 kHz, amplitude `amp`, `secs` seconden, beide kanalen.
    fn sine(amp: f64, secs: usize) -> Vec<i16> {
        (0..RATE as usize * secs)
            .flat_map(|i| {
                let v = (amp * 32767.0 * (2.0 * std::f64::consts::PI * 1000.0 * i as f64 / f64::from(RATE)).sin()) as i16;
                [v, v]
            })
            .collect()
    }

    #[test]
    fn sine_has_dr_zero_and_known_loudness() {
        // Een sinus heeft piek = RMS×√2, dus DR 0 dB volgens de DR14-formule.
        let mut m = TrackMeter::new(1).unwrap();
        m.add(&sine(0.5, 30)).unwrap();
        let d = finish(vec![m]).unwrap();
        let t = &d.tracks[0];
        assert!(t.dr_exact.abs() < 0.1, "dr {}", t.dr_exact);
        // 1 kHz sinus op -6 dBFS in beide kanalen: ongeveer -6 + 3 - 3,0 = ~ -6 LUFS (stereo telt op).
        assert!((t.lufs - (-6.0)).abs() < 0.6, "lufs {}", t.lufs);
        assert!((t.peak_db - (-6.02)).abs() < 0.05);
        // Sinusreferentie: RMS gelijk aan de piek.
        assert!((t.rms_db - t.peak_db).abs() < 0.05, "rms {}", t.rms_db);
        assert!((t.rms_ch_db[0] - t.peak_db).abs() < 0.05);
    }

    /// Echte track (ruwe 16-bit stereo) naast de uitkomst van foobar2000:
    /// `CDRIP_DR_RAW=pad cargo test -p cdrip real_track -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_track_matches_foobar() {
        let path = std::env::var("CDRIP_DR_RAW").expect("CDRIP_DR_RAW");
        let bytes = std::fs::read(path).unwrap();
        let samples: Vec<i16> = bytes.as_chunks::<2>().0.iter().map(|&b| i16::from_le_bytes(b)).collect();
        let mut m = TrackMeter::new(1).unwrap();
        m.add(&samples).unwrap();
        let d = finish(vec![m]).unwrap();
        let t = &d.tracks[0];
        println!("{:?}", t);
        // foobar2000 DR Meter 1.0.6: DR11, FL 11.87, FR 11.08, RMS -20.24 (FL -19.42, FR -21.27), piek -2.86.
        assert_eq!(t.dr, 11);
        assert!((t.dr_ch[0] - 11.87).abs() < 0.006 && (t.dr_ch[1] - 11.08).abs() < 0.006);
        assert!((t.rms_db - -20.24).abs() < 0.006);
        assert!((t.rms_ch_db[0] - -19.42).abs() < 0.006 && (t.rms_ch_db[1] - -21.27).abs() < 0.006);
        assert!((t.peak_db - -2.86).abs() < 0.006);
    }

    #[test]
    fn louder_peaks_give_higher_dr() {
        // Zacht signaal met twee korte harde pieken: DR wordt groot.
        let mut s = sine(0.05, 30);
        for k in [RATE as usize * 4, RATE as usize * 20] {
            s[2 * k] = 32000;
            s[2 * k + 1] = 32000;
        }
        let mut m = TrackMeter::new(1).unwrap();
        m.add(&s).unwrap();
        let d = finish(vec![m]).unwrap();
        assert!(d.dr >= 20, "dr {}", d.dr);
        assert!(dr_text(&d, "test").contains("DR van de cd"));
        assert!(lufs_text(&d, "test").contains("Hele cd"));
    }
}
