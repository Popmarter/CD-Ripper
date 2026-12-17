//! Lokale index van de Discogs-datadump (CC0): alleen de cd-uitgaven.
//!
//! De maandelijkse dump `discogs_JJJJMMDD_releases.xml.gz` wordt in één keer doorgelezen
//! (zonder uitpakken op schijf). Elke cd-uitgave komt als één JSON-regel in
//! `cd_releases.jsonl`; `keys.tsv` is een gesorteerde lijst "sleutel<TAB>positie" om snel
//! op barcode (`b:`), catalogusnummer (`c:`), master (`m:`) en uitgave (`r:`) te zoeken.

use anyhow::Context;
use quick_xml::events::{BytesStart, Event};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

const RELEASES: &str = "cd_releases.jsonl";
const KEYS: &str = "keys.tsv";
const META: &str = "meta.json";

/// Alleen letters en cijfers, hoofdletters (voor catalogusnummers).
pub fn norm(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

fn digits(s: &str) -> String {
    s.chars().filter(char::is_ascii_digit).collect()
}

/// Wat de import over zichzelf bewaart.
pub fn status(dir: &Path) -> Option<Value> {
    let meta = std::fs::read_to_string(dir.join(META)).ok()?;
    let ok = dir.join(RELEASES).exists() && dir.join(KEYS).exists();
    serde_json::from_str::<Value>(&meta).ok().filter(|_| ok)
}

#[derive(Default)]
struct Rel {
    id: u64,
    master: u64,
    title: String,
    artists: Vec<String>,
    labels: Vec<Value>,
    formats: Vec<Value>,
    country: String,
    released: String,
    notes: String,
    tracks: Vec<Value>,
    identifiers: Vec<Value>,
    companies: Vec<Value>,
}

fn attr(e: &BytesStart, name: &[u8]) -> String {
    e.attributes()
        .flatten()
        .find(|a| a.key.as_ref() == name)
        .and_then(|a| a.unescape_value().ok().map(|v| v.into_owned()))
        .unwrap_or_default()
}

/// Leest de dump (`.xml.gz` of `.xml`) en schrijft de index naar `dir`.
/// `progress(gelezen bytes van het bronbestand, totaal, cd's tot nu toe)`.
pub fn import(src: &Path, dir: &Path, cancel: &std::sync::atomic::AtomicBool, progress: &mut dyn FnMut(u64, u64, u64)) -> anyhow::Result<u64> {
    std::fs::create_dir_all(dir).with_context(|| format!("map {} maken", dir.display()))?;
    let total = std::fs::metadata(src)?.len();
    let file = std::fs::File::open(src).with_context(|| format!("{} openen", src.display()))?;
    let counted = CountingReader { inner: file, n: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0)) };
    let read_bytes = counted.n.clone();
    let gz = src.extension().is_some_and(|e| e.eq_ignore_ascii_case("gz"));
    let inner: Box<dyn Read> = if gz { Box::new(flate2::read::MultiGzDecoder::new(BufReader::with_capacity(1 << 20, counted))) } else { Box::new(counted) };
    let mut xml = quick_xml::Reader::from_reader(BufReader::with_capacity(1 << 20, inner));
    xml.config_mut().trim_text(true);

    let tmp = dir.join(format!("{RELEASES}.tmp"));
    let mut out = BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp)?);
    let mut offset: u64 = 0;
    let mut keys: Vec<(String, u64)> = Vec::new();
    let mut count: u64 = 0;

    let mut buf = Vec::new();
    let mut path: Vec<Vec<u8>> = Vec::new();
    let mut rel: Option<Rel> = None;
    let mut text = String::new();
    let mut track = (String::new(), String::new(), String::new());
    let mut company = (String::new(), String::new());
    let mut format: Option<Value> = None;
    let mut last = std::time::Instant::now();

    loop {
        let ev = xml.read_event_into(&mut buf).context("dump lezen")?;
        match ev {
            Event::Start(e) => {
                let name = e.name().as_ref().to_vec();
                match name.as_slice() {
                    b"release" if path.is_empty() || path.last().map(|p| p.as_slice()) == Some(b"releases") => {
                        rel = Some(Rel { id: attr(&e, b"id").parse().unwrap_or(0), ..Default::default() });
                    }
                    b"format" if rel.is_some() => {
                        format = Some(json!({ "name": attr(&e, b"name"), "qty": attr(&e, b"qty"), "text": attr(&e, b"text"), "descriptions": [] }));
                    }
                    b"track" => track = Default::default(),
                    b"company" => company = Default::default(),
                    _ => {}
                }
                path.push(name);
                text.clear();
            }
            Event::Empty(e) => {
                if let Some(r) = rel.as_mut() {
                    match e.name().as_ref() {
                        b"label" => r.labels.push(json!({ "name": attr(&e, b"name"), "catno": attr(&e, b"catno") })),
                        b"identifier" => r.identifiers.push(json!({ "type": attr(&e, b"type"), "value": attr(&e, b"value"), "description": attr(&e, b"description") })),
                        b"format" => r.formats.push(json!({ "name": attr(&e, b"name"), "qty": attr(&e, b"qty"), "text": attr(&e, b"text"), "descriptions": [] })),
                        _ => {}
                    }
                }
            }
            Event::Text(t) => text.push_str(&t.unescape().unwrap_or_default()),
            Event::CData(t) => text.push_str(&String::from_utf8_lossy(&t)),
            Event::End(e) => {
                let name = e.name().as_ref().to_vec();
                let parent = path.len().checked_sub(2).and_then(|i| path.get(i)).cloned().unwrap_or_default();
                if let Some(r) = rel.as_mut() {
                    let t = text.trim();
                    match (parent.as_slice(), name.as_slice()) {
                        (b"release", b"title") => r.title = t.to_string(),
                        (b"release", b"country") => r.country = t.to_string(),
                        (b"release", b"released") => r.released = t.to_string(),
                        (b"release", b"notes") => r.notes = t.to_string(),
                        (b"release", b"master_id") => r.master = t.parse().unwrap_or(0),
                        (b"artist", b"name") if path.len() >= 3 && path[path.len() - 3] == b"artists" => r.artists.push(t.to_string()),
                        (b"descriptions", b"description") => {
                            if let Some(f) = format.as_mut() {
                                f["descriptions"].as_array_mut().unwrap().push(Value::String(t.to_string()));
                            }
                        }
                        (b"track", b"position") => track.0 = t.to_string(),
                        (b"track", b"title") => track.1 = t.to_string(),
                        (b"track", b"duration") => track.2 = t.to_string(),
                        (b"company", b"name") => company.0 = t.to_string(),
                        (b"company", b"entity_type_name") => company.1 = t.to_string(),
                        _ => {}
                    }
                    match name.as_slice() {
                        b"format" => {
                            if let Some(f) = format.take() {
                                r.formats.push(f);
                            }
                        }
                        b"track" if parent.as_slice() == b"tracklist" => r.tracks.push(json!([track.0, track.1, track.2])),
                        b"company" => r.companies.push(json!({ "name": company.0, "entity_type_name": company.1 })),
                        _ => {}
                    }
                }
                if name.as_slice() == b"release" && path.len() <= 2 {
                    if let Some(r) = rel.take() {
                        let is_cd = r.formats.iter().any(|f| f["name"].as_str().is_some_and(|n| n == "CD" || n == "CDr" || n == "SACD" || n == "Hybrid"));
                        if is_cd && r.id > 0 {
                            write_release(&r, offset, &mut keys, &mut out, &mut offset)?;
                            count += 1;
                        }
                    }
                }
                path.pop();
                text.clear();
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
        if last.elapsed().as_millis() > 500 {
            last = std::time::Instant::now();
            progress(read_bytes.load(std::sync::atomic::Ordering::Relaxed), total, count);
            if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                drop(out);
                let _ = std::fs::remove_file(&tmp);
                anyhow::bail!("import gestopt");
            }
        }
    }
    out.flush()?;
    drop(out);
    progress(total, total, count);

    // Sleutels sorteren en wegschrijven.
    keys.sort_unstable();
    keys.dedup();
    let ktmp = dir.join(format!("{KEYS}.tmp"));
    {
        let mut k = BufWriter::with_capacity(1 << 20, std::fs::File::create(&ktmp)?);
        for (key, off) in &keys {
            writeln!(k, "{key}\t{off}")?;
        }
        k.flush()?;
    }
    std::fs::rename(&tmp, dir.join(RELEASES))?;
    std::fs::rename(&ktmp, dir.join(KEYS))?;
    let name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let meta = json!({ "source": name, "releases": count, "imported": chrono::Local::now().format("%d-%m-%Y %H:%M").to_string() });
    std::fs::write(dir.join(META), serde_json::to_string_pretty(&meta)?)?;
    Ok(count)
}

