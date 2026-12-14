//! CUETools DB (CTDB): checksums berekenen en vergelijken met de database
//! (alleen controleren, niets herstellen of insturen).
//!
//! Zoals CUETools: het audiogedeelte loopt van het begin van track 1 tot
//! het einde van de laatste audiotrack. De eerste 10 sectoren (5880
//! samples) en de laatste 5880 + (lengte mod 5880) samples tellen niet mee
//! in de CRC van de hele cd, en evenmin in de CRC van de eerste en laatste
//! track. Tracks daartussen tellen volledig mee.

use crate::toc::{Toc, SAMPLES_PER_SECTOR};
use serde::Serialize;

/// Halve "stride" van CTDB: 10 sectoren.
pub const STRIDE_SAMPLES: u64 = 10 * SAMPLES_PER_SECTOR as u64;

/// TOC zoals CUETools hem schrijft: starts (datatracks met '-') en lengte.
pub fn toc_string(toc: &Toc) -> String {
    let mut s = String::new();
    for t in &toc.tracks {
        if !t.is_audio {
            s.push('-');
        }
        s.push_str(&format!("{}:", t.start_lba));
    }
    s.push_str(&toc.leadout_lba.to_string());
    s
}

/// Berekent de CTDB-CRC's tijdens het wegschrijven van de tracks.
pub struct CtdbCalc {
    pos: u64,
    begin: u64,
    end: u64,
    disc: crc32fast::Hasher,
    track: crc32fast::Hasher,
    tracks: Vec<u32>,
}

impl CtdbCalc {
    /// `total_samples`: samples van het begin van track 1 tot het einde.
    pub fn new(total_samples: u64) -> Self {
        let tail = STRIDE_SAMPLES + total_samples % STRIDE_SAMPLES;
        Self {
            pos: 0,
            begin: STRIDE_SAMPLES,
            end: total_samples.saturating_sub(tail),
            disc: crc32fast::Hasher::new(),
            track: crc32fast::Hasher::new(),
            tracks: Vec::new(),
        }
    }

    /// PCM in volgorde (hele samples, 4 bytes per sample).
    pub fn update(&mut self, pcm: &[u8]) {
        let n = pcm.len() as u64 / 4;
        let from = self.begin.clamp(self.pos, self.pos + n) - self.pos;
        let to = self.end.clamp(self.pos, self.pos + n) - self.pos;
        if to > from {
            let part = &pcm[from as usize * 4..to as usize * 4];
            self.disc.update(part);
            self.track.update(part);
        }
        self.pos += n;
    }

    /// Sluit de huidige track af.
    pub fn end_track(&mut self) {
        let h = std::mem::replace(&mut self.track, crc32fast::Hasher::new());
        self.tracks.push(h.finalize());
    }

    pub fn finish(self) -> (u32, Vec<u32>) {
        (self.disc.finalize(), self.tracks)
    }
}

/// Eén inzending in de database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub confidence: u32,
    pub crc32: u32,
    pub toc: String,
    pub track_crcs: Vec<u32>,
}

fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let key = format!(" {name}=\"");
    let start = tag.find(&key)? + key.len();
    let len = tag[start..].find('"')?;
    Some(&tag[start..start + len])
}

fn hex(s: &str) -> Option<u32> {
    u32::from_str_radix(s.trim().trim_start_matches("0x"), 16).ok()
}

/// Leest de `<entry …>`-regels uit het XML-antwoord van lookup2.php.
pub fn parse_response(xml: &str) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(p) = rest.find("<entry ") {
        let tail = &rest[p..];
        let end = tail.find('>').unwrap_or(tail.len());
        let tag = &tail[..end];
        rest = &tail[end..];
        let (Some(conf), Some(crc), Some(toc)) = (attr(tag, "confidence"), attr(tag, "crc32"), attr(tag, "toc")) else {
            continue;
        };
        let (Ok(confidence), Some(crc32)) = (conf.parse(), hex(crc)) else { continue };
        let track_crcs = attr(tag, "trackcrcs").map(|t| t.split_whitespace().filter_map(hex).collect()).unwrap_or_default();
        out.push(Entry { confidence, crc32, toc: toc.trim().to_string(), track_crcs });
    }
    out
}

/// Uitslag per track.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TrackVerdict {
    /// Betrouwbaarheid van de inzendingen die overeenkomen.
    pub confidence: u32,
    /// Totaal aantal inzendingen met deze TOC.
    pub total: u32,
}

impl TrackVerdict {
    pub fn accurate(&self) -> bool {
        self.confidence > 0
    }
}

/// Vergelijkt onze CRC's met de inzendingen die exact dezelfde TOC hebben.
pub fn verify(entries: &[Entry], toc: &str, disc_crc: u32, track_crcs: &[u32]) -> Vec<TrackVerdict> {
    let same: Vec<&Entry> = entries.iter().filter(|e| e.toc == toc).collect();
    let total: u32 = same.iter().map(|e| e.confidence).sum();
    track_crcs
        .iter()
        .enumerate()
        .map(|(i, &crc)| {
            let confidence = same
                .iter()
                .filter(|e| e.crc32 == disc_crc || e.track_crcs.get(i) == Some(&crc))
                .map(|e| e.confidence)
                .sum();
            TrackVerdict { confidence, total }
        })
        .collect()
}

