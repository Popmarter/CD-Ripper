//! Lokale index van de MusicBrainz-dump (CC0-deel `mbdump.tar.bz2`): alleen uitgaven met
//! een cd-schijfje dat een disc-ID heeft.
//!
//! De dump bevat per tabel een tekstbestand (PostgreSQL COPY: tabs, `\N` voor leeg). Eerst
//! worden alleen de benodigde tabellen uit het archief gehaald (zonder PostgreSQL), daarna
//! samengevoegd tot één JSON-regel per uitgave in `mb_releases.jsonl`, met een gesorteerde
//! sleutellijst `mb_keys.tsv`: disc-ID (`d:`), barcode (`b:`) en een grove TOC-sleutel
//! (`t:<tracks>:<leadout/750>`) om ook bijna-gelijke TOC's te vinden.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

const RELEASES: &str = "mb_releases.jsonl";
const KEYS: &str = "mb_keys.tsv";
const META: &str = "mb_meta.json";
/// Leadout in stukken van 10 seconden (750 sectoren) voor de grove TOC-sleutel.
const BUCKET: u32 = 750;

const TABLES: &[&str] = &[
    "cdtoc", "medium_cdtoc", "medium", "medium_format", "release", "artist_credit", "release_label", "label",
    "release_country", "area", "iso_3166_1", "l_release_url", "l_release_group_url", "url",
];

pub fn status(dir: &Path) -> Option<Value> {
    let meta = std::fs::read_to_string(dir.join(META)).ok()?;
    let ok = dir.join(RELEASES).exists() && dir.join(KEYS).exists();
    serde_json::from_str::<Value>(&meta).ok().filter(|_| ok)
}

/// Eén veld uit COPY-tekst: `\N` is leeg, backslash-escapes terug.
fn field(s: &str) -> Option<String> {
    if s == "\\N" {
        return None;
    }
    if !s.contains('\\') {
        return Some(s.to_string());
    }
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars();
    while let Some(c) = it.next() {
        if c == '\\' {
            match it.next() {
                Some('t') => out.push('\t'),
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some(o) => out.push(o),
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    Some(out)
}
fn num(s: &str) -> u32 {
    s.parse().unwrap_or(0)
}

/// Regel voor regel door een uitgepakte tabel.
fn each(dir: &Path, table: &str, mut f: impl FnMut(&[&str])) -> anyhow::Result<()> {
    let p = dir.join(table);
    let Ok(file) = std::fs::File::open(&p) else { return Ok(()) };
    let r = BufReader::with_capacity(1 << 20, file);
    for line in r.split(b'\n') {
        let line = line?;
        let s = String::from_utf8_lossy(&line);
        let cols: Vec<&str> = s.split('\t').collect();
        f(&cols);
    }
    Ok(())
}

struct Counting<R> {
    inner: R,
    n: Arc<AtomicU64>,
}
impl<R: Read> Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let k = self.inner.read(buf)?;
        self.n.fetch_add(k as u64, Ordering::Relaxed);
        Ok(k)
    }
}

/// Leest `mbdump.tar.bz2` (of een uitgepakte `.tar`) en schrijft de index naar `dir`.
/// `progress(gelezen bytes, totaal, uitgaven)`; uitgaven is 0 tijdens het uitpakken.
pub fn import(src: &Path, dir: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64, u64)) -> anyhow::Result<u64> {
    std::fs::create_dir_all(dir)?;
    let work = dir.join("uitpakken.tmp");
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work)?;
    let result = (|| {
        extract(src, &work, cancel, progress)?;
        build(&work, dir, src, progress)
    })();
    let _ = std::fs::remove_dir_all(&work);
    result
}

