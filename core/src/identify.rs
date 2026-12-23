//! Cd herkennen in de eigen Discogs-collectie: de collectie wordt op de pc
//! bewaard, de cd wordt vergeleken op aantal tracks en speelduren, en de
//! bijbehorende matrix-map wordt gevonden via `discogs-release.txt`.

use crate::discogs::{Client, Release};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Afwijking per track die nog als gelijk telt (Discogs rondt af en telt
/// pauzes soms anders).
pub const TOLERANCE_SECONDS: f64 = 4.0;

/// Ruimere grens per track, alleen gebruikt als geen enkele uitgave binnen
/// `TOLERANCE_SECONDS` past: Discogs neemt de tijden van het hoesje over en
/// die kunnen afwijken van de cd zelf.
pub const LOOSE_TOLERANCE_SECONDS: f64 = 10.0;

/// Bestandsnaam in elke matrix-map met de link naar de Discogs-uitgave.
pub const RELEASE_FILE: &str = "discogs-release.txt";

/// De collectie zoals die op de pc bewaard wordt.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Collection {
    pub user: String,
    pub folder: u64,
    /// Tijdstip van de laatste synchronisatie (RFC 3339).
    pub updated: String,
    pub releases: Vec<Release>,
}

impl Collection {
    pub fn load(path: &Path) -> Collection {
        std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> anyhow::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec(self)?)?;
        std::fs::rename(tmp, path)?;
        Ok(())
    }

    /// Haalt de collectiemap op; alleen nieuwe uitgaven worden volledig
    /// opgevraagd. Bewaart tussendoor, zodat een onderbreking niets kost.
    pub fn sync(
        &mut self,
        client: &Client,
        folder: u64,
        path: &Path,
        progress: &mut dyn FnMut(usize, usize),
    ) -> anyhow::Result<()> {
        let user = client.username()?;
        if user != self.user || folder != self.folder {
            *self = Collection { user: user.clone(), folder, ..Default::default() };
        }
        let ids = client.folder_releases(&user, folder)?;
        self.releases.retain(|r| ids.contains(&r.id));
        let todo: Vec<u64> = ids.iter().copied().filter(|id| !self.releases.iter().any(|r| r.id == *id)).collect();
        for (i, id) in todo.iter().enumerate() {
            progress(i, todo.len());
            self.releases.push(client.release(*id)?);
            if i % 10 == 9 {
                self.save(path)?;
            }
        }
        progress(todo.len(), todo.len());
        self.updated = chrono::Local::now().to_rfc3339();
        self.save(path)
    }
}

/// Speelduur "m:ss" of "h:mm:ss" in seconden.
pub fn parse_duration(s: &str) -> Option<f64> {
    let parts: Vec<&str> = s.trim().split(':').collect();
    if parts.len() < 2 || parts.iter().any(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_digit())) {
        return None;
    }
    let mut total = 0.0;
    for p in parts {
        total = total * 60.0 + p.parse::<f64>().ok()?;
    }
    Some(total)
}

/// Schijfnummer uit een Discogs-positie: "1-3", "CD2-1", "2.04" → 1, 2, 2.
/// Zonder scheidingsteken is het schijf 1.
fn disc_of(position: &str) -> u32 {
    let p = position.trim();
    let Some(i) = p.find(['-', '.']) else { return 1 };
    let digits: String = p[..i].chars().filter(char::is_ascii_digit).collect();
    digits.parse().unwrap_or(1)
}

/// De tracks per schijf (schijfnummer, tracks).
pub fn discs(r: &Release) -> Vec<(u32, Vec<&crate::discogs::Track>)> {
    let mut out: Vec<(u32, Vec<&crate::discogs::Track>)> = Vec::new();
    for t in &r.tracks {
        let d = disc_of(&t.position);
        match out.iter_mut().find(|x| x.0 == d) {
            Some(x) => x.1.push(t),
            None => out.push((d, vec![t])),
        }
    }
    out
}

/// Een uitgave uit de collectie die bij de cd kan horen.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Candidate {
    pub release: Release,
    /// Schijfnummer binnen de uitgave (1 bij een enkele cd).
    pub disc: u32,
    pub discs: u32,
    /// Aantal tracks waarvan Discogs een speelduur heeft.
    pub timed: usize,
    /// Grootste afwijking in seconden (0 als er geen speelduren zijn).
    pub max_diff: f64,
    /// Totale afwijking in seconden.
    pub total_diff: f64,
    /// De barcode op de cd (MCN) staat ook bij deze uitgave.
    pub barcode: bool,
    /// Er is een matrix-map voor deze uitgave.
    pub matrix: bool,
    /// Alle speelduren kloppen (en er is er minstens één).
    pub strong: bool,
    /// Past alleen binnen de ruimere grens; de gebruiker moet controleren.
    pub deviates: bool,
}

