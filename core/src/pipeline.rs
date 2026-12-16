//! De hele rip van één cd: inlezen (TOC, offset, subkanaal), secure rip,
//! AccurateRip, FLAC per track, cue-sheet en log.

use crate::accuraterip::{self, DiscIds, TrackCrc, TrackCrcCalc, TrackVerdict};
use crate::ctdb::{self, CtdbCalc};
use crate::drive::CdDrive;
use crate::offsets;
use crate::rip::{rip_to_raw, RawLayout, RipOptions, RipReport};
use crate::toc::{msf, Toc, SAMPLES_PER_SECTOR};
use serde::Serialize;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Wat we vóór het rippen van de cd weten.
#[derive(Debug, Clone, Serialize)]
pub struct DiscInfo {
    pub drive: String,
    pub offset: i64,
    pub offset_source: String,
    pub ids: DiscIds,
    pub tracks: Vec<TrackInfo>,
    /// Totale speelduur in sectoren (rip-bereik).
    pub sectors: i64,
    pub mcn: Option<String>,
    /// `false` als het station geen subkanaal kon leveren.
    pub subchannel_ok: bool,
    #[serde(skip)]
    pub toc: Toc,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrackInfo {
    pub number: u8,
    pub start_lba: i32,
    /// Lengte in sectoren (tot de volgende track, pauze inbegrepen).
    pub sectors: i64,
    /// Sectoren pauze (index 00) vóór deze track.
    pub pregap: i64,
    pub isrc: Option<String>,
    pub pre_emphasis: bool,
    pub copy_permitted: bool,
}

/// Bepaalt de offset: uit de AccurateRip-stationslijst.
pub fn drive_offset(drive: &dyn CdDrive) -> anyhow::Result<(i64, String)> {
    if let Some(o) = drive.known_offset() {
        return Ok((o, "gesimuleerd station".into()));
    }
    let model = drive
        .model()
        .ok_or_else(|| anyhow::anyhow!("het station meldt geen merk/model, dus de offset is niet op te zoeken"))?;
    let list = offsets::load(false)?;
    match offsets::find_offset(&list, &model) {
        Some(e) => Ok((
            e.offset,
            format!(
                "AccurateRip-stationslijst ({}{})",
                e.name.split_whitespace().collect::<Vec<_>>().join(" "),
                e.submissions.map(|n| format!(", {n} inzendingen")).unwrap_or_default()
            ),
        )),
        None => anyhow::bail!(
            "station \"{model}\" staat niet in de AccurateRip-stationslijst; de offset kan niet betrouwbaar bepaald worden"
        ),
    }
}

/// Leest TOC en subkanaal (MCN, ISRC's, pauzes).
pub fn inspect(drive: &mut dyn CdDrive, offset: (i64, String)) -> anyhow::Result<DiscInfo> {
    inspect_with(drive, offset, &mut |_, _| {})
}

/// Als [`inspect`], met `progress(track, tracks)` per track (pauzes en ISRC's zoeken).
pub fn inspect_with(
    drive: &mut dyn CdDrive,
    offset: (i64, String),
    progress: &mut dyn FnMut(usize, usize),
) -> anyhow::Result<DiscInfo> {
    let toc = drive.read_toc()?;
    let range = toc.rip_range()?;
    let mcn = drive.read_mcn().unwrap_or(None);
    let audio: Vec<_> = toc.audio_tracks().cloned().collect();
    let mut tracks = Vec::new();
    let mut subchannel_ok = true;
    for (i, t) in audio.iter().enumerate() {
        progress(i + 1, audio.len());
        let idx = toc.tracks.iter().position(|x| x.number == t.number).unwrap_or(0);
        let end = toc.track_end(idx, &range);
        let pregap = if i == 0 {
            i64::from(t.start_lba - range.start_lba)
        } else {
            match find_pregap(drive, audio[i - 1].start_lba, t.start_lba, t.number) {
                Some(p) => i64::from(t.start_lba - p),
                None => {
                    subchannel_ok = false;
                    0
                }
            }
        };
        tracks.push(TrackInfo {
            number: t.number,
            start_lba: t.start_lba,
            sectors: i64::from(end - t.start_lba),
            pregap,
            isrc: drive.read_isrc(t.number).unwrap_or(None),
            pre_emphasis: t.pre_emphasis,
            copy_permitted: t.copy_permitted,
        });
    }
    Ok(DiscInfo {
        drive: drive.description(),
        offset: offset.0,
        offset_source: offset.1,
        ids: accuraterip::disc_ids(&toc),
        tracks,
        sectors: range.sectors(),
        mcn,
        subchannel_ok,
        toc,
    })
}

/// Q-subkanaal rond `lba`: probeert ook de buursectoren, want sommige
/// frames bevatten geen positie (ADR 2/3) of hebben een CRC-fout.
fn q_track(drive: &mut dyn CdDrive, lba: i32) -> Option<(u8, u8)> {
    for d in [0, 1, -1, 2, -2] {
        if let Ok(Some(q)) = drive.read_q(lba + d) {
            return Some((q.track, q.index));
        }
    }
    None
}

/// Zoekt de eerste sector van de pauze (index 00) vóór `start`. Geeft
/// `start` terug als er geen pauze is, `None` als het subkanaal onleesbaar is.
fn find_pregap(drive: &mut dyn CdDrive, prev_start: i32, start: i32, number: u8) -> Option<i32> {
    let (track, index) = q_track(drive, start - 1)?;
    if track != number || index != 0 {
        return Some(start);
    }
    // Pauzes zijn meestal kort: eerst in stappen terug vanaf `start` (1, 2,
    // 4, 8 s...), zodat het station dicht bij de trackgrens blijft zoeken,
    // dan binair binnen dat stuk naar de eerste sector die bij `number` hoort.
    let first = prev_start + 1;
    let mut hi = start - 1;
    let mut lo = first;
    let mut step = 75;
    while hi > first {
        let probe = (start - 1 - step).max(first);
        let (t, _) = q_track(drive, probe)?;
        if t == number {
            hi = probe;
            step *= 2;
        } else {
            lo = probe + 1;
            break;
        }
    }
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let (t, _) = q_track(drive, mid)?;
        if t == number {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    Some(hi)
}

/// Uitslag van één track.
#[derive(Debug, Clone, Serialize)]
pub struct TrackResult {
    pub number: u8,
    pub file: String,
    pub crc: String,
    pub ar_v1: String,
    pub ar_v2: String,
    pub ar: TrackVerdict,
    pub ctdb_crc: String,
    pub ctdb: ctdb::TrackVerdict,
    /// Verdachte sectoren in deze track.
    pub suspicious: usize,
    pub peak: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct RipResult {
    /// Map met de image (FLAC), de cue-sheet en het logboek.
    pub image_dir: PathBuf,
    /// Map met de losse tracks.
    pub tracks_dir: PathBuf,
    pub tracks: Vec<TrackResult>,
    pub disc_crc: String,
    /// "gevonden", "niet in database" of een foutmelding.
    pub ar_status: String,
    pub ar_found: bool,
    /// CTDB: "gevonden", "niet in de database" of een foutmelding.
    pub ctdb_status: String,
    pub ctdb_found: bool,
    pub ctdb_crc: String,
    pub suspicious: usize,
    pub corrected: usize,
    /// Geen leesfouten en elke track bevestigd door AccurateRip of CTDB.
    pub accurate: bool,
    pub seconds: u64,
    pub log: String,
    /// DR en LUFS (ook in dr.txt en lufs.txt).
    pub loudness: crate::loudness::DiscLoudness,
}

/// Lezer over een stuk van het tussenbestand die meteen CRC32, de
/// AccurateRip-checksums en het piekniveau bijhoudt.
struct Tee<'a, R: Read> {
    inner: R,
    track_crc: crc32fast::Hasher,
    disc_crc: &'a mut crc32fast::Hasher,
    ar: Option<TrackCrcCalc>,
    ctdb: Option<&'a mut CtdbCalc>,
    peak: u16,
    rest: Vec<u8>,
}

impl<R: Read> Read for Tee<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        let data = &buf[..n];
        self.track_crc.update(data);
        self.disc_crc.update(data);
        // AR en piek werken per sample (4 bytes); bewaar een eventuele rest.
        let mut joined = std::mem::take(&mut self.rest);
        joined.extend_from_slice(data);
        let whole = joined.len() / 4 * 4;
        if let Some(ar) = &mut self.ar {
            ar.update(&joined[..whole]);
        }
        if let Some(c) = &mut self.ctdb {
            c.update(&joined[..whole]);
        }
        for s in joined[..whole].as_chunks::<2>().0 {
            self.peak = self.peak.max(i16::from_le_bytes(*s).unsigned_abs());
        }
        self.rest = joined[whole..].to_vec();
        Ok(n)
    }
}

