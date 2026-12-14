//! Read-offset automatisch bepalen uit de AccurateRip-stationslijst
//! (<http://www.accuraterip.com/driveoffsets.htm>).
//!
//! De lijst wordt op de pc van de gebruiker gedownload en bewaard in de
//! cachemap; bij een volgende keer wordt de bewaarde kopie gebruikt (en na
//! 30 dagen ververst). Lukt downloaden niet, dan blijft de oude kopie gelden.

use crate::drive::DriveModel;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

pub const OFFSETS_URL: &str = "http://www.accuraterip.com/driveoffsets.htm";
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OffsetEntry {
    /// Naam zoals in de lijst, bijvoorbeeld "ATAPI - iHAS124   F".
    pub name: String,
    pub offset: i64,
    /// Aantal inzendingen dat deze offset bevestigt (indien vermeld).
    pub submissions: Option<u32>,
}

/// Hoe de offset voor een rip is bepaald.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OffsetSource {
    Manual,
    AccurateRip { name: String, submissions: Option<u32> },
}

/// Alleen letters en cijfers, in hoofdletters: maakt "ATAPI - iHAS124   F"
/// en "ATAPI" + "iHAS124   F" vergelijkbaar.
fn key(s: &str) -> String {
    s.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_uppercase()).collect()
}

/// Haalt de tekst uit HTML-cellen (tags weg, entiteiten vereenvoudigd).
fn cell_text(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ").replace("&amp;", "&").trim().to_string()
}

/// Leest de stationstabel uit de HTML-pagina. Rijen hebben de vorm:
/// naam ("MERK - MODEL") | offset ("+6") | aantal inzendingen | percentage.
pub fn parse_offsets_html(html: &str) -> Vec<OffsetEntry> {
    let lower = html.to_ascii_lowercase();
    let mut entries = Vec::new();
    let mut pos = 0;
    while let Some(start) = lower[pos..].find("<tr") {
        let start = pos + start;
        let end = lower[start..].find("</tr").map_or(lower.len(), |e| start + e);
        let row = &html[start..end];
        let row_lower = &lower[start..end];
        let mut cells = Vec::new();
        let mut cpos = 0;
        while let Some(cs) = row_lower[cpos..].find("<td") {
            let cs = cpos + cs;
            let ce = row_lower[cs..].find("</td").map_or(row.len(), |e| cs + e);
            cells.push(cell_text(&row[cs..ce]));
            cpos = ce.max(cs + 3);
        }
        if cells.len() >= 2 && cells[0].contains(" - ") {
            let off = cells[1].trim_start_matches('+').trim();
            if let Ok(offset) = off.parse::<i64>() {
                let submissions = cells.get(2).and_then(|c| c.trim().parse().ok());
                entries.push(OffsetEntry { name: cells[0].clone(), offset, submissions });
            }
        }
        pos = end.max(start + 3);
    }
    entries
}

/// Zoekt het station in de lijst: eerst op merk + model, daarna (voor
/// stations in een USB-behuizing die een ander merk melden) alleen op
/// model, mits dat eenduidig is.
pub fn find_offset<'a>(entries: &'a [OffsetEntry], model: &DriveModel) -> Option<&'a OffsetEntry> {
    let full = key(&format!("{}{}", model.vendor, model.product));
    if let Some(e) = entries.iter().find(|e| key(&e.name) == full) {
        return Some(e);
    }
    let product = key(&model.product);
    if product.is_empty() {
        return None;
    }
    let mut hits = entries.iter().filter(|e| {
        e.name.split_once(" - ").is_some_and(|(_, m)| key(m) == product)
    });
    let first = hits.next()?;
    if hits.all(|e| e.offset == first.offset) {
        Some(first)
    } else {
        None
    }
}

/// Map waar de lijst bewaard wordt.
pub fn cache_path() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("cdrip").join("driveoffsets.htm")
}

pub fn download() -> anyhow::Result<String> {
    let body = ureq::get(OFFSETS_URL).timeout(Duration::from_secs(20)).call()?.into_string()?;
    anyhow::ensure!(!parse_offsets_html(&body).is_empty(), "de gedownloade lijst bevat geen stations");
    let path = cache_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&path, &body)?;
    Ok(body)
}

/// De lijst uit de cache, of vers gedownload als die ontbreekt of oud is
/// (of als `refresh` gevraagd wordt).
pub fn load(refresh: bool) -> anyhow::Result<Vec<OffsetEntry>> {
    let path = cache_path();
    let fresh = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < MAX_AGE);
    if refresh || !fresh {
        match download() {
            Ok(body) => return Ok(parse_offsets_html(&body)),
            Err(e) if path.exists() => {
                eprintln!("waarschuwing: offsetlijst niet bijgewerkt ({e:#}), bewaarde kopie gebruikt");
            }
            Err(e) => return Err(e.context("AccurateRip-offsetlijst downloaden mislukt")),
        }
    }
    Ok(parse_offsets_html(&std::fs::read_to_string(&path)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<html><body><table>
<tr><td><b>CD Drive</b></td><td><b>Correction Offset</b></td><td><b>Submitted By</b></td><td><b>Percentage Agree</b></td></tr>
<tr><td><font size="2">ATAPI - iHAS124   F</font></td><td><font size="2">+6</font></td><td><font size="2">1234</font></td><td>100%</td></tr>
<tr><td>PLEXTOR - DVDR   PX-716A</td><td>+30</td><td>5000</td><td>100%</td></tr>
<tr><td>HL-DT-ST - DVDRAM GH24NSB0</td><td>+6</td><td>800</td><td>99%</td></tr>
<tr><td>TSSTcorp - CDDVDW SH-S203B</td><td>+6</td><td>10</td><td>100%</td></tr>
<tr><td>Generic - DVD-ROM X</td><td>-472</td><td>3</td><td>100%</td></tr>
<tr><td>[Purged]</td><td>[Purged]</td><td></td><td></td></tr>
</table></body></html>"#;

    fn model(v: &str, p: &str) -> DriveModel {
        DriveModel { vendor: v.into(), product: p.into(), revision: "X".into() }
    }

    #[test]
    fn parses_table() {
        let e = parse_offsets_html(SAMPLE);
        assert_eq!(e.len(), 5);
        assert_eq!(e[0], OffsetEntry { name: "ATAPI - iHAS124   F".into(), offset: 6, submissions: Some(1234) });
        assert_eq!(e[4].offset, -472);
    }

    #[test]
    fn matches_vendor_and_model_ignoring_spacing() {
        let e = parse_offsets_html(SAMPLE);
        assert_eq!(find_offset(&e, &model("ATAPI", "iHAS124   F")).unwrap().offset, 6);
        assert_eq!(find_offset(&e, &model("PLEXTOR", "DVDR PX-716A")).unwrap().offset, 30);
    }

    #[test]
    fn matches_model_only_for_usb_enclosures() {
        let e = parse_offsets_html(SAMPLE);
        assert_eq!(find_offset(&e, &model("USB2.0", "DVD-ROM X")).unwrap().offset, -472);
        assert!(find_offset(&e, &model("ACME", "UNKNOWN 1")).is_none());
    }
}
