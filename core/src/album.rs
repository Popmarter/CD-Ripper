//! Na de keuze van de Discogs-uitgave: losse tracks taggen (met hoes),
//! mappen en bestanden hernoemen, en de cue-sheet van de image aanvullen.
//! De image zelf krijgt geen tags.

use crate::discogs::Release;
use crate::pipeline::{self, DiscInfo, RipResult};
use serde::Serialize;
use std::path::{Path, PathBuf};

/// Wat er vaststaat over het album.
#[derive(Debug, Clone, Serialize)]
pub struct AlbumData {
    pub artist: String,
    pub album: String,
    pub year: u32,
    /// Alleen bij een zekere keuze: label, cat.nr., land, barcode.
    pub label: String,
    pub catno: String,
    pub country: String,
    pub barcode: String,
    pub release_id: u64,
    pub master_id: u64,
    pub genre: String,
    /// Titel en artiest per track (leeg als onbekend).
    pub titles: Vec<(String, String)>,
}

impl AlbumData {
    /// `sure = false`: alleen gegevens die voor elke variant gelden.
    pub fn from_release(r: &Release, sure: bool, master_year: u32, cd_tracks: usize) -> Self {
        let titles = if r.tracks.len() == cd_tracks {
            r.tracks.iter().map(|t| (t.title.clone(), t.artist.clone())).collect()
        } else {
            vec![(String::new(), String::new()); cd_tracks]
        };
        let year = if sure && r.year > 0 { r.year } else if master_year > 0 { master_year } else { r.year };
        Self {
            artist: r.artist.clone(),
            album: r.title.clone(),
            year,
            label: if sure { r.label() } else { String::new() },
            catno: if sure { r.catno() } else { String::new() },
            country: if sure { r.country.clone() } else { String::new() },
            barcode: if sure { r.barcodes().first().cloned().unwrap_or_default() } else { String::new() },
            release_id: if sure { r.id } else { 0 },
            master_id: r.master_id,
            genre: r.genres.first().cloned().unwrap_or_default(),
            titles,
        }
    }

    /// `Artiest\Jaar - Album [Cat.nr.]`
    pub fn folder(&self) -> PathBuf {
        let mut name = String::new();
        if self.year > 0 {
            name.push_str(&format!("{} - ", self.year));
        }
        name.push_str(&self.album);
        if !self.catno.is_empty() && !self.catno.eq_ignore_ascii_case("none") {
            name.push_str(&format!(" [{}]", self.catno));
        }
        PathBuf::from(safe(&self.artist)).join(safe(&name))
    }
}

/// Maakt een geldige Windows-bestandsnaam.
pub fn safe(s: &str) -> String {
    let mut out: String = s
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    while out.ends_with(['.', ' ']) {
        out.pop();
    }
    let out = out.trim().to_string();
    if out.is_empty() { "_".into() } else { out }
}

/// Een map die nog niet bestaat: `p`, of `p (2)`, `p (3)`, ...
fn free_dir(p: &Path) -> PathBuf {
    if !p.exists() {
        return p.to_path_buf();
    }
    (2..)
        .map(|n| PathBuf::from(format!("{} ({n})", p.display())))
        .find(|c| !c.exists())
        .unwrap()
}

fn move_dir(from: &Path, to: &Path) -> anyhow::Result<()> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::rename(from, to)?;
    // Lege tijdelijke bovenmap opruimen is niet nodig: de rip-map staat
    // direct in de hoofdmap.
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct Applied {
    pub image_dir: PathBuf,
    pub tracks_dir: PathBuf,
}

