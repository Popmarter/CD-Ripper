//! Table of contents van een audio-cd en het bereik dat we rippen.

/// Aantal stereo-samples (16 bit, 2 kanalen) per CD-DA-sector.
pub const SAMPLES_PER_SECTOR: i64 = 588;
/// Bytes per CD-DA-sector (588 samples x 4 bytes).
pub const BYTES_PER_SECTOR: usize = 2352;
/// Sectoren per seconde.
pub const SECTORS_PER_SECOND: i64 = 75;
/// Gat tussen sessies op een multisessie- (Enhanced/CD-Extra) cd.
pub const SESSION_GAP_SECTORS: i32 = 11_400;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TocTrack {
    pub number: u8,
    /// Startsector (LBA, waarbij track 1 normaal op 0 begint).
    pub start_lba: i32,
    pub is_audio: bool,
    /// Control-bit 0: audio met pre-emphasis (cue: FLAGS PRE).
    pub pre_emphasis: bool,
    /// Control-bit 1: digitale kopie toegestaan (cue: FLAGS DCP).
    pub copy_permitted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Toc {
    pub tracks: Vec<TocTrack>,
    /// Eerste sector na de laatste track (lead-out).
    pub leadout_lba: i32,
}

/// Het doorlopende stuk van de cd dat als één bestand gerript wordt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RipRange {
    /// Eerste sector (inclusief).
    pub start_lba: i32,
    /// Laatste sector (exclusief): einde van de audiosessie.
    pub end_lba: i32,
}

impl RipRange {
    pub fn sectors(&self) -> i64 {
        i64::from(self.end_lba - self.start_lba)
    }
    pub fn samples(&self) -> i64 {
        self.sectors() * SAMPLES_PER_SECTOR
    }
}

impl Toc {
    pub fn audio_tracks(&self) -> impl Iterator<Item = &TocTrack> {
        self.tracks.iter().filter(|t| t.is_audio)
    }

    /// Bereik van de hele audiosessie: vanaf LBA 0 (zodat een eventuele
    /// verborgen track vóór track 1 meekomt) tot het einde van de laatste
    /// audiotrack. Bij een Enhanced CD (datatrack ná de audio) eindigt de
    /// audiosessie 11400 sectoren vóór de datatrack.
    pub fn rip_range(&self) -> anyhow::Result<RipRange> {
        let first_audio_idx = self
            .tracks
            .iter()
            .position(|t| t.is_audio)
            .ok_or_else(|| anyhow::anyhow!("geen audiotracks op deze cd"))?;
        let mut last_audio_idx = first_audio_idx;
        while last_audio_idx + 1 < self.tracks.len() && self.tracks[last_audio_idx + 1].is_audio {
            last_audio_idx += 1;
        }
        let start_lba = if first_audio_idx == 0 {
            0.min(self.tracks[0].start_lba)
        } else {
            self.tracks[first_audio_idx].start_lba
        };
        let end_lba = match self.tracks.get(last_audio_idx + 1) {
            Some(data) => data.start_lba - SESSION_GAP_SECTORS,
            None => self.leadout_lba,
        };
        anyhow::ensure!(end_lba > start_lba, "ongeldige TOC: audio-einde vóór begin");
        Ok(RipRange { start_lba, end_lba })
    }

    /// Einde (exclusief) van een track binnen het rip-bereik.
    pub fn track_end(&self, idx: usize, range: &RipRange) -> i32 {
        match self.tracks.get(idx + 1) {
            Some(next) if next.is_audio => next.start_lba,
            _ => range.end_lba,
        }
    }
}

/// Zet een aantal sectoren om naar mm:ss:ff (zoals in cue-sheets).
pub fn msf(sectors: i64) -> String {
    let f = sectors % SECTORS_PER_SECOND;
    let s = (sectors / SECTORS_PER_SECOND) % 60;
    let m = sectors / SECTORS_PER_SECOND / 60;
    format!("{m:02}:{s:02}:{f:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(number: u8, start_lba: i32, is_audio: bool) -> TocTrack {
        TocTrack { number, start_lba, is_audio, ..Default::default() }
    }

    #[test]
    fn plain_audio_cd() {
        let toc = Toc { tracks: vec![t(1, 0, true), t(2, 15000, true)], leadout_lba: 30000 };
        assert_eq!(toc.rip_range().unwrap(), RipRange { start_lba: 0, end_lba: 30000 });
    }

    #[test]
    fn hidden_track_before_track_one_is_included() {
        let toc = Toc { tracks: vec![t(1, 3000, true)], leadout_lba: 30000 };
        assert_eq!(toc.rip_range().unwrap().start_lba, 0);
    }

    #[test]
    fn enhanced_cd_stops_before_data_session() {
        let toc = Toc {
            tracks: vec![t(1, 0, true), t(2, 10000, true), t(3, 50000, false)],
            leadout_lba: 60000,
        };
        assert_eq!(toc.rip_range().unwrap().end_lba, 50000 - 11400);
    }

    #[test]
    fn msf_format() {
        assert_eq!(msf(0), "00:00:00");
        assert_eq!(msf(75 * 61 + 3), "01:01:03");
    }
}