fn extract(src: &Path, work: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64, u64)) -> anyhow::Result<()> {
    let total = std::fs::metadata(src)?.len();
    let read = Arc::new(AtomicU64::new(0));
    let counted = Counting { inner: std::fs::File::open(src)?, n: read.clone() };
    let name = src.to_string_lossy().to_lowercase();
    let inner: Box<dyn Read> = if name.ends_with(".bz2") {
        Box::new(bzip2::read::MultiBzDecoder::new(BufReader::with_capacity(1 << 20, counted)))
    } else {
        Box::new(BufReader::with_capacity(1 << 20, counted))
    };
    let mut ar = tar::Archive::new(inner);
    let mut found = HashSet::new();
    let mut last = std::time::Instant::now();
    for entry in ar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.to_string_lossy().into_owned();
        let table = path.rsplit('/').next().unwrap_or("").to_string();
        if path.contains("mbdump/") && TABLES.contains(&table.as_str()) {
            let mut out = BufWriter::with_capacity(1 << 20, std::fs::File::create(work.join(&table))?);
            // Van de url-tabel alleen de Discogs-links: scheelt gigabytes.
            let only_discogs = table == "url";
            let mut r = BufReader::with_capacity(1 << 20, &mut entry);
            let mut line = Vec::new();
            loop {
                line.clear();
                if r.read_until(b'\n', &mut line)? == 0 {
                    break;
                }
                if !only_discogs || line.windows(12).any(|w| w == b"discogs.com/") {
                    out.write_all(&line)?;
                }
                if last.elapsed().as_millis() > 500 {
                    last = std::time::Instant::now();
                    progress(read.load(Ordering::Relaxed), total, 0);
                    if cancel.load(Ordering::SeqCst) {
                        anyhow::bail!("import gestopt");
                    }
                }
            }
            out.flush()?;
            found.insert(table);
        } else {
            // Tabellen die niet nodig zijn toch zelf doorlezen (anders doet tar dat stil bij de
            // volgende tabel): zo loopt de voortgang door en werkt Stoppen ook hier. Sommige
            // (track, recording) zijn gigabytes groot en kosten minuten.
            let mut buf = vec![0u8; 1 << 20];
            loop {
                if entry.read(&mut buf)? == 0 {
                    break;
                }
                if last.elapsed().as_millis() > 500 {
                    last = std::time::Instant::now();
                    progress(read.load(Ordering::Relaxed), total, 0);
                    if cancel.load(Ordering::SeqCst) {
                        anyhow::bail!("import gestopt");
                    }
                }
            }
        }
        if last.elapsed().as_millis() > 500 {
            last = std::time::Instant::now();
            progress(read.load(Ordering::Relaxed), total, 0);
            if cancel.load(Ordering::SeqCst) {
                anyhow::bail!("import gestopt");
            }
        }
    }
    for t in ["cdtoc", "medium_cdtoc", "medium", "release"] {
        if !found.contains(t) {
            anyhow::bail!("dit is niet de MusicBrainz-dump mbdump.tar.bz2 (tabel {t} ontbreekt)");
        }
    }
    Ok(())
}

struct Toc {
    discid: String,
    tracks: u32,
    leadout: u32,
    offsets: Vec<u32>,
}