/// Uitkomst van het vergelijken.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Identification {
    /// De beste match; die wordt automatisch gebruikt.
    pub chosen: Option<Candidate>,
    /// Andere uitgaven die net zo goed passen (niet te onderscheiden).
    pub also: Vec<Candidate>,
    /// Alle mogelijke uitgaven, beste eerst.
    pub candidates: Vec<Candidate>,
}

fn digits(s: &str) -> String {
    s.chars().filter(char::is_ascii_digit).collect()
}

/// Barcode van de cd (MCN, 13 cijfers) tegen die van Discogs (EAN-13 of
/// UPC-12, soms met voorloopnul).
fn same_barcode(mcn: &str, b: &str) -> bool {
    let (a, b) = (digits(mcn), digits(b));
    !a.is_empty() && !b.is_empty() && a.trim_start_matches('0') == b.trim_start_matches('0')
}

/// Vergelijkt de speelduren van de cd (seconden per audiotrack) met de
/// collectie en kiest altijd de beste: speelduren kloppen, barcode van de
/// cd, er is een matrix-map, meer tracks met speelduur, kleinste afwijking.
/// Kloppen de speelduren bij geen enkele uitgave, dan tellen ook uitgaven
/// binnen de ruimere grens mee (`deviates`); die gaan voor uitgaven zonder
/// speelduren, tenzij de barcode anders zegt.
pub fn identify(
    track_seconds: &[f64],
    mcn: Option<&str>,
    collection: &[Release],
    has_matrix: &dyn Fn(u64) -> bool,
) -> Identification {
    let mut candidates = Vec::new();
    for r in collection {
        let ds = discs(r);
        let n_discs = ds.len() as u32;
        for (disc, tracks) in &ds {
            if tracks.len() != track_seconds.len() {
                continue;
            }
            let diffs: Vec<f64> = tracks
                .iter()
                .zip(track_seconds)
                .filter_map(|(t, s)| parse_duration(&t.duration).map(|d| (d - s).abs()))
                .collect();
            let max_diff = diffs.iter().copied().fold(0.0, f64::max);
            if max_diff > LOOSE_TOLERANCE_SECONDS {
                continue;
            }
            let deviates = max_diff > TOLERANCE_SECONDS;
            candidates.push(Candidate {
                release: r.clone(),
                disc: *disc,
                discs: n_discs,
                timed: diffs.len(),
                max_diff,
                total_diff: diffs.iter().sum(),
                barcode: mcn.is_some_and(|m| r.barcodes.iter().any(|b| same_barcode(m, b))),
                matrix: has_matrix(r.id),
                strong: !diffs.is_empty() && !deviates,
                deviates,
            });
        }
    }
    if candidates.iter().any(|c| c.strong) {
        candidates.retain(|c| !c.deviates);
    }
    let key = |c: &Candidate| (c.strong, c.barcode, c.deviates, c.matrix, c.timed);
    candidates.sort_by(|a, b| key(b).cmp(&key(a)).then(a.total_diff.total_cmp(&b.total_diff)));
    let chosen = candidates.first().cloned();
    // Even goed: zelfde kenmerken en (vrijwel) dezelfde afwijking.
    let also = match &chosen {
        Some(c) => candidates[1..]
            .iter()
            .filter(|o| key(o) == key(c) && (o.total_diff - c.total_diff).abs() < 0.5)
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    Identification { chosen, also, candidates }
}

/// Release-ID uit de tekst van `discogs-release.txt`: een Discogs-link
/// (…/release/864054-…, …/release/864054) of alleen het nummer.
pub fn parse_release_file(text: &str) -> Option<u64> {
    for key in ["/release/", "/releases/", "release_id=", "release=", "search="] {
        if let Some(p) = text.find(key) {
            let digits: String = text[p + key.len()..].chars().take_while(char::is_ascii_digit).collect();
            if let Ok(id) = digits.parse() {
                return Some(id);
            }
        }
    }
    let t = text.trim().trim_start_matches(['r', 'R']);
    t.chars().all(|c| c.is_ascii_digit()).then(|| t.parse().ok()).flatten()
}

/// Alle mappen in de matrix-map (en één niveau dieper) met een
/// `discogs-release.txt`, als (release-ID, map).
pub fn matrix_index(root: &Path) -> Vec<(u64, PathBuf)> {
    let mut dirs = vec![root.to_path_buf()];
    if let Ok(rd) = std::fs::read_dir(root) {
        let mut subs: Vec<PathBuf> = rd.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.is_dir()).collect();
        subs.sort();
        for s in &subs {
            dirs.push(s.clone());
            if let Ok(rd2) = std::fs::read_dir(s) {
                let mut deeper: Vec<PathBuf> =
                    rd2.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.is_dir()).collect();
                deeper.sort();
                dirs.extend(deeper);
            }
        }
    }
    dirs.into_iter()
        .filter_map(|d| {
            let id = std::fs::read_to_string(d.join(RELEASE_FILE)).ok().and_then(|t| parse_release_file(&t))?;
            Some((id, d))
        })
        .collect()
}

