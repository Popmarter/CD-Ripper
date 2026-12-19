//! Secure rip van de hele audiosessie naar een ruw tussenbestand.
//!
//! Werkwijze (vergelijkbaar met "test & copy"):
//! 1. Pass 1 leest de hele cd sequentieel en schrijft de ruwe sectoren weg.
//! 2. Pass 2 leest de hele cd opnieuw en vergelijkt sector voor sector. Omdat
//!    er een hele cd tussen beide lezingen zit, kan de cache van het station
//!    de tweede lezing niet "voorzeggen".
//! 3. Sectoren die verschillen worden los opnieuw gelezen (met een cache-flush
//!    ertussen) tot twee lezingen exact overeenkomen.
//!
//! De read-offset-correctie wordt toegepast bij het wegschrijven (zie
//! [`crate::output`]): het tussenbestand bevat precies genoeg extra sectoren
//! om de verschoven reeks te kunnen maken. Wat buiten de audiosessie valt
//! wordt met stilte gevuld (geen overread).

use crate::drive::CdDrive;
use crate::toc::{RipRange, Toc, BYTES_PER_SECTOR};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

const SB: usize = BYTES_PER_SECTOR;

#[derive(Debug, Clone)]
pub struct RipOptions {
    /// Lees-offset-correctie in samples (zoals in de AccurateRip-drivelijst).
    pub read_offset: i64,
    /// Maximaal aantal extra lezingen per afwijkende sector.
    pub max_retries: u32,
    /// Aantal sectoren dat ver weg gelezen wordt om de cache te legen.
    pub cache_flush_sectors: u32,
    /// Zet op `true` om de rip af te breken.
    pub cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
}

impl RipOptions {
    fn check_cancel(&self) -> anyhow::Result<()> {
        if self.cancel.as_ref().is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
            anyhow::bail!(Cancelled);
        }
        Ok(())
    }
}

/// Fout die aangeeft dat de gebruiker heeft afgebroken.
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "afgebroken")
    }
}

impl std::error::Error for Cancelled {}

impl Default for RipOptions {
    fn default() -> Self {
        Self { read_offset: 0, max_retries: 20, cache_flush_sectors: 1500, cancel: None }
    }
}

/// Hoe het ruwe tussenbestand zich verhoudt tot de cd.
#[derive(Debug, Clone, Copy)]
pub struct RawLayout {
    pub range: RipRange,
    /// Eerste sector in het tussenbestand (kan vóór het rip-bereik liggen).
    pub first_sector: i32,
    /// Aantal sectoren in het tussenbestand.
    pub sectors: u32,
    /// Byte-positie in het tussenbestand waar de gecorrigeerde audio begint.
    pub audio_byte_offset: u64,
    /// Lengte van de gecorrigeerde audio in bytes.
    pub audio_bytes: u64,
}

