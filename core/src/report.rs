//! De drie verslagen naast de rip: rip.txt, dynamic-range.txt en lufs.txt.
//!
//! Stijl (wens van de gebruiker): rustig, geen uitlijning met spaties of
//! tabs, vaste blokken en regels "Naam: waarde".

use crate::pipeline::{DiscInfo, RipResult};
use crate::rip::RipReport;
use crate::toc::msf;

pub const RIP_FILE: &str = "rip.txt";
pub const DR_FILE: &str = "dynamic-range.txt";
pub const LUFS_FILE: &str = "lufs.txt";

/// Wat over de cd bekend is uit de Discogs-collectie (leeg als niet herkend).
#[derive(Debug, Clone, Default)]
pub struct AboutDisc {
    /// "Artiest - Titel".
    pub album: String,
    pub release_id: Option<u64>,
    /// "Label catalogusnummer".
    pub label: String,
}

fn comma(v: f64, decimals: usize) -> String {
    if v.is_finite() {
        format!("{v:.decimals$}").replace('.', ",")
    } else {
        "stilte".to_string()
    }
}

fn duration(seconds: u64) -> String {
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

fn header(s: &mut String, title: &str, about: &AboutDisc, extra: &[String]) {
    let now = chrono::Local::now().format("%d-%m-%Y %H:%M");
    s.push_str(&format!("CD-Ripper {}\n{title}, {now}\n\nCD\n", env!("CARGO_PKG_VERSION")));
    s.push_str(&format!("Album: {}\n", if about.album.is_empty() { "niet herkend in de Discogs-collectie" } else { &about.album }));
    if let Some(id) = about.release_id {
        s.push_str(&format!("Discogs-release: {id}\n"));
    }
    if !about.label.is_empty() {
        s.push_str(&format!("Label: {}\n", about.label));
    }
    for e in extra {
        s.push_str(e);
        s.push('\n');
    }
}

fn database(found: bool, status: &str, accurate: usize, n: usize) -> String {
    if found {
        format!("{accurate} van {n} tracks accuraat")
    } else if status.contains("niet in de database") {
        "niet in de database".to_string()
    } else {
        "niet bereikbaar".to_string()
    }
}

/// De volledige foutmelding als een database niet bereikbaar was.
fn database_error(found: bool, status: &str) -> Option<&str> {
    (!found && !status.contains("niet in de database")).then_some(status)
}

pub fn rip_txt(info: &DiscInfo, report: &RipReport, res: &RipResult, about: &AboutDisc) -> String {
    let mut s = String::new();
    let mut extra = vec![
        format!("Station: {}", info.drive),
        format!("Read-offset: {:+} ({})", info.offset, info.offset_source),
    ];
    if let Some(mcn) = &info.mcn {
        extra.push(format!("Barcode: {mcn}"));
    }
    header(&mut s, "Ripverslag", about, &extra);

    let n = res.tracks.len();
    let ar = res.tracks.iter().filter(|t| t.ar.accurate()).count();
    let ct = res.tracks.iter().filter(|t| t.ctdb.accurate()).count();
    s.push_str("\nUITSLAG\n");
    s.push_str(if res.accurate {
        "Alle tracks accuraat geript, geen leesfouten.\n"
    } else if report.is_clean() {
        "Geen leesfouten, maar niet elke track is door AccurateRip of CTDB bevestigd.\n"
    } else {
        "Er zijn leesfouten. Deze rip is mogelijk niet exact.\n"
    });
    s.push_str(&format!("AccurateRip: {}\n", database(res.ar_found, &res.ar_status, ar, n)));
    s.push_str(&format!("CTDB: {}\n", database(res.ctdb_found, &res.ctdb_status, ct, n)));
    s.push_str(&format!("Duur: {}\n", duration(res.seconds)));

    s.push_str("\nTRACKS\n");
    for t in &res.tracks {
        let state = if t.suspicious > 0 {
            format!("{} verdachte sector(en)", t.suspicious)
        } else if t.ar.accurate() || t.ctdb.accurate() {
            "accuraat".to_string()
        } else {
            "niet bevestigd".to_string()
        };
        let ar = if !res.ar_found {
            "AccurateRip -".to_string()
        } else if t.ar.accurate() {
            format!("AccurateRip {}", t.ar.confidence)
        } else {
            "AccurateRip niet accuraat".to_string()
        };
        let ct = if !res.ctdb_found {
            "CTDB -".to_string()
        } else if t.ctdb.accurate() {
            format!("CTDB {}", t.ctdb.confidence)
        } else {
            "CTDB niet accuraat".to_string()
        };
        s.push_str(&format!("Track {}: {state}, Copy CRC {}, {ar}, {ct}\n", t.number, t.crc));
    }

    s.push_str("\nDETAILS\n");
    s.push_str(&format!("CRC hele cd: {}\n", res.disc_crc));
    s.push_str(&format!("AccurateRip-ID: {}\n", info.ids.short()));
    s.push_str(&format!("CTDB-CRC: {}\n", res.ctdb_crc));
    for (t, r) in info.tracks.iter().zip(&res.tracks) {
        if t.pregap > 0 {
            s.push_str(&format!("Pauze voor track {}: {}\n", t.number, msf(t.pregap)));
        }
        if let Some(isrc) = &t.isrc {
            s.push_str(&format!("ISRC track {}: {isrc}\n", t.number));
        }
        if t.pre_emphasis {
            s.push_str(&format!("Pre-emphasis: track {}\n", t.number));
        }
        s.push_str(&format!("AccurateRip track {}: v1 {}, v2 {}\n", r.number, r.ar_v1, r.ar_v2));
    }
    if let Some(e) = database_error(res.ar_found, &res.ar_status) {
        s.push_str(&format!("Melding AccurateRip: {e}\n"));
    }
    if let Some(e) = database_error(res.ctdb_found, &res.ctdb_status) {
        s.push_str(&format!("Melding CTDB: {e}\n"));
    }
    if !info.subchannel_ok {
        s.push_str("Subkanaal: niet volledig leesbaar, pauzes mogelijk onbekend\n");
    }
    s.push_str(&format!("Opnieuw gelezen en hersteld: {} sector(en)\n", report.corrected_sectors.len()));
    s.push_str(&format!("Verdachte sectoren: {}\n", report.suspicious_sectors.len()));
    if !report.suspicious_sectors.is_empty() {
        let list: Vec<String> = report.suspicious_sectors.iter().map(|l| msf(i64::from(*l))).collect();
        s.push_str(&format!("Plaats verdachte sectoren: {}\n", list.join(", ")));
    }
    s.push_str(&format!("Extra lezingen: {}\n", report.extra_reads));

    s.push_str(
        "\nHOE IS DIT BEPAALD\n\
         De cd wordt twee keer volledig gelezen en vergeleken.\n\
         Wat verschilt, wordt opnieuw gelezen tot twee lezingen gelijk zijn.\n\
         De read-offset komt uit de lijst van AccurateRip.\n\
         Buiten de cd wordt niet gelezen; daar staat stilte.\n\
         Pauzes, ISRC-codes en de barcode komen uit het subkanaal van de cd.\n\
         Per track wordt de uitkomst vergeleken met AccurateRip en CTDB.\n\
         Elk FLAC-bestand wordt teruggelezen en moet exact dezelfde audio bevatten.\n\
         \nVERGELIJKING MET EXACT AUDIO COPY\n\
         Bij Joan Baez - Live in Europe was de rip bit voor bit gelijk aan EAC.\n\
         De Copy CRC en de AccurateRip-waarden worden berekend zoals in EAC.\n\
         Verschil: EAC leest elke sector twee keer, CD-Ripper de hele cd twee keer.\n\
         Verschil: CD-Ripper gebruikt geen C2-foutinformatie van het station.\n",
    );
    s
}

pub fn dr_txt(res: &RipResult, about: &AboutDisc) -> String {
    let mut s = String::new();
    header(&mut s, "Dynamic Range", about, &[]);
    s.push_str(&format!("\nUITSLAG\nAlbum: DR{}\n", res.album.dr));
    s.push_str("\nTRACKS\n");
    for t in &res.tracks {
        let l = &t.levels;
        s.push_str(&format!(
            "Track {}: DR{}, piek {} dB, RMS {} dB\n",
            t.number,
            l.dr,
            comma(l.peak_db, 2),
            comma(l.rms_db, 2)
        ));
    }
    s.push_str("\nDETAILS\n");
    s.push_str(&format!("Album gemiddelde: {}\n", comma(res.album.dr_exact, 2)));
    for t in &res.tracks {
        s.push_str(&format!("Track {} onafgerond: {}\n", t.number, comma(t.levels.dr_exact, 2)));
    }
    s.push_str(
        "\nHOE IS DIT BEPAALD\n\
         Elke track wordt verdeeld in stukken van 3 seconden.\n\
         Van de luidste 20% van die stukken wordt het gemiddelde niveau bepaald.\n\
         DR is het verschil tussen de piek en dat niveau.\n\
         Als piek telt de op een na hoogste piek, zodat een uitschieter niet beslist.\n\
         De album-DR is het gemiddelde van de tracks.\n\
         \nVERGELIJKING MET DE DR-METERS\n\
         De rekenmethode is dezelfde als die van de foobar2000 DR Meter.\n\
         Een eerdere versie gaf bij Joan Baez - Live in Europe dezelfde waarden als foobar2000.\n",
    );
    s
}

pub fn lufs_txt(res: &RipResult, about: &AboutDisc) -> String {
    let mut s = String::new();
    header(&mut s, "Luidheid", about, &[]);
    s.push_str(&format!(
        "\nUITSLAG\nAlbum: {} LUFS\nLoudness Range: {} LU\nPiek: {} dBFS\n",
        comma(res.album.lufs, 1),
        comma(res.album.lra, 1),
        comma(res.album.peak_db, 2)
    ));
    s.push_str("\nTRACKS\n");
    for t in &res.tracks {
        s.push_str(&format!(
            "Track {}: {} LUFS, LRA {} LU\n",
            t.number,
            comma(t.levels.lufs, 1),
            comma(t.levels.lra, 1)
        ));
    }
    s.push_str(
        "\nHOE IS DIT BEPAALD\n\
         Gemeten volgens de norm EBU R128.\n\
         Het geluid wordt gefilterd zoals het oor hoort.\n\
         Stille stukken tellen niet mee.\n\
         Voor het album tellen alle stukken van alle tracks samen.\n\
         Hoe dichter bij 0 LUFS, hoe luider de cd klinkt.\n\
         \nVERGELIJKING MET ANDERE METERS\n\
         Bij nagebouwde proefsignalen van de EBU kloppen de waarden binnen 0,1 LU.\n\
         ffmpeg gaf bij een proefsignaal dezelfde luidheid.\n\
         De foobar2000 DR Meter meet geen LUFS.\n",
    );
    s
}