pub type ProgressFn<'a> = &'a mut dyn FnMut(&str, u64, u64);

/// Bestandsnamen van de image, de cue-sheet en het logboek.
pub const IMAGE_FLAC: &str = "cd.flac";
pub const IMAGE_CUE: &str = "cd.cue";
pub const DR_TXT: &str = "dr.txt";
pub const LUFS_TXT: &str = "lufs.txt";
pub const IMAGE_LOG: &str = "cd.log";

/// Ript de cd: eerst de image (één FLAC van de hele cd) met cue-sheet en
/// logboek in `image_dir`, daarna de losse tracks in `tracks_dir`.
pub fn rip(
    drive: &mut dyn CdDrive,
    info: &DiscInfo,
    image_dir: &Path,
    tracks_dir: &Path,
    opts: &RipOptions,
    progress: ProgressFn,
) -> anyhow::Result<RipResult> {
    let started = std::time::Instant::now();
    std::fs::create_dir_all(image_dir)?;
    std::fs::create_dir_all(tracks_dir)?;
    let raw_path = image_dir.join(".cd-ripper.raw");
    let result = rip_inner(drive, info, image_dir, tracks_dir, &raw_path, opts, progress, started);
    let _ = std::fs::remove_file(&raw_path);
    result
}

#[allow(clippy::too_many_arguments)]
fn rip_inner(
    drive: &mut dyn CdDrive,
    info: &DiscInfo,
    image_dir: &Path,
    tracks_dir: &Path,
    raw_path: &Path,
    opts: &RipOptions,
    progress: ProgressFn,
    started: std::time::Instant,
) -> anyhow::Result<RipResult> {
    let mut opts = opts.clone();
    opts.read_offset = info.offset;
    let (layout, report) = rip_to_raw(drive, &info.toc, &opts, raw_path, progress)?;

    progress("AccurateRip en CTDB opvragen", 0, 1);
    let ar_lookup = accuraterip::fetch(&info.ids);
    let ctdb_lookup = ctdb::fetch(&info.toc);

    let mut raw = BufReader::with_capacity(1 << 20, File::open(raw_path)?);
    let mut disc_crc = crc32fast::Hasher::new();
    let range = layout.range;
    let sample_of = |lba: i32| i64::from(lba - range.start_lba) * SAMPLES_PER_SECTOR;
    let total_samples = range.samples();

    // 1. De image: de hele cd (ook een eventuele verborgen track vóór
    //    track 1) als één FLAC, gecontroleerd door terug te decoderen.
    progress("Image schrijven", 0, 1);
    opts_cancel(&opts)?;
    seek(&mut raw, &layout, 0)?;
    let image_bytes = (total_samples * 4) as u64;
    let mut tee_img = tee(&mut raw, image_bytes, &mut disc_crc, None, None);
    let image = crate::flac::encode(&mut tee_img, image_bytes)?;
    drop(tee_img);
    let disc_crc = disc_crc.finalize();
    let (check, samples) = crate::flac::decode_crc(&image)?;
    anyhow::ensure!(
        check == disc_crc && samples as i64 == total_samples,
        "controle van de image mislukt"
    );
    std::fs::write(image_dir.join(IMAGE_FLAC), &image)?;
    drop(image);

    // 2. De losse tracks.
    let htoa_samples = sample_of(info.tracks[0].start_lba);
    let mut unused = crc32fast::Hasher::new();
    let n = info.tracks.len();
    let mut ctdb_calc = CtdbCalc::new((total_samples - htoa_samples) as u64);
    let mut crcs = Vec::new();
    let mut partial = Vec::new();
    for (i, t) in info.tracks.iter().enumerate() {
        opts_cancel(&opts)?;
        progress("Tracks schrijven", i as u64, n as u64);
        let s0 = sample_of(t.start_lba);
        let s1 = if i + 1 < n { sample_of(info.tracks[i + 1].start_lba) } else { total_samples };
        let bytes = ((s1 - s0) * 4) as u64;
        seek(&mut raw, &layout, s0)?;
        let calc = TrackCrcCalc::new((s1 - s0) as u32, i == 0, i + 1 == n);
        let mut tee = tee(&mut raw, bytes, &mut unused, Some(calc), Some(&mut ctdb_calc));
        let flac = crate::flac::encode(&mut tee, bytes)?;
        let crc = tee.track_crc.clone().finalize();
        let ar = tee.ar.as_ref().map(TrackCrcCalc::finish).unwrap_or_default();
        let peak = f32::from(tee.peak) / 32768.0;
        drop(tee);
        ctdb_calc.end_track();
        // Controle: het FLAC-bestand moet exact dezelfde audio bevatten.
        let (check, samples) = crate::flac::decode_crc(&flac)?;
        anyhow::ensure!(
            check == crc && samples as i64 == s1 - s0,
            "controle van het FLAC-bestand van track {} mislukt",
            t.number
        );
        let name = format!("{:02} - Track {:02}.flac", t.number, t.number);
        let tags = vec![
            ("TRACKNUMBER".to_string(), t.number.to_string()),
            ("TRACKTOTAL".to_string(), n.to_string()),
            ("ISRC".to_string(), t.isrc.clone().unwrap_or_default()),
        ];
        std::fs::write(tracks_dir.join(&name), crate::flac::with_tags(&flac, &tags, None)?)?;
        let lba_end = t.start_lba + (s1 - s0) as i32 / SAMPLES_PER_SECTOR as i32;
        let suspicious = report.suspicious_sectors.iter().filter(|&&s| s >= t.start_lba && s < lba_end).count();
        crcs.push(ar);
        partial.push((t.number, name, crc, ar, suspicious, peak));
    }
    progress("Tracks schrijven", n as u64, n as u64);

    // 3. Dynamiek (DR) en luidheid (LUFS) per track en van de hele cd.
    let mut meters = Vec::new();
    for (i, t) in info.tracks.iter().enumerate() {
        opts_cancel(&opts)?;
        progress("DR en LUFS meten", i as u64, n as u64);
        let s0 = sample_of(t.start_lba);
        let s1 = if i + 1 < n { sample_of(info.tracks[i + 1].start_lba) } else { total_samples };
        seek(&mut raw, &layout, s0)?;
        let mut m = crate::loudness::TrackMeter::new(t.number)?;
        let mut left = ((s1 - s0) * 4) as usize;
        let mut buf = vec![0u8; 1 << 20];
        let mut samples = Vec::with_capacity(buf.len() / 2);
        while left > 0 {
            let chunk = left.min(buf.len());
            raw.read_exact(&mut buf[..chunk])?;
            samples.clear();
            samples.extend(buf[..chunk].as_chunks::<2>().0.iter().map(|&b| i16::from_le_bytes(b)));
            m.add(&samples)?;
            left -= chunk;
        }
        meters.push(m);
    }
    let loudness = crate::loudness::finish(meters)?;
    progress("DR en LUFS meten", n as u64, n as u64);

    let (ar_status, ar_found, verdicts) = match &ar_lookup {
        Ok(Some(p)) if !p.is_empty() => ("gevonden".to_string(), true, accuraterip::verify(p, &crcs)),
        Ok(_) => ("niet in de database".to_string(), false, vec![TrackVerdict::default(); n]),
        Err(e) => (format!("{e:#}"), false, vec![TrackVerdict::default(); n]),
    };
    let (ctdb_disc, ctdb_tracks) = ctdb_calc.finish();
    let toc_str = ctdb::toc_string(&info.toc);
    let (ctdb_status, ctdb_found, ctdb_verdicts) = match &ctdb_lookup {
        Ok(e) if e.iter().any(|e| e.toc == toc_str) => {
            ("gevonden".to_string(), true, ctdb::verify(e, &toc_str, ctdb_disc, &ctdb_tracks))
        }
        Ok(_) => ("niet in de database".to_string(), false, vec![ctdb::TrackVerdict::default(); n]),
        Err(e) => (format!("{e:#}"), false, vec![ctdb::TrackVerdict::default(); n]),
    };
    let tracks: Vec<TrackResult> = partial
        .into_iter()
        .zip(verdicts)
        .zip(ctdb_tracks.iter().zip(ctdb_verdicts))
        .map(|(((number, file, crc, ar, suspicious, peak), v), (cc, cv))| TrackResult {
            number,
            file,
            crc: format!("{crc:08X}"),
            ar_v1: format!("{:08X}", ar.v1),
            ar_v2: format!("{:08X}", ar.v2),
            ar: v,
            ctdb_crc: format!("{cc:08X}"),
            ctdb: cv,
            suspicious,
            peak,
        })
        .collect();
    let accurate = report.is_clean() && tracks.iter().all(|t| t.ar.accurate() || t.ctdb.accurate());

    std::fs::write(image_dir.join(IMAGE_CUE), image_cue(info, IMAGE_FLAC))?;
    let mut res = RipResult {
        image_dir: image_dir.to_path_buf(),
        tracks_dir: tracks_dir.to_path_buf(),
        tracks,
        disc_crc: format!("{disc_crc:08X}"),
        ar_status,
        ar_found,
        ctdb_status,
        ctdb_found,
        ctdb_crc: format!("{ctdb_disc:08X}"),
        suspicious: report.suspicious_sectors.len(),
        corrected: report.corrected_sectors.len(),
        accurate,
        seconds: started.elapsed().as_secs(),
        log: String::new(),
        loudness,
    };
    res.log = log_text(info, &report, &res, &crcs);
    std::fs::write(image_dir.join(IMAGE_LOG), &res.log)?;
    let title = format!("Cd {:08X}, {} tracks", info.ids.cddb, n);
    for dir in [image_dir, tracks_dir] {
        std::fs::write(dir.join(DR_TXT), crate::loudness::dr_text(&res.loudness, &title))?;
        std::fs::write(dir.join(LUFS_TXT), crate::loudness::lufs_text(&res.loudness, &title))?;
    }
    Ok(res)
}

