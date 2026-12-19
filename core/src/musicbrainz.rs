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

/// De TOC zoals MusicBrainz hem bewaart: "eerste laatste leadout offset1 offset2 …"
/// (sectoren, +150), met dezelfde regel voor een enhanced cd als bij de disc-ID.
pub fn toc_string(toc: &Toc) -> String {
    let audio: Vec<_> = toc.audio_tracks().collect();
    let (first, last) = (audio.first().map_or(1, |t| t.number), audio.last().map_or(1, |t| t.number));
    let last_idx = toc.tracks.iter().position(|t| t.number == last).unwrap_or(0);
    let leadout = match toc.tracks.get(last_idx + 1) {
        Some(data) if !data.is_audio => data.start_lba - SESSION_GAP_SECTORS,
        _ => toc.leadout_lba,
    };
    let mut s = format!("{first} {last} {}", leadout + 150);
    for t in &audio {
        s.push_str(&format!(" {}", t.start_lba + 150));
    }
    s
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

const UA: &str = concat!("CD-Ripper/", env!("CARGO_PKG_VERSION"), " ( https://github.com/Popmarter/CD-Ripper )");

fn get(url: &str) -> anyhow::Result<Option<serde_json::Value>> {
    // MusicBrainz geeft 503 als het druk is of als we te snel vragen: even wachten en opnieuw.
    let mut wait = 1500;
    for attempt in 0..4 {
        let resp = ureq::get(url).set("User-Agent", UA).set("Accept", "application/json").timeout(std::time::Duration::from_secs(30)).call();
        match resp {
            Ok(r) => return Ok(Some(serde_json::from_str(&r.into_string()?)?)),
            Err(ureq::Error::Status(404, _)) => return Ok(None),
            Err(ureq::Error::Status(503 | 502 | 429, _)) if attempt < 3 => {
                std::thread::sleep(std::time::Duration::from_millis(wait));
                wait *= 2;
            }
            Err(ureq::Error::Status(code, r)) => {
                let body = r.into_string().unwrap_or_default();
                let msg = serde_json::from_str::<serde_json::Value>(&body).ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or_default();
                anyhow::bail!("MusicBrainz antwoordde met fout {code}{}", if msg.is_empty() { String::new() } else { format!(": {msg}") })
            }
            Err(ureq::Error::Transport(t)) => anyhow::bail!("geen verbinding met musicbrainz.org ({t})"),
        }
    }
    anyhow::bail!("MusicBrainz is te druk (fout 503); probeer het over een minuut opnieuw")
}

/// Eén GET op de MusicBrainz-API (pad na /ws/2/, zonder fmt). `Null` als MB het niet kent.
pub fn api(path: &str) -> anyhow::Result<serde_json::Value> {
    let sep = if path.contains('?') { '&' } else { '?' };
    Ok(get(&format!("https://musicbrainz.org/ws/2/{path}{sep}fmt=json"))?.unwrap_or(serde_json::Value::Null))
}

/// Wat MusicBrainz over deze cd weet.
#[derive(Debug, Default, Clone)]
pub struct Found {
    /// Discogs-release-ID's die aan de MB-uitgaven gekoppeld zijn.
    pub discogs: Vec<u64>,
    /// (artiest, album) van de MB-uitgaven.
    pub names: Vec<(String, String)>,
}

/// Zoekt de uitgaven met deze disc-ID.
pub fn lookup_disc(disc_id: &str) -> anyhow::Result<Found> {
    let url = format!("https://musicbrainz.org/ws/2/discid/{disc_id}?inc=url-rels+artist-credits&fmt=json");
    Ok(get(&url)?.map(|v| parse_found(&v)).unwrap_or_default())
}

/// Zoekt uitgaven met deze barcode (alleen namen, geen Discogs-links).
pub fn lookup_barcode(barcode: &str) -> anyhow::Result<Found> {
    let digits: String = barcode.chars().filter(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return Ok(Found::default());
    }
    let url = format!("https://musicbrainz.org/ws/2/release?query=barcode:{digits}&fmt=json&limit=10");
    Ok(get(&url)?.map(|v| parse_found(&v)).unwrap_or_default())
}

/// Alleen de Discogs-ID's (voor bestaande code).
pub fn discogs_releases(disc_id: &str) -> anyhow::Result<Vec<u64>> {
    Ok(lookup_disc(disc_id)?.discogs)
}

pub fn parse_found(v: &serde_json::Value) -> Found {
    let mut f = Found { discogs: parse_discogs_links(v), names: Vec::new() };
    for rel in v["releases"].as_array().into_iter().flatten() {
        let title = rel["title"].as_str().unwrap_or("").trim().to_string();
        let mut artist = String::new();
        for c in rel["artist-credit"].as_array().into_iter().flatten() {
            artist.push_str(c["name"].as_str().unwrap_or(""));
            artist.push_str(c["joinphrase"].as_str().unwrap_or(""));
        }
        let pair = (artist.trim().to_string(), title);
        if !pair.1.is_empty() && !f.names.contains(&pair) {
            f.names.push(pair);
        }
    }
    f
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
    #[test]
    fn names() {
        let v: serde_json::Value = serde_json::from_str(r#"{"releases":[{"title":"Live Europe 83","artist-credit":[{"name":"Joan Baez","joinphrase":" & "},{"name":"X","joinphrase":""}],"relations":[{"type":"discogs","url":{"resource":"https://www.discogs.com/release/3955589"}}]}]}"#).unwrap();
        let f = parse_found(&v);
        assert_eq!(f.discogs, vec![3955589]);
        assert_eq!(f.names, vec![("Joan Baez & X".to_string(), "Live Europe 83".to_string())]);
    }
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