/// De matrix-map die naar deze uitgave linkt.
pub fn find_matrix_folder(root: &Path, release_id: u64) -> Option<PathBuf> {
    matrix_index(root).into_iter().find(|(id, _)| *id == release_id).map(|(_, d)| d)
}

/// Leesbare mapnaam voor een rip: `[releasenummer]-[albumartiest]-[albumtitel]-rip`,
/// alles kleine letters, spaties worden koppeltekens, zonder tekens die
/// Windows niet toestaat.
pub fn rip_folder_name(release_id: u64, artist: &str, title: &str) -> String {
    let clean = |s: &str| -> String {
        let s: String = s
            .to_lowercase()
            .chars()
            .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { ' ' } else { c })
            .collect();
        let s = s.split_whitespace().collect::<Vec<_>>().join("-");
        s.chars().take(80).collect::<String>().trim_end_matches(['.', '-']).to_string()
    };
    format!("{release_id}-{}-{}-rip", clean(artist), clean(title))
}

/// Hernoemt een rip-map naar `name` in dezelfde bovenmap. Bestaat die naam
/// al, dan wordt het `name-2`, `name-3`, … (nooit overschrijven).
pub fn rename_rip_dir(dir: &Path, name: &str) -> std::io::Result<PathBuf> {
    let parent = dir.parent().unwrap_or(Path::new("."));
    let mut target = parent.join(name);
    let mut n = 2;
    while target.exists() {
        target = parent.join(format!("{name}-{n}"));
        n += 1;
    }
    std::fs::rename(dir, &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    #[test]
    fn readable_rip_folder() {
        assert_eq!(rip_folder_name(864054, "The Cardigans", "Sick & Tired"), "864054-the-cardigans-sick-&-tired-rip");
        assert_eq!(rip_folder_name(1, "AC/DC", "Who Made Who?  "), "1-ac-dc-who-made-who-rip");
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("2026-12-23 18.40 - 0A0B0C0D");
        std::fs::create_dir(&a).unwrap();
        std::fs::create_dir(dir.path().join("1-x-y-rip")).unwrap();
        let t = rename_rip_dir(&a, "1-x-y-rip").unwrap();
        assert_eq!(t, dir.path().join("1-x-y-rip-2"));
        assert!(t.exists() && !a.exists());
    }
    use super::*;
    use crate::discogs::Track;

    fn rel(id: u64, tracks: &[(&str, &str)]) -> Release {
        Release {
            id,
            artist: "The Cardigans".into(),
            title: format!("Uitgave {id}"),
            tracks: tracks
                .iter()
                .map(|(p, d)| Track { position: p.to_string(), title: format!("T{p}"), duration: d.to_string(), artist: String::new() })
                .collect(),
            ..Default::default()
        }
    }

    /// The Cardigans – Sick & Tired: TOC 3:26.52 / 3:14.48 / 4:04.00 / 2:51.25.
    fn cardigans() -> Vec<f64> {
        vec![206.0 + 52.0 / 75.0, 194.0 + 48.0 / 75.0, 244.0, 171.0 + 25.0 / 75.0]
    }

    #[test]
    fn durations() {
        assert_eq!(parse_duration("3:26"), Some(206.0));
        assert_eq!(parse_duration("1:02:03"), Some(3723.0));
        assert_eq!(parse_duration(""), None);
        assert_eq!(disc_of("CD2-1"), 2);
        assert_eq!(disc_of("7"), 1);
    }

    #[test]
    fn finds_the_single_match() {
        let coll = vec![
            rel(1, &[("1", "3:26"), ("2", "3:14"), ("3", "4:04")]),
            rel(864054, &[("1", "3:26"), ("2", "3:16"), ("3", "4:01"), ("4", "2:51")]),
            rel(2, &[("1", "4:26"), ("2", "3:14"), ("3", "4:04"), ("4", "2:51")]),
            rel(3, &[("1", ""), ("2", ""), ("3", ""), ("4", "")]),
        ];
        let id = identify(&cardigans(), None, &coll, &|_| false);
        assert_eq!(id.chosen.as_ref().map(|c| c.release.id), Some(864054));
        assert!(id.also.is_empty());
        // Zonder speelduren telt hij als zwakke kandidaat mee.
        assert_eq!(id.candidates.iter().map(|c| c.release.id).collect::<Vec<_>>(), vec![864054, 3]);
    }

    #[test]
    fn always_picks_the_best() {
        let a = rel(10, &[("1", "3:26"), ("2", "3:14"), ("3", "4:04"), ("4", "2:51")]);
        let b = rel(11, &[("1-1", "3:27"), ("1-2", "3:15"), ("1-3", "4:03"), ("1-4", "2:52"), ("2-1", "5:00")]);
        // Kleinste afwijking wint.
        let id = identify(&cardigans(), None, &[a.clone(), b.clone()], &|_| false);
        assert_eq!(id.chosen.as_ref().map(|c| c.release.id), Some(10));
        assert_eq!(id.candidates.len(), 2);
        assert_eq!((id.candidates[1].disc, id.candidates[1].discs), (1, 2));
        // Een matrix-map gaat voor.
        let id = identify(&cardigans(), None, &[a.clone(), b.clone()], &|id| id == 11);
        assert_eq!(id.chosen.as_ref().map(|c| c.release.id), Some(11));
        // De barcode van de cd gaat daar weer voor.
        let mut a2 = a.clone();
        a2.barcodes = vec!["731457782522".into()];
        let id = identify(&cardigans(), Some("0731457782522"), &[a2, b], &|id| id == 11);
        assert_eq!(id.chosen.as_ref().map(|c| c.release.id), Some(10));
        // Twee identieke uitgaven: de eerste wordt gekozen, de ander gemeld.
        let mut a3 = a.clone();
        a3.id = 12;
        let id = identify(&cardigans(), None, &[a, a3], &|_| false);
        assert_eq!(id.chosen.as_ref().map(|c| c.release.id), Some(10));
        assert_eq!(id.also.iter().map(|c| c.release.id).collect::<Vec<_>>(), vec![12]);
    }

    /// The Stone Roses – I Wanna Be Adored (r37654011): de tijden van het
    /// hoesje wijken tot 6 s af van de cd.
    #[test]
    fn falls_back_to_the_loose_tolerance() {
        let cd = [214.0, 256.0, 286.0, 238.0];
        let roses = rel(37654011, &[("1", "3:28"), ("2", "4:15"), ("3", "4:52"), ("4", "3:52")]);
        let untimed = rel(3, &[("1", ""), ("2", ""), ("3", ""), ("4", "")]);
        let id = identify(&cd, None, &[untimed.clone(), roses.clone()], &|_| false);
        let c = id.chosen.unwrap();
        assert_eq!((c.release.id, c.strong, c.deviates, c.max_diff), (37654011, false, true, 6.0));
        // De barcode van de cd gaat voor een afwijkende speelduur.
        let mut known = untimed;
        known.barcodes = vec!["5013705902826".into()];
        let id = identify(&cd, Some("5013705902826"), &[roses.clone(), known], &|_| false);
        assert_eq!(id.chosen.map(|c| c.release.id), Some(3));
        // Klopt er een uitgave wel, dan doet de ruimere grens niet mee.
        let exact = rel(4, &[("1", "3:34"), ("2", "4:16"), ("3", "4:46"), ("4", "3:58")]);
        let id = identify(&cd, None, &[roses, exact], &|id| id == 37654011);
        assert_eq!(id.candidates.iter().map(|c| c.release.id).collect::<Vec<_>>(), vec![4]);
        // Meer dan 10 s verschil blijft een andere cd.
        let other = rel(5, &[("1", "3:34"), ("2", "4:16"), ("3", "4:46"), ("4", "4:09")]);
        assert!(identify(&cd, None, &[other], &|_| false).chosen.is_none());
    }

    #[test]
    fn release_file_and_folder() {
        assert_eq!(parse_release_file("https://www.discogs.com/release/864054-The-Cardigans-Sick-Tired"), Some(864054));
        assert_eq!(parse_release_file("https://www.discogs.com/nl/release/864054"), Some(864054));
        assert_eq!(parse_release_file(" r864054\n"), Some(864054));
        assert_eq!(parse_release_file("geen link"), None);
        let dir = tempfile::tempdir().unwrap();
        for (name, link) in [("Andere cd", "https://www.discogs.com/release/1"), ("Cardigans DADC", "https://www.discogs.com/release/864054-x")] {
            std::fs::create_dir_all(dir.path().join(name)).unwrap();
            std::fs::write(dir.path().join(name).join(RELEASE_FILE), link).unwrap();
        }
        assert_eq!(find_matrix_folder(dir.path(), 864054), Some(dir.path().join("Cardigans DADC")));
        assert_eq!(find_matrix_folder(dir.path(), 5), None);
    }
}