fn opts_cancel(opts: &RipOptions) -> anyhow::Result<()> {
    if opts.cancel.as_ref().is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
        anyhow::bail!(crate::rip::Cancelled);
    }
    Ok(())
}

fn seek(raw: &mut BufReader<File>, layout: &RawLayout, sample: i64) -> std::io::Result<()> {
    raw.seek(SeekFrom::Start(layout.audio_byte_offset + sample as u64 * 4)).map(|_| ())
}

fn tee<'a, R: Read>(
    raw: R,
    bytes: u64,
    disc_crc: &'a mut crc32fast::Hasher,
    ar: Option<TrackCrcCalc>,
    ctdb: Option<&'a mut CtdbCalc>,
) -> Tee<'a, std::io::Take<R>> {
    Tee { inner: raw.take(bytes), track_crc: crc32fast::Hasher::new(), disc_crc, ar, ctdb, peak: 0, rest: Vec::new() }
}

/// Cue-sheet voor de image: één bestand, posities vanaf het begin van de
/// cd, pauzes als INDEX 00.
pub fn image_cue(info: &DiscInfo, image_file: &str) -> String {
    let base = info.toc.rip_range().map(|r| r.start_lba).unwrap_or(0);
    let mut s = String::new();
    s.push_str(&format!("REM DISCID {:08X}\n", info.ids.cddb));
    s.push_str(&format!("REM COMMENT \"CD-Ripper {}\"\n", env!("CARGO_PKG_VERSION")));
    if let Some(m) = &info.mcn {
        s.push_str(&format!("CATALOG {m}\n"));
    }
    s.push_str(&format!("FILE \"{image_file}\" WAVE\n"));
    for t in &info.tracks {
        let start = i64::from(t.start_lba - base);
        s.push_str(&format!("  TRACK {:02} AUDIO\n", t.number));
        track_meta(&mut s, t);
        if t.pregap > 0 {
            s.push_str(&format!("    INDEX 00 {}\n", msf(start - t.pregap)));
        }
        s.push_str(&format!("    INDEX 01 {}\n", msf(start)));
    }
    s
}

