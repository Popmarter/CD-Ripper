//! Een eerdere rip van deze app opnieuw laden: alles wat na het rippen nodig is
//! (TOC, ISRC's, MCN, AccurateRip/CTDB-uitslag, DR/LUFS) uit `cd.log`, `dr.txt` en
//! `lufs.txt` in de image-map. Er wordt niets geschreven.

use crate::accuraterip::{self, TrackVerdict};
use crate::ctdb;
use crate::loudness::DiscLoudness;
use crate::pipeline::{DiscInfo, RipResult, TrackInfo, TrackResult, DR_TXT, IMAGE_LOG, LUFS_TXT};
use crate::toc::{Toc, TocTrack};
use anyhow::{bail, Context};
use std::path::Path;

/// "mm:ss:ff" → sectoren.
fn sectors(msf: &str) -> Option<i64> {
    let p: Vec<i64> = msf.trim().split(':').map(|x| x.trim().parse().ok()).collect::<Option<_>>()?;
    (p.len() == 3).then(|| (p[0] * 60 + p[1]) * 75 + p[2])
}

fn after<'a>(line: &'a str, label: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(label)?;
    Some(rest.trim_start().strip_prefix(':')?.trim())
}

/// Leest een rip terug uit de image-map en de tracks-map.
pub fn load(image_dir: &Path, tracks_dir: &Path) -> anyhow::Result<(DiscInfo, RipResult)> {
    let text = std::fs::read_to_string(image_dir.join(IMAGE_LOG))
        .with_context(|| format!("Geen {IMAGE_LOG} in {} (alleen rips van deze app kunnen geladen worden)", image_dir.display()))?;
    parse(&text, image_dir, tracks_dir, std::fs::read_to_string(image_dir.join(DR_TXT)).ok().as_deref(), std::fs::read_to_string(image_dir.join(LUFS_TXT)).ok().as_deref())
}