fn build(work: &Path, dir: &Path, src: &Path, progress: &mut dyn FnMut(u64, u64, u64)) -> anyhow::Result<u64> {
    // cdtoc: id, discid, freedb_id, track_count, leadout_offset, track_offset, created
    let mut tocs: HashMap<u32, Toc> = HashMap::new();
    each(work, "cdtoc", |c| {
        if c.len() >= 6 {
            let offsets = c[5].trim_matches(|x| x == '{' || x == '}').split(',').filter_map(|x| x.trim().parse().ok()).collect();
            tocs.insert(num(c[0]), Toc { discid: c[1].to_string(), tracks: num(c[3]), leadout: num(c[4]), offsets });
        }
    })?;
    // medium_cdtoc: id, medium, cdtoc
    let mut med_tocs: HashMap<u32, Vec<u32>> = HashMap::new();
    each(work, "medium_cdtoc", |c| {
        if c.len() >= 3 && tocs.contains_key(&num(c[2])) {
            med_tocs.entry(num(c[1])).or_default().push(num(c[2]));
        }
    })?;
    // medium: id, release, position, format, name, …
    let mut rel_media: HashMap<u32, Vec<(u32, u32, u32)>> = HashMap::new(); // release -> (positie, formaat, medium)
    each(work, "medium", |c| {
        if c.len() >= 4 && med_tocs.contains_key(&num(c[0])) {
            rel_media.entry(num(c[1])).or_default().push((num(c[2]), num(c[3]), num(c[0])));
        }
    })?;
    let mut media_count: HashMap<u32, u32> = HashMap::new();
    each(work, "medium", |c| {
        if c.len() >= 2 && rel_media.contains_key(&num(c[1])) {
            *media_count.entry(num(c[1])).or_default() += 1;
        }
    })?;
    let mut formats: HashMap<u32, String> = HashMap::new();
    each(work, "medium_format", |c| {
        if c.len() >= 2 {
            formats.insert(num(c[0]), field(c[1]).unwrap_or_default());
        }
    })?;
    // release: id, gid, name, artist_credit, release_group, status, packaging, language, script, barcode, …
    struct Rel {
        gid: String,
        name: String,
        ac: u32,
        rg: u32,
        barcode: String,
    }
    let mut rels: HashMap<u32, Rel> = HashMap::new();
    each(work, "release", |c| {
        if c.len() >= 10 && rel_media.contains_key(&num(c[0])) {
            rels.insert(num(c[0]), Rel { gid: c[1].to_string(), name: field(c[2]).unwrap_or_default(), ac: num(c[3]), rg: num(c[4]), barcode: field(c[9]).unwrap_or_default() });
        }
    })?;
    let acs: HashSet<u32> = rels.values().map(|r| r.ac).collect();
    let mut ac_names: HashMap<u32, String> = HashMap::new();
    each(work, "artist_credit", |c| {
        if c.len() >= 2 && acs.contains(&num(c[0])) {
            ac_names.insert(num(c[0]), field(c[1]).unwrap_or_default());
        }
    })?;
    // release_label: id, release, label, catalog_number
    let mut rel_labels: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
    each(work, "release_label", |c| {
        if c.len() >= 4 && rels.contains_key(&num(c[1])) {
            rel_labels.entry(num(c[1])).or_default().push((num(c[2]), field(c[3]).unwrap_or_default()));
        }
    })?;
    let label_ids: HashSet<u32> = rel_labels.values().flatten().map(|x| x.0).collect();
    // label: id, gid, name, begin…(6), label_code (index 9)
    let mut labels: HashMap<u32, (String, String)> = HashMap::new();
    each(work, "label", |c| {
        if c.len() >= 10 && label_ids.contains(&num(c[0])) {
            labels.insert(num(c[0]), (field(c[2]).unwrap_or_default(), field(c[9]).unwrap_or_default()));
        }
    })?;
    // release_country: release, country(area), date_year, date_month, date_day
    let mut rel_country: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
    each(work, "release_country", |c| {
        if c.len() >= 5 && rels.contains_key(&num(c[0])) {
            let date = [field(c[2]), field(c[3]), field(c[4])]
                .into_iter()
                .map_while(|x| x)
                .enumerate()
                .map(|(i, v)| if i == 0 { v } else { format!("{:0>2}", v) })
                .collect::<Vec<_>>()
                .join("-");
            rel_country.entry(num(c[0])).or_default().push((num(c[1]), date));
        }
    })?;
    let mut iso: HashMap<u32, String> = HashMap::new();
    each(work, "iso_3166_1", |c| {
        if c.len() >= 2 {
            iso.insert(num(c[0]), c[1].to_string());
        }
    })?;
    // Discogs-links: uitgave (l_release_url) en album (l_release_group_url): id, link, entity0, entity1
    let rgs: HashSet<u32> = rels.values().map(|r| r.rg).collect();
    let mut urls: HashMap<u32, String> = HashMap::new();
    each(work, "url", |c| {
        if c.len() >= 3 {
            urls.insert(num(c[0]), field(c[2]).unwrap_or_default());
        }
    })?;
    let mut rel_urls: HashMap<u32, Vec<u32>> = HashMap::new();
    each(work, "l_release_url", |c| {
        if c.len() >= 4 && rels.contains_key(&num(c[2])) && urls.contains_key(&num(c[3])) {
            rel_urls.entry(num(c[2])).or_default().push(num(c[3]));
        }
    })?;
    let mut rg_urls: HashMap<u32, Vec<u32>> = HashMap::new();
    each(work, "l_release_group_url", |c| {
        if c.len() >= 4 && rgs.contains(&num(c[2])) && urls.contains_key(&num(c[3])) {
            rg_urls.entry(num(c[2])).or_default().push(num(c[3]));
        }
    })?;
    let discogs_ids = |list: Option<&Vec<u32>>, kind: &str| -> Vec<u64> {
        let mut out = Vec::new();
        for u in list.into_iter().flatten().filter_map(|id| urls.get(id)) {
            if let Some(rest) = u.split(&format!("/{kind}/")).nth(1) {
                if let Ok(n) = rest.chars().take_while(char::is_ascii_digit).collect::<String>().parse::<u64>() {
                    if !out.contains(&n) {
                        out.push(n);
                    }
                }
            }
        }
        out
    };

    // Wegschrijven.
    let tmp = dir.join(format!("{RELEASES}.tmp"));
    let mut out = BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp)?);
    let mut keys: Vec<(String, u64)> = Vec::new();
    let mut offset = 0u64;
    let mut count = 0u64;
    let mut ids: Vec<&u32> = rels.keys().collect();
    ids.sort_unstable();
    for id in ids {
        let r = &rels[id];
        let mut discs = Vec::new();
        let mut toc_keys = Vec::new();
        let mut media = rel_media.get(id).cloned().unwrap_or_default();
        media.sort_unstable();
        for (pos, fmt, med) in media {
            let fname = formats.get(&fmt).cloned().unwrap_or_default();
            let list: Vec<Value> = med_tocs
                .get(&med)
                .into_iter()
                .flatten()
                .filter_map(|t| tocs.get(t))
                .map(|t| {
                    toc_keys.push((t.discid.clone(), t.tracks, t.leadout));
                    json!({ "id": t.discid, "tracks": t.tracks, "leadout": t.leadout, "offsets": t.offsets })
                })
                .collect();
            discs.push(json!({ "position": pos, "format": fname, "discids": list }));
        }
        // Alleen uitgaven met een cd-achtig schijfje (CD, SACD, HDCD, …).
        if !discs.iter().any(|d| d["format"].as_str().is_some_and(|f| f.contains("CD") || f.is_empty())) {
            continue;
        }
        let (country, date) = rel_country
            .get(id)
            .and_then(|v| v.first())
            .map(|(a, d)| (iso.get(a).cloned().unwrap_or_default(), d.clone()))
            .unwrap_or_default();
        let labs: Vec<Value> = rel_labels
            .get(id)
            .into_iter()
            .flatten()
            .map(|(l, cat)| {
                let (name, lc) = labels.get(l).cloned().unwrap_or_default();
                json!({ "name": name, "catno": cat, "lc": lc })
            })
            .collect();
        let v = json!({
            "id": r.gid,
            "title": r.name,
            "artist": ac_names.get(&r.ac).cloned().unwrap_or_default(),
            "barcode": r.barcode,
            "country": country,
            "date": date,
            "labels": labs,
            "media": media_count.get(id).copied().unwrap_or(1),
            "discs": discs,
            "discogs": discogs_ids(rel_urls.get(id), "release"),
            "discogsMasters": discogs_ids(rg_urls.get(&r.rg), "master"),
        });
        let line = serde_json::to_string(&v)?;
        out.write_all(line.as_bytes())?;
        out.write_all(b"\n")?;
        for (d, tr, lo) in toc_keys {
            keys.push((format!("d:{d}"), offset));
            keys.push((format!("t:{tr}:{}", lo / BUCKET), offset));
        }
        let bc: String = r.barcode.chars().filter(char::is_ascii_digit).collect();
        if bc.len() >= 8 {
            keys.push((format!("b:{}", bc.trim_start_matches('0')), offset));
        }
        offset += line.len() as u64 + 1;
        count += 1;
        if count.is_multiple_of(50_000) {
            progress(1, 1, count);
        }
    }
    out.flush()?;
    drop(out);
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
    progress(1, 1, count);
    Ok(count)
}

