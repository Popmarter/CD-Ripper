//! Overzicht van alle rips: wat is geript, was het accuraat, waar staan de
//! bestanden en in welke Discogs-map staat de cd.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Entry {
    /// Uniek per rip (tijdstempel).
    pub id: String,
    pub date: String,
    pub artist: String,
    pub album: String,
    pub year: u32,
    pub catno: String,
    pub tracks: usize,
    pub accurate: bool,
    pub suspicious: usize,
    /// Bijvoorbeeld "11/11 AccurateRip, 11/11 CTDB".
    pub verification: String,
    pub disc_crc: String,
    pub image_dir: String,
    pub tracks_dir: String,
    /// "", "gevonden" of "niet gevonden".
    pub discogs_status: String,
    pub discogs_release: u64,
    pub discogs_folder: String,
    /// Project (album) waar deze cd bij hoort; leeg bij oude rips.
    pub project: String,
    /// Cd-nummer binnen het project en het aantal cd's (0 = onbekend).
    pub disc: u32,
    pub discs: u32,
    /// DR van de cd (0 = niet gemeten) en luidheid in LUFS.
    pub dr: u32,
    pub lufs: f64,
}

pub fn load(path: &Path) -> Vec<Entry> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(path: &Path, entries: &[Entry]) -> anyhow::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(entries)?)?;
    std::fs::rename(tmp, path)?;
    Ok(())
}

/// Voegt een regel toe of vervangt die met hetzelfde id.
pub fn upsert(path: &Path, entry: Entry) -> anyhow::Result<()> {
    let mut all = load(path);
    match all.iter_mut().find(|e| e.id == entry.id) {
        Some(e) => *e = entry,
        None => all.push(entry),
    }
    save(path, &all)
}

/// Verwijdert een regel uit het overzicht (de bestanden blijven staan).
pub fn remove(path: &Path, id: &str) -> anyhow::Result<()> {
    let mut all = load(path);
    all.retain(|e| e.id != id);
    save(path, &all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upsert_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("rips.json");
        upsert(&p, Entry { id: "a".into(), album: "X".into(), ..Default::default() }).unwrap();
        upsert(&p, Entry { id: "b".into(), ..Default::default() }).unwrap();
        upsert(&p, Entry { id: "a".into(), album: "Y".into(), ..Default::default() }).unwrap();
        let all = load(&p);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].album, "Y");
        remove(&p, "b").unwrap();
        assert_eq!(load(&p).len(), 1);
    }
}
