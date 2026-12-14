//! AccurateRip: disc-ID's, v1/v2-checksums per track en het vergelijken
//! met de database (`dBAR-….bin`).

use crate::toc::Toc;

/// De drie ID's waarmee een cd in AccurateRip wordt opgezocht.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct DiscIds {
    pub audio_tracks: u8,
    pub id1: u32,
    pub id2: u32,
    pub cddb: u32,
}

fn digit_sum(mut n: u32) -> u32 {
    let mut s = 0;
    while n > 0 {
        s += n % 10;
        n /= 10;
    }
    s
}

/// freedb/CDDB-disc-ID (alle tracks, ook een datatrack).
pub fn cddb_id(toc: &Toc) -> u32 {
    let secs = |lba: i32| ((lba + 150) / 75) as u32;
    let n: u32 = toc.tracks.iter().map(|t| digit_sum(secs(t.start_lba))).sum();
    let t = secs(toc.leadout_lba) - secs(toc.tracks[0].start_lba);
    ((n % 0xFF) << 24) | (t << 8) | toc.tracks.len() as u32
}

/// AccurateRip-ID's zoals CUETools/EAC die berekenen.
pub fn disc_ids(toc: &Toc) -> DiscIds {
    let (mut id1, mut id2, mut num) = (0u32, 0u32, 0u32);
    for t in toc.audio_tracks() {
        num += 1;
        let start = t.start_lba.max(0) as u32;
        id1 = id1.wrapping_add(start);
        id2 = id2.wrapping_add(start.max(1).wrapping_mul(num));
    }
    let leadout = toc.leadout_lba.max(0) as u32;
    num += 1;
    id1 = id1.wrapping_add(leadout);
    id2 = id2.wrapping_add(leadout.max(1).wrapping_mul(num));
    DiscIds { audio_tracks: (num - 1) as u8, id1, id2, cddb: cddb_id(toc) }
}

impl DiscIds {
    pub fn url(&self) -> String {
        format!(
            "http://www.accuraterip.com/accuraterip/{:x}/{:x}/{:x}/dBAR-{:03}-{:08x}-{:08x}-{:08x}.bin",
            self.id1 & 0xF,
            (self.id1 >> 4) & 0xF,
            (self.id1 >> 8) & 0xF,
            self.audio_tracks,
            self.id1,
            self.id2,
            self.cddb
        )
    }

    /// Korte vorm voor in de log, zoals CUETools hem toont.
    pub fn short(&self) -> String {
        format!("{:03}-{:08x}-{:08x}-{:08x}", self.audio_tracks, self.id1, self.id2, self.cddb)
    }
}

/// Eén persing in de database: per track (betrouwbaarheid, CRC).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pressing {
    pub tracks: Vec<(u8, u32)>,
}

/// Leest een `dBAR-….bin`-bestand (een of meer persingen achter elkaar).
pub fn parse_bin(data: &[u8], ids: &DiscIds) -> Vec<Pressing> {
    let mut out = Vec::new();
    let mut p = 0;
    while p + 13 <= data.len() {
        let n = data[p] as usize;
        let rd = |o: usize| u32::from_le_bytes([data[o], data[o + 1], data[o + 2], data[o + 3]]);
        let (id1, id2, cddb) = (rd(p + 1), rd(p + 5), rd(p + 9));
        p += 13;
        if p + n * 9 > data.len() {
            break;
        }
        let tracks = (0..n).map(|i| (data[p + i * 9], rd(p + i * 9 + 1))).collect();
        p += n * 9;
        if n == ids.audio_tracks as usize && id1 == ids.id1 && id2 == ids.id2 && cddb == ids.cddb {
            out.push(Pressing { tracks });
        }
    }
    out
}

/// AccurateRip v1- en v2-checksum van één track.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize)]
pub struct TrackCrc {
    pub v1: u32,
    pub v2: u32,
}

/// Berekent de checksums van een track. `samples` zijn 32-bit stereo-samples
/// (links in de lage 16 bits). De eerste track slaat de eerste 2939
/// samples over (telt vanaf vermenigvuldiger 2940), de laatste track de
/// laatste 2940 samples; gevalideerd tegen EAC en CUETools.
pub struct TrackCrcCalc {
    pos: u32,
    first_mult: u32,
    last_mult: u32,
    v1: u32,
    v2: u32,
}

pub const SKIP_FIRST: u32 = 5 * 588 - 1;
pub const SKIP_LAST: u32 = 5 * 588;

impl TrackCrcCalc {
    pub fn new(total_samples: u32, is_first: bool, is_last: bool) -> Self {
        Self {
            pos: 0,
            first_mult: if is_first { SKIP_FIRST + 1 } else { 1 },
            last_mult: if is_last { total_samples.saturating_sub(SKIP_LAST) } else { total_samples },
            v1: 0,
            v2: 0,
        }
    }