fn track_meta(s: &mut String, t: &TrackInfo) {
    let mut flags = Vec::new();
    if t.copy_permitted {
        flags.push("DCP");
    }
    if t.pre_emphasis {
        flags.push("PRE");
    }
    if !flags.is_empty() {
        s.push_str(&format!("    FLAGS {}\n", flags.join(" ")));
    }
    if let Some(isrc) = &t.isrc {
        s.push_str(&format!("    ISRC {isrc}\n"));
    }
}

fn log_text(info: &DiscInfo, report: &RipReport, res: &RipResult, crcs: &[TrackCrc]) -> String {
    let mut s = String::new();
    let now = chrono::Local::now().format("%d-%m-%Y %H:%M");
    s.push_str(&format!("CD-Ripper {} – logboek van {now}\n\n", env!("CARGO_PKG_VERSION")));
    s.push_str(&format!("Station           : {}\n", info.drive));
    s.push_str("Leesmodus         : secure (2 volledige lezingen, afwijkingen opnieuw gelezen met cache-flush)\n");
    s.push_str(&format!("Read-offset       : {:+} ({})\n", info.offset, info.offset_source));
    s.push_str("Overread          : nee (buiten de cd = stilte)\n");
    s.push_str(&format!("AccurateRip-ID    : {}\n", info.ids.short()));
    s.push_str(&format!("MCN (barcode)     : {}\n", info.mcn.as_deref().unwrap_or("geen")));
    s.push_str(&format!(
        "Subkanaal         : {}\n\n",
        if info.subchannel_ok { "gelezen (pauzes, ISRC)" } else { "NIET volledig leesbaar: pauzes mogelijk onbekend" }
    ));
    s.push_str("TOC\n  Track |   Start  |  Lengte  | Pauze    | ISRC         | Vlaggen\n");
    for t in &info.tracks {
        let mut flags = Vec::new();
        if t.pre_emphasis {
            flags.push("pre-emphasis");
        }
        if t.copy_permitted {
            flags.push("kopie toegestaan");
        }
        s.push_str(&format!(
            "  {:5} | {} | {} | {} | {:12} | {}\n",
            t.number,
            msf(i64::from(t.start_lba)),
            msf(t.sectors),
            msf(t.pregap),
            t.isrc.as_deref().unwrap_or("-"),
            flags.join(", ")
        ));
    }
    s.push('\n');
    for (t, c) in res.tracks.iter().zip(crcs) {
        s.push_str(&format!("Track {:2}  {}\n", t.number, t.file));
        s.push_str(&format!("     Piekniveau     {:.1} %\n", t.peak * 100.0));
        s.push_str(&format!("     Copy CRC       {}\n", t.crc));
        let ar = if !res.ar_found {
            "niet gecontroleerd".to_string()
        } else if t.ar.accurate() {
            format!("accuraat (betrouwbaarheid {}/{}, {})", t.ar.confidence, t.ar.total, t.ar.matched)
        } else {
            format!("NIET accuraat (database: {} inzendingen)", t.ar.total)
        };
        s.push_str(&format!("     AccurateRip    {ar}  [v1 {:08X}, v2 {:08X}]\n", c.v1, c.v2));
        let ct = if !res.ctdb_found {
            "niet gecontroleerd".to_string()
        } else if t.ctdb.accurate() {
            format!("accuraat (betrouwbaarheid {}/{})", t.ctdb.confidence, t.ctdb.total)
        } else {
            format!("NIET accuraat (database: {} inzendingen)", t.ctdb.total)
        };
        s.push_str(&format!("     CTDB           {ct}  [{}]\n", t.ctdb_crc));
        s.push_str(&format!(
            "     Leesfouten     {}\n\n",
            if t.suspicious == 0 { "geen".to_string() } else { format!("{} verdachte sector(en)", t.suspicious) }
        ));
    }
    s.push_str(&format!("CRC hele cd       : {}\n", res.disc_crc));
    s.push_str(&format!("AccurateRip       : {}\n", res.ar_status));
    s.push_str(&format!("CTDB              : {} [CRC {}]\n", res.ctdb_status, res.ctdb_crc));
    s.push_str(&format!(
        "Gecorrigeerd      : {} sector(en) na herlezen stabiel\n",
        report.corrected_sectors.len()
    ));
    if !report.suspicious_sectors.is_empty() {
        let list: Vec<String> = report.suspicious_sectors.iter().map(|l| format!("{} ({})", l, msf(i64::from(*l)))).collect();
        s.push_str(&format!("Verdachte sectoren: {}\n", list.join(", ")));
    }
    s.push_str(&format!("Extra lezingen    : {}\n", report.extra_reads));
    s.push_str(&format!("Duur              : {} s\n\n", res.seconds));
    s.push_str(if res.accurate {
        "Conclusie: alle tracks accuraat geript, geen leesfouten.\n"
    } else if report.is_clean() {
        "Conclusie: geen leesfouten, maar niet elke track is door AccurateRip of CTDB bevestigd.\n"
    } else {
        "Conclusie: er zijn leesfouten; deze rip is mogelijk niet exact.\n"
    });
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::sim::SimDrive;

    #[test]
    fn demo_disc_end_to_end() {
        let mut d = SimDrive::demo();
        d.delay = std::time::Duration::ZERO;
        d.isrcs.insert(2, "NLA109000001".into());
        let off = drive_offset(&d).unwrap();
        let info = inspect(&mut d, off).unwrap();
        assert_eq!(info.mcn.as_deref(), Some("5099746339029"));
        assert_eq!(info.tracks[2].pregap, 150);
        assert_eq!(info.tracks[1].pregap, 0);
        assert!(info.subchannel_ok);
        let dir = tempfile::tempdir().unwrap();
        let opts = RipOptions { cache_flush_sectors: 20, ..Default::default() };
        let tracks = dir.path().join("tracks");
        let res = rip(&mut d, &info, dir.path(), &tracks, &opts, &mut |_, _, _| {}).unwrap();
        assert_eq!(res.tracks.len(), 3);
        assert_eq!(res.suspicious, 0);
        // Verwachte audio: de "echte" samples, met stilte waar het station
        // buiten de cd zou moeten lezen.
        let reference = SimDrive::new(info.toc.clone(), 0);
        let total = 4200 * SAMPLES_PER_SECTOR;
        let mut h = crc32fast::Hasher::new();
        for i in 0..total {
            let [l, r] = if i + 6 >= total { [0, 0] } else { reference.true_sample(i) };
            h.update(&l.to_le_bytes());
            h.update(&r.to_le_bytes());
        }
        assert_eq!(res.disc_crc, format!("{:08X}", h.finalize()));
        // CTDB: zonder de eerste 5880 en de laatste 5880 + (N mod 5880) samples.
        let tail = 5880 + total % 5880;
        let mut c = crc32fast::Hasher::new();
        for i in 5880..total - tail {
            let [l, r] = if i + 6 >= total { [0, 0] } else { reference.true_sample(i) };
            c.update(&l.to_le_bytes());
            c.update(&r.to_le_bytes());
        }
        assert_eq!(res.ctdb_crc, format!("{:08X}", c.finalize()));
        let cue = std::fs::read_to_string(dir.path().join("cd.cue")).unwrap();
        assert!(cue.contains("CATALOG 5099746339029"));
        assert!(cue.contains("ISRC NLA109000001"));
        // Track 3: pauze van 2 s (sector 2550), start op 2700.
        assert!(cue.contains("FILE \"cd.flac\" WAVE"));
        assert!(cue.contains("  TRACK 03 AUDIO\n    INDEX 00 00:34:00\n    INDEX 01 00:36:00"), "{cue}");
        assert!(tracks.join("01 - Track 01.flac").exists());
        let image = std::fs::read(dir.path().join("cd.flac")).unwrap();
        assert_eq!(format!("{:08X}", crate::flac::decode_crc(&image).unwrap().0), res.disc_crc);
        assert!(!dir.path().join(".cd-ripper.raw").exists());
        let log = std::fs::read_to_string(dir.path().join("cd.log")).unwrap();
        assert!(log.contains("Read-offset       : +6"));
    }
}