fn write_release(r: &Rel, start: u64, keys: &mut Vec<(String, u64)>, out: &mut impl Write, offset: &mut u64) -> anyhow::Result<()> {
    let v = json!({
        "id": r.id, "master_id": r.master, "title": r.title, "artists": r.artists, "labels": r.labels,
        "formats": r.formats, "country": r.country, "released": r.released, "notes": r.notes,
        "tracklist": r.tracks, "identifiers": r.identifiers, "companies": r.companies,
    });
    let line = serde_json::to_string(&v)?;
    out.write_all(line.as_bytes())?;
    out.write_all(b"\n")?;
    *offset += line.len() as u64 + 1;
    keys.push((format!("r:{}", r.id), start));
    if r.master > 0 {
        keys.push((format!("m:{}", r.master), start));
    }
    for l in &r.labels {
        let c = norm(l["catno"].as_str().unwrap_or(""));
        if c.len() >= 3 && c != "NONE" {
            keys.push((format!("c:{c}"), start));
        }
    }
    for i in &r.identifiers {
        if i["type"].as_str().is_some_and(|t| t.eq_ignore_ascii_case("Barcode")) {
            let d = digits(i["value"].as_str().unwrap_or(""));
            if d.len() >= 8 {
                keys.push((format!("b:{}", d.trim_start_matches('0')), start));
            }
        }
    }
    Ok(())
}