/// Uitgaven met deze disc-ID. `toc` (MusicBrainz-vorm: "eerste laatste leadout offsets…")
/// vindt ook uitgaven met een bijna gelijke TOC (andere persing, kleine verschillen); die
/// krijgen `"exact": false`. `barcode` als er niets op disc-ID of TOC is.
pub fn lookup(dir: &Path, disc_id: &str, toc: &str, barcode: &str) -> anyhow::Result<Vec<Value>> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |v: Value, exact: bool, how: &str, out: &mut Vec<Value>| {
        let id = v["id"].as_str().unwrap_or("").to_string();
        if seen.insert(id) {
            let mut v = v;
            v["exact"] = json!(exact);
            v["how"] = json!(how);
            out.push(v);
        }
    };
    if !disc_id.is_empty() {
        for v in crate::dump::lookup_files(dir, RELEASES, KEYS, &[format!("d:{disc_id}")], 200)? {
            add(v, true, "disc-ID", &mut out);
        }
    }
    // Bijna gelijke TOC: zelfde aantal tracks, leadout en trackstarts binnen ±1 s (75 sectoren).
    let nums: Vec<u32> = toc.split_whitespace().filter_map(|x| x.parse().ok()).collect();
    if nums.len() >= 4 {
        let (first, last, leadout) = (nums[0], nums[1], nums[2]);
        let offs = &nums[3..];
        let tracks = last + 1 - first;
        let b = leadout / BUCKET;
        let keys: Vec<String> = [b.saturating_sub(1), b, b + 1].iter().map(|x| format!("t:{tracks}:{x}")).collect();
        for v in crate::dump::lookup_files(dir, RELEASES, KEYS, &keys, 400)? {
            let close = v["discs"].as_array().into_iter().flatten().flat_map(|d| d["discids"].as_array().into_iter().flatten()).any(|t| {
                let lo = t["leadout"].as_u64().unwrap_or(0) as i64;
                let o: Vec<i64> = t["offsets"].as_array().into_iter().flatten().filter_map(Value::as_i64).collect();
                (lo - leadout as i64).abs() <= 75 && o.len() == offs.len() && o.iter().zip(offs).all(|(a, b)| (a - *b as i64).abs() <= 75)
            });
            if close {
                add(v, false, "bijna gelijke TOC", &mut out);
            }
        }
    }
    let bc: String = barcode.chars().filter(char::is_ascii_digit).collect();
    if out.is_empty() && bc.len() >= 8 {
        for v in crate::dump::lookup_files(dir, RELEASES, KEYS, &[format!("b:{}", bc.trim_start_matches('0'))], 50)? {
            add(v, false, "barcode", &mut out);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tar_with(files: &[(&str, &str)]) -> Vec<u8> {
        let mut b = tar::Builder::new(Vec::new());
        for (name, body) in files {
            let mut h = tar::Header::new_gnu();
            h.set_size(body.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            b.append_data(&mut h, format!("mbdump/{name}"), body.as_bytes()).unwrap();
        }
        b.into_inner().unwrap()
    }

    #[test]
    fn import_and_lookup() {
        let files = [
            ("cdtoc", "7\tAbCdEf.Disc-\t\\N\t3\t60000\t{150,20000,40000}\t2020-01-01\n8\tOther.Id-\t\\N\t3\t60030\t{150,20010,40000}\t2020-01-01\n"),
            ("medium_cdtoc", "1\t10\t7\t0\t\\N\n2\t11\t8\t0\t\\N\n"),
            ("medium", "10\t100\t1\t1\t\t0\t\\N\t3\tg\n11\t101\t1\t1\t\t0\t\\N\t3\tg\n12\t100\t2\t1\t\t0\t\\N\t3\tg\n"),
            ("medium_format", "1\tCD\t\\N\t0\t1982\tt\t\\N\tg\n"),
            ("release", "100\tgid-100\tLive\t5\t50\t1\t\\N\t\\N\t\\N\t5099746339029\t\t0\t-1\t\\N\n101\tgid-101\tLive \\\\ more\t5\t50\t1\t\\N\t\\N\t\\N\t\\N\t\t0\t-1\t\\N\n"),
            ("artist_credit", "5\tJoan Baez\t1\t2\t\\N\t0\tg\n"),
            ("release_label", "1\t100\t9\tEPC 463390 2\t\\N\n"),
            ("label", "9\tg\tEpic\t\\N\t\\N\t\\N\t\\N\t\\N\t\\N\t199\t\\N\t\\N\t\t0\t\\N\tf\n"),
            ("release_country", "100\t221\t1989\t\\N\t\\N\n"),
            ("iso_3166_1", "221\tXE\n"),
            ("url", "70\tg\thttps://www.discogs.com/release/10362254\t0\t\\N\n71\tg\thttps://www.discogs.com/master/555\t0\t\\N\n72\tg\thttps://example.org/x\t0\t\\N\n"),
            ("l_release_url", "1\t76\t100\t70\t0\t\\N\t0\t\t\n"),
            ("l_release_group_url", "1\t90\t50\t71\t0\t\\N\t0\t\t\n"),
            ("annotation", "ignored\n"),
        ];
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("mbdump.tar.bz2");
        {
            let mut enc = bzip2::write::BzEncoder::new(std::fs::File::create(&src).unwrap(), bzip2::Compression::fast());
            enc.write_all(&tar_with(&files)).unwrap();
            enc.finish().unwrap();
        }
        let out = d.path().join("idx");
        let n = import(&src, &out, &AtomicBool::new(false), &mut |_, _, _| {}).unwrap();
        assert_eq!(n, 2);
        assert!(status(&out).is_some());
        assert!(!out.join("uitpakken.tmp").exists());
        let hit = lookup(&out, "AbCdEf.Disc-", "", "").unwrap();
        assert_eq!(hit.len(), 1);
        let r = &hit[0];
        assert_eq!(r["id"], "gid-100");
        assert_eq!(r["artist"], "Joan Baez");
        assert_eq!(r["labels"][0]["catno"], "EPC 463390 2");
        assert_eq!(r["labels"][0]["lc"], "199");
        assert_eq!(r["country"], "XE");
        assert_eq!(r["date"], "1989");
        assert_eq!(r["media"], 2);
        assert_eq!(r["discogs"][0], 10362254);
        assert_eq!(r["discogsMasters"][0], 555);
        assert_eq!(r["exact"], true);
        // Bijna gelijke TOC (andere disc-ID): wordt ook gevonden, als niet exact.
        let near = lookup(&out, "AbCdEf.Disc-", "1 3 60000 150 20000 40000", "").unwrap();
        assert_eq!(near.len(), 2);
        assert_eq!(near[1]["id"], "gid-101");
        assert_eq!(near[1]["title"], "Live \\ more");
        assert_eq!(near[1]["exact"], false);
        // Niets op disc-ID: barcode.
        let bar = lookup(&out, "Nope", "", "5099746339029").unwrap();
        assert_eq!(bar[0]["how"], "barcode");
    }
}
