//! MusicBrainz: disc-ID uit de TOC en de Discogs-links van de uitgaven
//! met die disc-ID (om de juiste cd-versies te vinden).

use crate::toc::{Toc, SESSION_GAP_SECTORS};

/// MusicBrainz disc-ID (SHA-1 van de TOC, in MB-base64).
pub fn disc_id(toc: &Toc) -> String {
    let audio: Vec<_> = toc.audio_tracks().collect();
    let (first, last) = (audio.first().map_or(1, |t| t.number), audio.last().map_or(1, |t| t.number));
    // Enhanced CD: de audiosessie eindigt 11400 sectoren vóór de datatrack.
    let last_idx = toc.tracks.iter().position(|t| t.number == last).unwrap_or(0);
    let leadout = match toc.tracks.get(last_idx + 1) {
        Some(data) if !data.is_audio => data.start_lba - SESSION_GAP_SECTORS,
        _ => toc.leadout_lba,
    };
    let mut s = format!("{first:02X}{last:02X}{:08X}", leadout + 150);
    for i in 1..=99u8 {
        let off = audio.iter().find(|t| t.number == i).map_or(0, |t| t.start_lba + 150);
        s.push_str(&format!("{off:08X}"));
    }
    let hash = sha1_smol::Sha1::from(s.as_bytes()).digest().bytes();
    base64_mb(&hash)
}

fn base64_mb(data: &[u8]) -> String {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._";
    let mut out = String::new();
    for c in data.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= c.len() {
                out.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('-');
            }
        }
    }
    out
}

/// Haalt de Discogs-release-ID's op die MusicBrainz bij deze disc-ID kent.
pub fn discogs_releases(disc_id: &str) -> anyhow::Result<Vec<u64>> {
    let url = format!("https://musicbrainz.org/ws/2/discid/{disc_id}?inc=url-rels&fmt=json");
    let resp = ureq::get(&url)
        .set("User-Agent", concat!("CD-Ripper/", env!("CARGO_PKG_VERSION"), " ( https://github.com/Popmarter/CD-Ripper )"))
        .timeout(std::time::Duration::from_secs(20))
        .call();
    let text = match resp {
        Ok(r) => r.into_string()?,
        Err(ureq::Error::Status(404, _)) => return Ok(Vec::new()),
        Err(e) => anyhow::bail!("MusicBrainz: {e}"),
    };
    Ok(parse_discogs_links(&serde_json::from_str(&text)?))
}

pub fn parse_discogs_links(v: &serde_json::Value) -> Vec<u64> {
    let mut ids = Vec::new();
    for rel in v["releases"].as_array().into_iter().flatten() {
        for r in rel["relations"].as_array().into_iter().flatten() {
            if r["type"] != "discogs" {
                continue;
            }
            let url = r["url"]["resource"].as_str().unwrap_or("");
            if let Some(id) = url.split("/release/").nth(1).and_then(|s| s.split(['/', '-', '?']).next()?.parse().ok()) {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::toc::TocTrack;

    #[test]
    fn known_disc_id() {
        // Voorbeeld uit de MusicBrainz-documentatie (Disc ID Calculation):
        // 6 tracks, offsets 150 15363 32314 46592 63414 80489, lead-out 95462.
        let starts = [150, 15363, 32314, 46592, 63414, 80489];
        let tracks = starts
            .iter()
            .enumerate()
            .map(|(i, &s)| TocTrack { number: i as u8 + 1, start_lba: s - 150, is_audio: true, ..Default::default() })
            .collect();
        let toc = Toc { tracks, leadout_lba: 95462 - 150 };
        assert_eq!(disc_id(&toc), "49HHV7Eb8UKF3aQiNmu1GR8vKTY-");
    }

    #[test]
    fn links() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"releases":[{"relations":[{"type":"discogs","url":{"resource":"https://www.discogs.com/release/3955589-Joan-Baez"}},
            {"type":"amazon asin","url":{"resource":"x"}}]},{"relations":[{"type":"discogs","url":{"resource":"https://www.discogs.com/release/42"}}]}]}"#,
        )
        .unwrap();
        assert_eq!(parse_discogs_links(&v), vec![3955589, 42]);
    }
}