struct CountingReader<R> {
    inner: R,
    n: std::sync::Arc<std::sync::atomic::AtomicU64>,
}
impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let k = self.inner.read(buf)?;
        self.n.fetch_add(k as u64, std::sync::atomic::Ordering::Relaxed);
        Ok(k)
    }
}

/// Alle uitgaven bij deze sleutels (`b:…`, `c:…`, `m:…`, `r:…`), hoogstens `max`.
pub fn lookup(dir: &Path, keys: &[String], max: usize) -> anyhow::Result<Vec<Value>> {
    lookup_files(dir, RELEASES, KEYS, keys, max).context("Discogs-data niet gevonden; importeer eerst de dump")
}

/// Zoeken in een index (`releases`: JSON-regels, `keys`: gesorteerd "sleutel<TAB>positie").
pub(crate) fn lookup_files(dir: &Path, releases: &str, keys_file: &str, keys: &[String], max: usize) -> anyhow::Result<Vec<Value>> {
    let mut kf = std::fs::File::open(dir.join(keys_file))?;
    let len = kf.metadata()?.len();
    let mut offsets: Vec<u64> = Vec::new();
    for key in keys {
        let key = match key.split_once(':') {
            Some(("b", d)) => format!("b:{}", digits(d).trim_start_matches('0')),
            Some(("c", c)) => format!("c:{}", norm(c)),
            _ => key.clone(),
        };
        for off in find_key(&mut kf, len, &key)? {
            if !offsets.contains(&off) {
                offsets.push(off);
            }
        }
    }
    offsets.truncate(max);
    let mut rf = BufReader::new(std::fs::File::open(dir.join(releases))?);
    let mut out = Vec::new();
    for off in offsets {
        rf.seek(SeekFrom::Start(off))?;
        let mut line = String::new();
        rf.read_line(&mut line)?;
        if let Ok(v) = serde_json::from_str::<Value>(&line) {
            out.push(v);
        }
    }
    Ok(out)
}

/// Binair zoeken in het gesorteerde sleutelbestand; geeft alle posities bij `key`.
fn find_key(f: &mut std::fs::File, len: u64, key: &str) -> anyhow::Result<Vec<u64>> {
    // Zoek de eerste regel waarvan de sleutel >= key.
    let (mut lo, mut hi) = (0u64, len);
    while lo < hi {
        let mid = (lo + hi) / 2;
        let (start, line) = line_at(f, mid)?;
        match line {
            Some(l) if l.split('\t').next().unwrap_or("") < key => lo = start + l.len() as u64 + 1,
            _ => hi = mid,
        }
    }
    // Vanaf `lo` (begin van een regel of daarbinnen) de passende regels lezen.
    let (start, _) = line_at(f, lo)?;
    f.seek(SeekFrom::Start(start))?;
    let mut r = BufReader::new(&mut *f);
    let mut out = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        if r.read_line(&mut line)? == 0 {
            break;
        }
        let l = line.trim_end();
        let (k, off) = l.split_once('\t').unwrap_or((l, "0"));
        if k < key {
            continue;
        }
        if k != key {
            break;
        }
        out.push(off.parse().unwrap_or(0));
        if out.len() >= 2000 {
            break;
        }
    }
    Ok(out)
}