/// Tagt de tracks, hernoemt alles en verplaatst de mappen naar
/// `<hoofdmap>\Artiest\Jaar - Album [Cat.nr.]`.
pub fn apply(
    info: &DiscInfo,
    res: &RipResult,
    data: &AlbumData,
    cover: Option<&[u8]>,
    image_base: &Path,
    tracks_base: &Path,
) -> anyhow::Result<Applied> {
    let n = res.tracks.len();
    // Tracks taggen en hernoemen (in de huidige map).
    for (i, t) in res.tracks.iter().enumerate() {
        let (title, track_artist) = data.titles.get(i).cloned().unwrap_or_default();
        let title = if title.is_empty() { format!("Track {:02}", t.number) } else { title };
        let artist = if track_artist.is_empty() { data.artist.clone() } else { track_artist };
        let isrc = info.tracks.get(i).and_then(|x| x.isrc.clone()).unwrap_or_default();
        let mut tags = vec![
            ("TITLE", title.clone()),
            ("ARTIST", artist),
            ("ALBUMARTIST", data.artist.clone()),
            ("ALBUM", data.album.clone()),
            ("TRACKNUMBER", t.number.to_string()),
            ("TRACKTOTAL", n.to_string()),
            ("DATE", if data.year > 0 { data.year.to_string() } else { String::new() }),
            ("GENRE", data.genre.clone()),
            ("LABEL", data.label.clone()),
            ("CATALOGNUMBER", data.catno.clone()),
            ("RELEASECOUNTRY", data.country.clone()),
            ("BARCODE", data.barcode.clone()),
            ("MEDIA", "CD".into()),
            ("ISRC", isrc),
            ("DISCOGS_RELEASE_ID", if data.release_id > 0 { data.release_id.to_string() } else { String::new() }),
            ("DISCOGS_MASTER_ID", if data.master_id > 0 { data.master_id.to_string() } else { String::new() }),
        ];
        tags.retain(|(_, v)| !v.is_empty());
        let tags: Vec<(String, String)> = tags.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        let from = res.tracks_dir.join(&t.file);
        crate::flac::retag_file(&from, &tags, cover)?;
        let new_name = format!("{:02} - {}.flac", t.number, safe(&title));
        if new_name != t.file {
            std::fs::rename(&from, res.tracks_dir.join(&new_name))?;
        }
    }

    // Image: bestanden hernoemen, cue aanvullen met artiest en titels.
    let base_name = safe(&format!("{} - {}", data.artist, data.album));
    let image_name = format!("{base_name}.flac");
    let img = &res.image_dir;
    std::fs::rename(img.join(pipeline::IMAGE_FLAC), img.join(&image_name))?;
    let mut cue = String::new();
    cue.push_str(&format!("PERFORMER \"{}\"\n", cue_text(&data.artist)));
    cue.push_str(&format!("TITLE \"{}\"\n", cue_text(&data.album)));
    if data.year > 0 {
        cue.push_str(&format!("REM DATE {}\n", data.year));
    }
    for line in pipeline::image_cue(info, &image_name).lines() {
        cue.push_str(line);
        cue.push('\n');
        if let Some(num) = line.trim().strip_prefix("TRACK ").and_then(|r| r.split(' ').next()?.parse::<usize>().ok()) {
            let idx = info.tracks.iter().position(|t| t.number as usize == num).unwrap_or(0);
            if let Some((title, artist)) = data.titles.get(idx) {
                if !title.is_empty() {
                    cue.push_str(&format!("    TITLE \"{}\"\n", cue_text(title)));
                }
                let performer = if artist.is_empty() { &data.artist } else { artist };
                cue.push_str(&format!("    PERFORMER \"{}\"\n", cue_text(performer)));
            }
        }
    }
    std::fs::write(img.join(format!("{base_name}.cue")), cue)?;
    std::fs::remove_file(img.join(pipeline::IMAGE_CUE))?;
    std::fs::rename(img.join(pipeline::IMAGE_LOG), img.join(format!("{base_name}.log")))?;

    // Mappen verplaatsen.
    let folder = data.folder();
    let image_dir = free_dir(&image_base.join(&folder));
    let tracks_dir = free_dir(&tracks_base.join(&folder));
    move_dir(&res.image_dir, &image_dir)?;
    move_dir(&res.tracks_dir, &tracks_dir)?;
    Ok(Applied { image_dir, tracks_dir })
}

fn cue_text(s: &str) -> String {
    s.replace('"', "'")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discogs::{Identifier, Track};

    fn release() -> Release {
        Release {
            id: 3955589,
            master_id: 77,
            artist: "Joan Baez".into(),
            title: "Live In Europe".into(),
            year: 1989,
            country: "Europe".into(),
            labels: vec![("Epic".into(), "EPC 463390 2".into())],
            identifiers: vec![Identifier { kind: "Barcode".into(), value: "5099746339029".into(), description: String::new() }],
            tracks: vec![
                Track { title: "One: Two?".into(), ..Default::default() },
                Track { title: "B".into(), artist: "Guest".into(), ..Default::default() },
                Track { title: "C".into(), ..Default::default() },
            ],
            genres: vec!["Folk".into()],
            ..Default::default()
        }
    }

    #[test]
    fn folder_names() {
        let d = AlbumData::from_release(&release(), true, 1983, 3);
        assert_eq!(d.folder(), PathBuf::from("Joan Baez").join("1989 - Live In Europe [EPC 463390 2]"));
        let d = AlbumData::from_release(&release(), false, 1983, 3);
        assert_eq!(d.folder(), PathBuf::from("Joan Baez").join("1983 - Live In Europe"));
        assert!(d.barcode.is_empty() && d.release_id == 0);
        assert_eq!(safe("AC/DC: Live?. "), "AC_DC_ Live_");
    }

    #[test]
    fn apply_on_demo_rip() {
        use crate::drive::sim::SimDrive;
        let mut d = SimDrive::demo();
        d.delay = std::time::Duration::ZERO;
        let off = pipeline::drive_offset(&d).unwrap();
        let info = pipeline::inspect(&mut d, off).unwrap();
        let root = tempfile::tempdir().unwrap();
        let (img_base, trk_base) = (root.path().join("Images"), root.path().join("Tracks"));
        let opts = crate::rip::RipOptions { cache_flush_sectors: 20, ..Default::default() };
        let res = pipeline::rip(&mut d, &info, &img_base.join("tmp"), &trk_base.join("tmp"), &opts, &mut |_, _, _| {})
            .unwrap();
        let data = AlbumData::from_release(&release(), true, 0, 3);
        let a = apply(&info, &res, &data, Some(&[0xFF, 0xD8, 0, 1]), &img_base, &trk_base).unwrap();
        let expect = img_base.join("Joan Baez").join("1989 - Live In Europe [EPC 463390 2]");
        assert_eq!(a.image_dir, expect);
        assert!(expect.join("Joan Baez - Live In Europe.flac").exists());
        assert!(expect.join("Joan Baez - Live In Europe.log").exists());
        let cue = std::fs::read_to_string(expect.join("Joan Baez - Live In Europe.cue")).unwrap();
        assert!(cue.contains("FILE \"Joan Baez - Live In Europe.flac\" WAVE"));
        assert!(cue.contains("  TRACK 02 AUDIO\n    TITLE \"B\"\n    PERFORMER \"Guest\""), "{cue}");
        let t1 = a.tracks_dir.join("01 - One_ Two_.flac");
        let tags = crate::flac::read_tags(&t1).unwrap();
        assert!(tags.contains(&("TITLE".into(), "One: Two?".into())));
        assert!(tags.contains(&("CATALOGNUMBER".into(), "EPC 463390 2".into())));
        assert!(tags.contains(&("DISCOGS_RELEASE_ID".into(), "3955589".into())));
        assert!(!img_base.join("tmp").exists());
    }
}