/// Vraagt de database op. Geeft alle inzendingen (mogelijk leeg).
pub fn fetch(toc: &Toc) -> anyhow::Result<Vec<Entry>> {
    let url = format!(
        "http://db.cuetools.net/lookup2.php?version=3&ctdb=1&fuzzy=0&metadata=none&toc={}",
        toc_string(toc)
    );
    let resp = ureq::get(&url)
        .set("User-Agent", concat!("CD-Ripper/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(20))
        .call();
    match resp {
        Ok(r) => Ok(parse_response(&r.into_string()?)),
        Err(ureq::Error::Status(404, _)) => Ok(Vec::new()),
        Err(e) => Err(anyhow::anyhow!("CTDB niet bereikbaar: {e}")),
    }
}

/// Albumgegevens die CTDB bij deze TOC kent (uit MusicBrainz, Discogs, freedb).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Meta {
    pub source: String,
    pub id: String,
    pub artist: String,
    pub album: String,
}

fn unescape(s: &str) -> String {
    s.replace("&quot;", "\"").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

/// Leest de `<metadata …>`-regels uit het XML-antwoord van lookup2.php.
pub fn parse_meta(xml: &str) -> Vec<Meta> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(p) = rest.find("<metadata ") {
        let tail = &rest[p..];
        let end = tail.find('>').unwrap_or(tail.len());
        let tag = &tail[..end];
        rest = &tail[end..];
        let get = |n| attr(tag, n).map(unescape).unwrap_or_default();
        out.push(Meta { source: get("source"), id: get("id"), artist: get("artist"), album: get("album") });
    }
    out
}

impl Meta {
    /// Discogs-release-ID als deze gegevens van Discogs komen.
    pub fn discogs_id(&self) -> Option<u64> {
        if self.source.eq_ignore_ascii_case("discogs") {
            self.id.trim().parse().ok()
        } else {
            None
        }
    }
}

/// Vraagt de albumgegevens op die CTDB bij deze TOC kent.
pub fn fetch_meta(toc: &Toc) -> anyhow::Result<Vec<Meta>> {
    let url = format!(
        "http://db.cuetools.net/lookup2.php?version=3&ctdb=0&fuzzy=1&metadata=default&toc={}",
        toc_string(toc)
    );
    let resp = ureq::get(&url)
        .set("User-Agent", concat!("CD-Ripper/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(20))
        .call();
    match resp {
        Ok(r) => Ok(parse_meta(&r.into_string()?)),
        Err(ureq::Error::Status(404, _)) => Ok(Vec::new()),
        Err(e) => Err(anyhow::anyhow!("CTDB niet bereikbaar: {e}")),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn metadata() {
        let xml = r#"<ctdb><metadata source="musicbrainz" id="abc" artist="Joan Baez" album="Live in Europe" year="1983"><track name="x"/></metadata><metadata source="discogs" id="3955589" artist="Simon &amp; Garfunkel" album="Bookends"></metadata></ctdb>"#;
        let m = parse_meta(xml);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].discogs_id(), None);
        assert_eq!(m[1].discogs_id(), Some(3955589));
        assert_eq!(m[1].artist, "Simon & Garfunkel");
    }

    use super::*;
    use crate::toc::TocTrack;

    #[test]
    fn toc_format() {
        let t = |number, start_lba, is_audio| TocTrack { number, start_lba, is_audio, ..Default::default() };
        let toc = Toc { tracks: vec![t(1, 32, true), t(2, 15000, true), t(3, 40000, false)], leadout_lba: 50000 };
        assert_eq!(toc_string(&toc), "32:15000:-40000:50000");
    }

    #[test]
    fn window_matches_definition() {
        // 3 tracks van 20000 samples; totaal 60000.
        let total = 60_000u64;
        let pcm: Vec<u8> = (0..total * 4).map(|i| (i * 31 % 251) as u8).collect();
        let mut c = CtdbCalc::new(total);
        for t in 0..3 {
            let part = &pcm[t * 80_000..(t + 1) * 80_000];
            // in stukjes, om de grenzen te testen
            for chunk in part.chunks(4 * 777) {
                c.update(chunk);
            }
            c.end_track();
        }
        let (disc, tracks) = c.finish();
        let tail = 5880 + total % 5880;
        let begin = 5880usize * 4;
        let end = (total - tail) as usize * 4;
        assert_eq!(disc, crc32fast::hash(&pcm[begin..end]));
        assert_eq!(tracks[0], crc32fast::hash(&pcm[begin..80_000]));
        assert_eq!(tracks[1], crc32fast::hash(&pcm[80_000..160_000]));
        assert_eq!(tracks[2], crc32fast::hash(&pcm[160_000..end]));
    }

    #[test]
    fn parse_and_verify() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ctdb xmlns="http://db.cuetools.net/ns/mmd-1.0#">
  <entry confidence="12" crc32="0fc7a850" hasparity="x" id="1" npar="8" stride="5880" syndrome="" toc="0:100:200" trackcrcs="00000001 00000002"/>
  <entry confidence="3" crc32="deadbeef" id="2" npar="8" stride="5880" toc="0:100:200" trackcrcs="00000001 00000009"/>
  <entry confidence="7" crc32="12345678" id="3" npar="8" stride="5880" toc="5:105:205"/>
</ctdb>"#;
        let e = parse_response(xml);
        assert_eq!(e.len(), 3);
        assert_eq!(e[0].crc32, 0x0FC7_A850);
        assert_eq!(e[1].track_crcs, vec![1, 9]);
        let v = verify(&e, "0:100:200", 0x1111, &[1, 2]);
        assert_eq!(v[0], TrackVerdict { confidence: 15, total: 15 });
        assert_eq!(v[1], TrackVerdict { confidence: 12, total: 15 });
        let v = verify(&e, "0:100:200", 0xDEAD_BEEF, &[7, 7]);
        assert_eq!(v[1].confidence, 3);
    }
}