impl RawLayout {
    pub fn new(range: RipRange, read_offset: i64) -> Self {
        let sb = SB as i64;
        let byte_start = i64::from(range.start_lba) * sb + read_offset * 4;
        let byte_end = i64::from(range.end_lba) * sb + read_offset * 4;
        let s0 = byte_start.div_euclid(sb);
        let s1 = (byte_end + sb - 1).div_euclid(sb);
        Self {
            range,
            first_sector: s0 as i32,
            sectors: (s1 - s0) as u32,
            audio_byte_offset: (byte_start - s0 * sb) as u64,
            audio_bytes: (byte_end - byte_start) as u64,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RipReport {
    pub drive: String,
    pub verified_by_second_pass: bool,
    /// Sectoren die in pass 2 afweken maar daarna stabiel gelezen zijn.
    pub corrected_sectors: Vec<i32>,
    /// Sectoren zonder twee identieke lezingen: mogelijk een fout in de rip.
    pub suspicious_sectors: Vec<i32>,
    pub extra_reads: u64,
}

impl RipReport {
    pub fn is_clean(&self) -> bool {
        self.suspicious_sectors.is_empty()
    }
}

pub type Progress<'a> = &'a mut dyn FnMut(&str, u64, u64);

pub fn rip_to_raw(
    drive: &mut dyn CdDrive,
    toc: &Toc,
    opts: &RipOptions,
    raw_path: &Path,
    progress: Progress,
) -> anyhow::Result<(RawLayout, RipReport)> {
    let layout = RawLayout::new(toc.rip_range()?, opts.read_offset);
    let mut report = RipReport { drive: drive.description(), ..Default::default() };
    let mut raw = File::options().read(true).write(true).create(true).truncate(true).open(raw_path)?;
    let chunk = drive.max_sectors_per_read().max(1);
    let mut buf = vec![0u8; chunk as usize * SB];
    // Sectoren die het station ook los weigerde (stilte in de rip).
    let mut unreadable = std::collections::BTreeSet::new();

    // Pass 1
    let mut done = 0u32;
    while done < layout.sectors {
        let n = chunk.min(layout.sectors - done);
        let lba = layout.first_sector + done as i32;
        let b = &mut buf[..n as usize * SB];
        opts.check_cancel()?;
        unreadable.extend(read_clamped(drive, &layout.range, lba, n, b)?);
        raw.write_all(b)?;
        done += n;
        progress("Lezen (1e keer)", u64::from(done), u64::from(layout.sectors));
    }
    raw.flush()?;

    // Pass 2
    {
        report.verified_by_second_pass = true;
        let mut first = vec![0u8; buf.len()];
        let mut done = 0u32;
        while done < layout.sectors {
            let n = chunk.min(layout.sectors - done);
            let lba = layout.first_sector + done as i32;
            let len = n as usize * SB;
            opts.check_cancel()?;
            unreadable.extend(read_clamped(drive, &layout.range, lba, n, &mut buf[..len])?);
            let pos = u64::from(done) * SB as u64;
            raw.seek(SeekFrom::Start(pos))?;
            raw.read_exact(&mut first[..len])?;
            if buf[..len] != first[..len] {
                for s in 0..n as usize {
                    let a = &first[s * SB..(s + 1) * SB];
                    let b = &buf[s * SB..(s + 1) * SB];
                    if a == b {
                        continue;
                    }
                    let sector = lba + s as i32;
                    let (winner, stable, reads) =
                        resolve_sector(drive, &layout.range, opts, sector, vec![a.to_vec(), b.to_vec()])?;
                    report.extra_reads += reads;
                    if stable {
                        report.corrected_sectors.push(sector);
                    } else {
                        report.suspicious_sectors.push(sector);
                    }
                    raw.seek(SeekFrom::Start(pos + (s * SB) as u64))?;
                    raw.write_all(&winner)?;
                }
            }
            done += n;
            progress("Controleren (2e keer)", u64::from(done), u64::from(layout.sectors));
        }
        raw.flush()?;
    }
    // Onleesbare sectoren zijn nooit bevestigd, ook al gaven beide keren "stilte".
    report.corrected_sectors.retain(|s| !unreadable.contains(s));
    for s in unreadable {
        if !report.suspicious_sectors.contains(&s) {
            report.suspicious_sectors.push(s);
        }
    }
    report.suspicious_sectors.sort_unstable();
    Ok((layout, report))
}

/// Leest sectoren; alles buiten het rip-bereik wordt stilte. Weigert het station een blok
/// (bijv. Windows' RAW_READ met "Onjuiste functie"), dan sector voor sector; een sector die
/// ook los niet te lezen is wordt stilte en komt in de teruggegeven lijst (onleesbaar), zodat
/// de rip doorgaat en de uitslag eerlijk "niet exact" zegt.
fn read_clamped(
    drive: &mut dyn CdDrive,
    range: &RipRange,
    lba: i32,
    count: u32,
    buf: &mut [u8],
) -> anyhow::Result<Vec<i32>> {
    buf.fill(0);
    let from = lba.max(range.start_lba);
    let to = (lba + count as i32).min(range.end_lba);
    let mut bad = Vec::new();
    if to > from {
        let off = (from - lba) as usize * SB;
        let len = (to - from) as usize * SB;
        if drive.read_audio(from, (to - from) as u32, &mut buf[off..off + len]).is_err() {
            if to - from == 1 {
                bad.push(from);
                buf[off..off + len].fill(0);
            } else {
                for sector in from..to {
                    let o = (sector - lba) as usize * SB;
                    if drive.read_audio(sector, 1, &mut buf[o..o + SB]).is_err() {
                        buf[o..o + SB].fill(0);
                        bad.push(sector);
                    }
                }
            }
        }
    }
    Ok(bad)
}

/// Leest één sector opnieuw tot een lezing overeenkomt met een eerdere.
/// Geeft (data, stabiel, aantal extra lezingen).
fn resolve_sector(
    drive: &mut dyn CdDrive,
    range: &RipRange,
    opts: &RipOptions,
    sector: i32,
    mut copies: Vec<Vec<u8>>,
) -> anyhow::Result<(Vec<u8>, bool, u64)> {
    let mut reads = 0;
    let mut buf = vec![0u8; SB];
    for _ in 0..opts.max_retries {
        flush_cache(drive, range, opts, sector)?;
        reads += 1;
        if !read_clamped(drive, range, sector, 1, &mut buf)?.is_empty() {
            continue; // ook los niet te lezen: telt niet als lezing
        }
        if copies.iter().any(|c| c == &buf) {
            return Ok((buf, true, reads));
        }
        copies.push(buf.clone());
    }
    // Geen twee gelijke lezingen: neem de meest voorkomende (hier: de laatste).
    Ok((copies.pop().unwrap_or(buf), false, reads))
}

/// Leest een stuk ver weg van `sector`, zodat de volgende lezing van
/// `sector` niet uit de cache van het station komt.
fn flush_cache(
    drive: &mut dyn CdDrive,
    range: &RipRange,
    opts: &RipOptions,
    sector: i32,
) -> anyhow::Result<()> {
    let len = (opts.cache_flush_sectors as i32).min(range.end_lba - range.start_lba);
    if len <= 0 {
        return Ok(());
    }
    let mid = range.start_lba + (range.end_lba - range.start_lba) / 2;
    let start = if sector < mid { range.end_lba - len } else { range.start_lba };
    let chunk = drive.max_sectors_per_read().max(1) as i32;
    let mut buf = vec![0u8; chunk as usize * SB];
    let mut lba = start;
    while lba < start + len {
        let n = chunk.min(start + len - lba);
        // Alleen om de cache te legen: een leesfout hier maakt niet uit.
        let _ = drive.read_audio(lba, n as u32, &mut buf[..n as usize * SB]);
        lba += n;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::sim::SimDrive;
    use crate::toc::{Toc, TocTrack};

    fn toc() -> Toc {
        Toc {
            tracks: vec![
                TocTrack { number: 1, start_lba: 0, is_audio: true, ..Default::default() },
                TocTrack { number: 2, start_lba: 40, is_audio: true, ..Default::default() },
            ],
            leadout_lba: 100,
        }
    }

    fn opts(offset: i64) -> RipOptions {
        RipOptions { read_offset: offset, cache_flush_sectors: 10, ..Default::default() }
    }

    #[test]
    fn layout_positive_and_negative_offset() {
        let r = RipRange { start_lba: 0, end_lba: 100 };
        let l = RawLayout::new(r, 6);
        assert_eq!((l.first_sector, l.sectors, l.audio_byte_offset), (0, 101, 24));
        let l = RawLayout::new(r, -600);
        assert_eq!((l.first_sector, l.sectors, l.audio_byte_offset), (-2, 101, (2 * 588 - 600) * 4));
        let l = RawLayout::new(r, 0);
        assert_eq!((l.first_sector, l.sectors, l.audio_byte_offset), (0, 100, 0));
        assert_eq!(l.audio_bytes, 100 * 2352);
    }

    #[test]
    fn flaky_sector_is_corrected() {
        let mut d = SimDrive::new(toc(), 0);
        d.flaky.insert(55, 1); // eerste lezing fout
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let (_, rep) = rip_to_raw(&mut d, &toc(), &opts(0), tmp.path(), &mut |_, _, _| {}).unwrap();
        assert_eq!(rep.corrected_sectors, vec![55]);
        assert!(rep.is_clean());
    }

    #[test]
    fn unstable_sector_is_reported() {
        let mut d = SimDrive::new(toc(), 0);
        d.unstable.push(70);
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let mut o = opts(0);
        o.max_retries = 3;
        let (_, rep) = rip_to_raw(&mut d, &toc(), &o, tmp.path(), &mut |_, _, _| {}).unwrap();
        assert_eq!(rep.suspicious_sectors, vec![70]);
        assert!(!rep.is_clean());
    }

    #[test]
    fn refused_block_is_read_sector_by_sector() {
        let mut d = SimDrive::new(toc(), 0);
        d.refuse.push(57);
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let mut o = opts(0);
        o.max_retries = 2;
        let (_, rep) = rip_to_raw(&mut d, &toc(), &o, tmp.path(), &mut |_, _, _| {}).unwrap();
        // De rip gaat door; alleen de geweigerde sector is verdacht, de rest van het blok is gelezen.
        assert_eq!(rep.suspicious_sectors, vec![57]);
        let mut good = vec![0u8; SB];
        let mut sim = SimDrive::new(toc(), 0);
        sim.read_audio(56, 1, &mut good).unwrap();
        let raw = std::fs::read(tmp.path()).unwrap();
        let l = RawLayout::new(toc().rip_range().unwrap(), 0);
        let at = |s: i32| (s - l.first_sector) as usize * SB;
        assert_eq!(&raw[at(56)..at(56) + SB], &good[..]);
        assert!(raw[at(57)..at(57) + SB].iter().all(|&b| b == 0));
    }
}
