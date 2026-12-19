//! Gesimuleerd cd-station voor tests: deterministische audio, een instelbare
//! lees-offset en sectoren die (tijdelijk) foute data geven.

use super::CdDrive;
use crate::toc::{Toc, BYTES_PER_SECTOR, SAMPLES_PER_SECTOR};
use std::collections::HashMap;

pub struct SimDrive {
    pub toc: Toc,
    /// Lees-offset-correctie die bij dit "station" hoort (zoals in de
    /// AccurateRip-drivelijst): het station levert op positie p de sample
    /// die eigenlijk op p - correctie staat.
    pub read_offset: i64,
    /// Sector -> aantal keren dat hij nog foute data geeft.
    pub flaky: HashMap<i32, u32>,
    /// Sectoren die bij elke lezing andere data geven.
    pub unstable: Vec<i32>,
    pub reads: u64,
    /// Track -> eerste sector van zijn pauze (index 00) vóór de TOC-start.
    pub pregaps: HashMap<u8, i32>,
    pub mcn: Option<String>,
    pub isrcs: HashMap<u8, String>,
    /// Vertraging per leesopdracht (demo).
    pub delay: std::time::Duration,
    /// Sectoren waarop het station elke leesopdracht weigert ("Onjuiste functie").
    pub refuse: Vec<i32>,
}

impl SimDrive {
    pub fn new(toc: Toc, read_offset: i64) -> Self {
        Self {
            toc,
            read_offset,
            flaky: HashMap::new(),
            unstable: Vec::new(),
            reads: 0,
            pregaps: HashMap::new(),
            mcn: None,
            isrcs: HashMap::new(),
            delay: std::time::Duration::ZERO,
            refuse: Vec::new(),
        }
    }

    /// Een kleine demo-cd voor het testen van de app zonder station.
    pub fn demo() -> Self {
        use crate::toc::TocTrack;
        let t = |number, start_lba| TocTrack { number, start_lba, is_audio: true, ..Default::default() };
        let mut d = Self::new(Toc { tracks: vec![t(1, 0), t(2, 1500), t(3, 2700)], leadout_lba: 4200 }, 6);
        d.pregaps.insert(3, 2550);
        d.mcn = Some("5099746339029".into());
        d.delay = std::time::Duration::from_millis(2);
        d
    }

    /// De "echte" sample (links/rechts als twee i16) op absolute positie.
    pub fn true_sample(&self, pos: i64) -> [i16; 2] {
        let end = i64::from(self.toc.leadout_lba) * SAMPLES_PER_SECTOR;
        if pos < 0 || pos >= end {
            return [0, 0];
        }
        let l = (pos.wrapping_mul(2_654_435_761) >> 7) as i16;
        let r = (pos.wrapping_mul(40_503) ^ 0x5A5A) as i16;
        [l, r]
    }
}

impl CdDrive for SimDrive {
    fn description(&self) -> String {
        "Simulated drive".into()
    }

    fn known_offset(&self) -> Option<i64> {
        Some(self.read_offset)
    }

    fn read_mcn(&mut self) -> anyhow::Result<Option<String>> {
        Ok(self.mcn.clone())
    }

    fn read_isrc(&mut self, track: u8) -> anyhow::Result<Option<String>> {
        Ok(self.isrcs.get(&track).cloned())
    }

    fn read_q(&mut self, lba: i32) -> anyhow::Result<Option<super::subq::QFrame>> {
        let mut track = self.toc.tracks[0].number;
        let mut index = if lba < self.toc.tracks[0].start_lba { 0 } else { 1 };
        for t in &self.toc.tracks {
            if lba >= t.start_lba {
                (track, index) = (t.number, 1);
            } else if self.pregaps.get(&t.number).is_some_and(|&p| lba >= p) {
                (track, index) = (t.number, 0);
                break;
            }
        }
        if lba >= self.toc.leadout_lba {
            track = 0xAA;
        }
        Ok(super::subq::parse_q(&super::subq::make_q(track, index)))
    }

    fn read_toc(&mut self) -> anyhow::Result<Toc> {
        Ok(self.toc.clone())
    }

    fn read_audio(&mut self, lba: i32, count: u32, buf: &mut [u8]) -> anyhow::Result<()> {
        self.reads += 1;
        if self.refuse.iter().any(|&r| r >= lba && r < lba + count as i32) {
            anyhow::bail!("lezen van sector {lba} (+{count}) mislukt: Onjuiste functie (gesimuleerd)");
        }
        if !self.delay.is_zero() {
            std::thread::sleep(self.delay);
        }
        for s in 0..count as i32 {
            let sector = lba + s;
            let out = &mut buf[s as usize * BYTES_PER_SECTOR..(s as usize + 1) * BYTES_PER_SECTOR];
            for i in 0..SAMPLES_PER_SECTOR {
                let pos = i64::from(sector) * SAMPLES_PER_SECTOR + i - self.read_offset;
                let [l, r] = self.true_sample(pos);
                let o = i as usize * 4;
                out[o..o + 2].copy_from_slice(&l.to_le_bytes());
                out[o + 2..o + 4].copy_from_slice(&r.to_le_bytes());
            }
            let corrupt = match self.flaky.get_mut(&sector) {
                Some(n) if *n > 0 => {
                    *n -= 1;
                    true
                }
                _ => self.unstable.contains(&sector),
            };
            if corrupt {
                let noise = (self.reads as u8).wrapping_mul(37) | 1;
                out[100] ^= noise;
                out[2000] ^= noise.rotate_left(3);
            }
        }
        Ok(())
    }
}