    /// Voeg little-endian 16-bit stereo PCM toe (lengte veelvoud van 4).
    pub fn update(&mut self, pcm: &[u8]) {
        for s in pcm.chunks_exact(4) {
            self.pos += 1;
            let mult = self.pos;
            if mult >= self.first_mult && mult <= self.last_mult {
                let sample = u32::from_le_bytes([s[0], s[1], s[2], s[3]]);
                self.v1 = self.v1.wrapping_add(sample.wrapping_mul(mult));
                let prod = u64::from(sample) * u64::from(mult);
                self.v2 = self.v2.wrapping_add((prod >> 32) as u32).wrapping_add(prod as u32);
            }
        }
    }

    pub fn finish(&self) -> TrackCrc {
        TrackCrc { v1: self.v1, v2: self.v2 }
    }
}

/// Uitslag van één track.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct TrackVerdict {
    /// Som van de betrouwbaarheid van persingen die overeenkomen.
    pub confidence: u32,
    /// Som van de betrouwbaarheid van alle persingen voor deze track.
    pub total: u32,
    /// "v2", "v1" of leeg als niets overeenkomt.
    pub matched: String,
}

impl TrackVerdict {
    pub fn accurate(&self) -> bool {
        self.confidence > 0
    }
}

pub fn verify(pressings: &[Pressing], crcs: &[TrackCrc]) -> Vec<TrackVerdict> {
    crcs.iter()
        .enumerate()
        .map(|(i, c)| {
            let mut v = TrackVerdict::default();
            for p in pressings {
                let Some(&(conf, crc)) = p.tracks.get(i) else { continue };
                v.total += u32::from(conf);
                if crc == c.v2 && crc != 0 {
                    v.confidence += u32::from(conf);
                    v.matched = "v2".into();
                } else if crc == c.v1 && crc != 0 {
                    v.confidence += u32::from(conf);
                    if v.matched.is_empty() {
                        v.matched = "v1".into();
                    }
                }
            }
            v
        })
        .collect()
}

/// Haalt de AccurateRip-gegevens op. `Ok(None)` = cd staat niet in de database.
pub fn fetch(ids: &DiscIds) -> anyhow::Result<Option<Vec<Pressing>>> {
    let resp = ureq::get(&ids.url()).timeout(std::time::Duration::from_secs(20)).call();
    match resp {
        Ok(r) => {
            let mut data = Vec::new();
            std::io::Read::read_to_end(&mut r.into_reader().take(1 << 20), &mut data)?;
            Ok(Some(parse_bin(&data, ids)))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(e) => Err(anyhow::anyhow!("AccurateRip niet bereikbaar: {e}")),
    }
}

use std::io::Read as _;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::toc::TocTrack;

    fn tr(n: u8, lba: i32, audio: bool) -> TocTrack {
        TocTrack { number: n, start_lba: lba, is_audio: audio, ..Default::default() }
    }

    #[test]
    fn ids_simple_disc() {
        let toc = Toc { tracks: vec![tr(1, 0, true), tr(2, 1000, true)], leadout_lba: 3000 };
        let ids = disc_ids(&toc);
        assert_eq!(ids.audio_tracks, 2);
        assert_eq!(ids.id1, 4000);
        assert_eq!(ids.id2, 1 + 2000 + 9000);
        // CDDB: secs 2, 15 -> digitsum 2 + 6 = 8; lengte 42 - 2 = 40.
        assert_eq!(ids.cddb, (8 << 24) | (40 << 8) | 2);
        assert!(ids.url().ends_with("/0/a/f/dBAR-002-00000fa0-00002af9-08002802.bin"));
    }

    #[test]
    fn crc_skips_edges() {
        // Eén track die zowel eerste als laatste is: alleen samples
        // 2940..=total-2940 tellen mee.
        let total = 3 * 2940u32;
        let mut calc = TrackCrcCalc::new(total, true, true);
        let mut pcm = Vec::new();
        for _ in 0..total {
            pcm.extend_from_slice(&1u32.to_le_bytes());
        }
        calc.update(&pcm);
        let expect: u32 = (2940..=total - 2940).sum();
        assert_eq!(calc.finish().v1, expect);
        assert_eq!(calc.finish().v2, expect);
    }

    #[test]
    fn parse_and_verify() {
        let ids = DiscIds { audio_tracks: 2, id1: 1, id2: 2, cddb: 3 };
        let mut bin = vec![2u8];
        for v in [1u32, 2, 3] {
            bin.extend_from_slice(&v.to_le_bytes());
        }
        for (conf, crc) in [(5u8, 0xAAAA_u32), (5, 0xBBBB)] {
            bin.push(conf);
            bin.extend_from_slice(&crc.to_le_bytes());
            bin.extend_from_slice(&0u32.to_le_bytes());
        }
        let p = parse_bin(&bin, &ids);
        assert_eq!(p.len(), 1);
        let v = verify(&p, &[TrackCrc { v1: 0xAAAA, v2: 1 }, TrackCrc { v1: 7, v2: 8 }]);
        assert!(v[0].accurate());
        assert_eq!(v[0].matched, "v1");
        assert!(!v[1].accurate());
        assert_eq!(v[1].total, 5);
    }
}