pub fn parse(log: &str, image_dir: &Path, tracks_dir: &Path, dr: Option<&str>, lufs: Option<&str>) -> anyhow::Result<(DiscInfo, RipResult)> {
    let mut info = DiscInfo {
        drive: String::new(),
        offset: 0,
        offset_source: String::new(),
        ids: accuraterip::DiscIds { audio_tracks: 0, id1: 0, id2: 0, cddb: 0 },
        tracks: Vec::new(),
        sectors: 0,
        mcn: None,
        subchannel_ok: true,
        toc: Toc { tracks: Vec::new(), leadout_lba: 0 },
    };
    let mut res = RipResult {
        image_dir: image_dir.to_path_buf(),
        tracks_dir: tracks_dir.to_path_buf(),
        tracks: Vec::new(),
        disc_crc: String::new(),
        ar_status: String::new(),
        ar_found: false,
        ctdb_status: String::new(),
        ctdb_found: false,
        ctdb_crc: String::new(),
        suspicious: 0,
        corrected: 0,
        accurate: false,
        seconds: 0,
        log: log.to_string(),
        loudness: DiscLoudness::default(),
    };
    let mut in_toc = false;
    for line in log.lines() {
        let l = line.trim_end();
        if let Some(v) = after(l, "Station") {
            info.drive = v.into();
        } else if let Some(v) = after(l, "Read-offset") {
            info.offset = v.split_whitespace().next().and_then(|x| x.parse().ok()).unwrap_or(0);
        } else if let Some(v) = after(l, "MCN (barcode)") {
            info.mcn = (v != "geen" && !v.is_empty()).then(|| v.to_string());
        } else if let Some(v) = after(l, "Subkanaal") {
            info.subchannel_ok = v.starts_with("gelezen");
        } else if l.starts_with("TOC") {
            in_toc = true;
        } else if in_toc {
            let cols: Vec<&str> = l.split('|').map(str::trim).collect();
            if cols.len() >= 6 {
                if let (Ok(n), Some(start), Some(len), Some(gap)) = (cols[0].parse::<u8>(), sectors(cols[1]), sectors(cols[2]), sectors(cols[3])) {
                    info.tracks.push(TrackInfo {
                        number: n,
                        start_lba: start as i32,
                        sectors: len,
                        pregap: gap,
                        isrc: (cols[4] != "-" && !cols[4].is_empty()).then(|| cols[4].to_string()),
                        pre_emphasis: cols[5].contains("pre-emphasis"),
                        copy_permitted: cols[5].contains("kopie"),
                    });
                }
                continue;
            }
            if !l.trim().is_empty() && !l.trim_start().starts_with("Track |") {
                in_toc = false;
            }
        }
        if let Some(rest) = l.strip_prefix("Track ") {
            let mut it = rest.trim().splitn(2, ' ');
            if let (Some(n), Some(file)) = (it.next().and_then(|x| x.parse::<u8>().ok()), it.next()) {
                res.tracks.push(TrackResult {
                    number: n,
                    file: file.trim().into(),
                    crc: String::new(),
                    ar_v1: String::new(),
                    ar_v2: String::new(),
                    ar: TrackVerdict::default(),
                    ctdb_crc: String::new(),
                    ctdb: ctdb::TrackVerdict::default(),
                    suspicious: 0,
                    peak: 0.0,
                });
            }
            continue;
        }
        let t = l.trim_start();
        if let Some(tr) = res.tracks.last_mut().filter(|_| l.starts_with("     ")) {
            if let Some(v) = t.strip_prefix("Copy CRC") {
                tr.crc = v.trim().into();
            } else if let Some(v) = t.strip_prefix("Piekniveau") {
                tr.peak = v.trim().trim_end_matches('%').trim().replace(',', ".").parse::<f32>().unwrap_or(0.0) / 100.0;
            } else if let Some(v) = t.strip_prefix("AccurateRip") {
                let v = v.trim();
                if let Some(x) = v.strip_prefix("accuraat (betrouwbaarheid ") {
                    let nums: Vec<&str> = x.split([' ', '/', ',', ')']).filter(|s| !s.is_empty()).collect();
                    tr.ar.confidence = nums.first().and_then(|s| s.parse().ok()).unwrap_or(0);
                    tr.ar.total = nums.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
                    tr.ar.matched = nums.get(2).map(|s| s.to_string()).unwrap_or_default();
                } else if let Some(x) = v.strip_prefix("NIET accuraat (database: ") {
                    tr.ar.total = x.split_whitespace().next().and_then(|s| s.parse().ok()).unwrap_or(0);
                }
                if let Some(i) = v.find("[v1 ") {
                    let ids: Vec<&str> = v[i + 1..].trim_end_matches(']').split([' ', ',']).filter(|s| !s.is_empty()).collect();
                    tr.ar_v1 = ids.get(1).map(|s| s.to_string()).unwrap_or_default();
                    tr.ar_v2 = ids.get(3).map(|s| s.to_string()).unwrap_or_default();
                }
            } else if let Some(v) = t.strip_prefix("CTDB") {
                let v = v.trim();
                if let Some(x) = v.strip_prefix("accuraat (betrouwbaarheid ") {
                    let nums: Vec<&str> = x.split(['/', ')']).collect();
                    tr.ctdb.confidence = nums.first().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                    tr.ctdb.total = nums.get(1).and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                } else if let Some(x) = v.strip_prefix("NIET accuraat (database: ") {
                    tr.ctdb.total = x.split_whitespace().next().and_then(|s| s.parse().ok()).unwrap_or(0);
                }
                if let (Some(a), Some(b)) = (v.rfind('['), v.rfind(']')) {
                    tr.ctdb_crc = v[a + 1..b].into();
                }
            } else if let Some(v) = t.strip_prefix("Leesfouten") {
                tr.suspicious = v.split_whitespace().next().and_then(|s| s.parse().ok()).unwrap_or(0);
            }
            continue;
        }
        if let Some(v) = after(l, "CRC hele cd") {
            res.disc_crc = v.into();
        } else if let Some(v) = after(l, "AccurateRip") {
            res.ar_status = v.into();
        } else if let Some(v) = after(l, "CTDB") {
            res.ctdb_status = v.split(" [CRC").next().unwrap_or(v).trim().into();
            if let (Some(a), Some(b)) = (v.rfind("[CRC "), v.rfind(']')) {
                res.ctdb_crc = v[a + 5..b].trim().into();
            }
        } else if let Some(v) = after(l, "Gecorrigeerd") {
            res.corrected = v.split_whitespace().next().and_then(|s| s.parse().ok()).unwrap_or(0);
        } else if let Some(v) = after(l, "Duur") {
            res.seconds = v.split_whitespace().next().and_then(|s| s.parse().ok()).unwrap_or(0);
        }
    }
    if info.tracks.is_empty() {
        bail!("De TOC in het logboek is niet te lezen.");
    }
    info.tracks.sort_by_key(|t| t.number);
    let last = info.tracks.last().unwrap();
    let leadout = i64::from(last.start_lba) + last.sectors;
    info.sectors = leadout;
    info.toc = Toc {
        tracks: info
            .tracks
            .iter()
            .map(|t| TocTrack { number: t.number, start_lba: t.start_lba, is_audio: true, pre_emphasis: t.pre_emphasis, copy_permitted: t.copy_permitted })
            .collect(),
        leadout_lba: leadout as i32,
    };
    info.ids = accuraterip::disc_ids(&info.toc);
    // In het logboek staat "gevonden" als de database de cd kende.
    res.ar_found = res.tracks.iter().any(|t| t.ar.total > 0) || res.ar_status.starts_with("gevonden");
    res.ctdb_found = res.tracks.iter().any(|t| t.ctdb.total > 0) || res.ctdb_status.starts_with("gevonden");
    res.suspicious = res.tracks.iter().map(|t| t.suspicious).sum();
    res.accurate = log.contains("Conclusie: alle tracks accuraat geript");
    if let Some(d) = dr {
        for l in d.lines() {
            if let Some(v) = l.trim().strip_prefix("DR van de cd:") {
                res.loudness.dr = v.trim().trim_start_matches("DR").parse().unwrap_or(0);
            } else if let Some(v) = l.trim().strip_prefix("Gewogen naar tracklengte:") {
                res.loudness.dr_weighted = v.split(['(', ')']).nth(1).and_then(|s| s.trim().parse().ok()).unwrap_or(0.0);
            }
        }
    }
    if let Some(t) = lufs {
        if let Some(l) = t.lines().find(|l| l.starts_with("Hele cd")) {
            let n: Vec<f64> = l["Hele cd".len()..].split_whitespace().map(|s| s.parse().unwrap_or(f64::NEG_INFINITY)).collect();
            res.loudness.lufs = n.first().copied().unwrap_or(0.0);
            res.loudness.lra = n.get(1).copied().unwrap_or(0.0);
            res.loudness.true_peak_db = n.get(2).copied().unwrap_or(0.0);
        }
    }
    Ok((info, res))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::sim::SimDrive;
    use crate::pipeline;
    use crate::rip::RipOptions;

    #[test]
    fn reload_matches_rip() {
        let mut d = SimDrive::demo();
        d.delay = std::time::Duration::ZERO;
        d.isrcs.insert(2, "NLA109000001".into());
        let dir = tempfile::tempdir().unwrap();
        let off = pipeline::drive_offset(&d).unwrap();
        let info = pipeline::inspect(&mut d, off).unwrap();
        let (img, trk) = (dir.path().join("img"), dir.path().join("trk"));
        let r = pipeline::rip(&mut d, &info, &img, &trk, &RipOptions { cache_flush_sectors: 20, ..Default::default() }, &mut |_, _, _| {}).unwrap();
        let (i2, r2) = load(&img, &trk).unwrap();
        assert_eq!(i2.tracks.len(), info.tracks.len());
        assert_eq!(i2.mcn, info.mcn);
        assert_eq!(i2.tracks[1].isrc.as_deref(), Some("NLA109000001"));
        assert_eq!(crate::musicbrainz::disc_id(&i2.toc), crate::musicbrainz::disc_id(&info.toc));
        assert_eq!(i2.ids, info.ids);
        assert_eq!(r2.disc_crc, r.disc_crc);
        assert_eq!(r2.tracks.len(), r.tracks.len());
        for (a, b) in r2.tracks.iter().zip(&r.tracks) {
            assert_eq!(a.crc, b.crc);
            assert_eq!(a.file, b.file);
            assert_eq!(a.suspicious, b.suspicious);
        }
        assert_eq!(r2.accurate, r.accurate);
        assert_eq!(r2.loudness.dr, r.loudness.dr);
    }
}