/// De regel die op of na positie `pos` begint (eerst naar het volgende regelbegin).
fn line_at(f: &mut std::fs::File, pos: u64) -> anyhow::Result<(u64, Option<String>)> {
    let mut start = pos;
    if pos > 0 {
        f.seek(SeekFrom::Start(pos - 1))?;
        let mut r = BufReader::new(&mut *f);
        let mut skip = Vec::new();
        let n = r.read_until(b'\n', &mut skip)?;
        start = pos - 1 + n as u64;
    }
    f.seek(SeekFrom::Start(start))?;
    let mut r = BufReader::new(&mut *f);
    let mut line = String::new();
    if r.read_line(&mut line)? == 0 {
        return Ok((start, None));
    }
    Ok((start, Some(line.trim_end_matches('\n').to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<releases>
<release id="26453678" status="Accepted"><artists><artist><id>1</id><name>Joan Baez</name></artist></artists><title>Live</title>
<labels><label name="Epic" catno="EPC 463390 2" id="1"/></labels>
<formats><format name="CD" qty="1" text=""><descriptions><description>Album</description></descriptions></format></formats>
<country>Europe</country><released>1991</released><notes>Memory Pop Shop catalogue "Spring 1991" inside.</notes>
<master_id is_main_release="false">555</master_id>
<tracklist><track><position>1</position><title>The Boxer</title><duration>4:16</duration></track></tracklist>
<identifiers><identifier type="Barcode" value="5 099746 339029"/><identifier type="Matrix / Runout" value="CDEPC-463390 12 B7 MASTERED BY DADC AUSTRIA"/></identifiers>
<companies><company><id>9</id><name>DADC Austria</name><entity_type>17</entity_type><entity_type_name>Pressed By</entity_type_name></company></companies>
</release>
<release id="1" status="Accepted"><title>Vinyl</title><formats><format name="Vinyl" qty="1" text=""/></formats><master_id>555</master_id></release>
<release id="10362254" status="Accepted"><title>Live</title><labels><label name="Epic" catno="EPC 463390 2"/></labels><formats><format name="CD" qty="1" text=""/></formats><country>Europe</country><released>1989</released><master_id>555</master_id>
<identifiers><identifier type="Barcode" value="5099746339029"/><identifier type="Matrix / Runout" value="CDEPC-463390 12 B1 MASTERED BY DADC AUSTRIA"/></identifiers></release>
</releases>"#;

    #[test]
    fn import_and_lookup() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("discogs_20261201_releases.xml");
        std::fs::write(&src, SAMPLE).unwrap();
        let out = d.path().join("idx");
        let n = import(&src, &out, &std::sync::atomic::AtomicBool::new(false), &mut |_, _, _| {}).unwrap();
        assert_eq!(n, 2);
        let by_bar = lookup(&out, &["b:5099746339029".into()], 50).unwrap();
        assert_eq!(by_bar.len(), 2);
        let by_master = lookup(&out, &["m:555".into()], 50).unwrap();
        assert_eq!(by_master.len(), 2);
        let by_cat = lookup(&out, &["c:EPC 463390 2".into()], 50).unwrap();
        assert_eq!(by_cat.len(), 2);
        let one = lookup(&out, &["r:26453678".into()], 50).unwrap();
        assert_eq!(one[0]["identifiers"][1]["value"], "CDEPC-463390 12 B7 MASTERED BY DADC AUSTRIA");
        assert_eq!(one[0]["companies"][0]["entity_type_name"], "Pressed By");
        assert_eq!(one[0]["artists"][0], "Joan Baez");
        assert_eq!(one[0]["tracklist"][0][1], "The Boxer");
        assert!(one[0]["notes"].as_str().unwrap().contains("Spring 1991"));
        assert!(lookup(&out, &["r:1".into()], 50).unwrap().is_empty());
        assert!(lookup(&out, &["c:XYZ".into()], 50).unwrap().is_empty());
        assert!(status(&out).is_some());
    }

    #[test]
    fn import_gz() {
        use std::io::Write;
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("discogs_20261201_releases.xml.gz");
        let mut enc = flate2::write::GzEncoder::new(std::fs::File::create(&src).unwrap(), flate2::Compression::fast());
        enc.write_all(SAMPLE.as_bytes()).unwrap();
        enc.finish().unwrap();
        let out = d.path().join("idx");
        assert_eq!(import(&src, &out, &std::sync::atomic::AtomicBool::new(false), &mut |_, _, _| {}).unwrap(), 2);
        assert_eq!(lookup(&out, &["m:555".into()], 50).unwrap().len(), 2);
    }
}
