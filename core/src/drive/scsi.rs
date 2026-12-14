//! Platformonafhankelijke opbouw van SCSI/MMC-commando's en het parsen van
//! de antwoorden. Het versturen gebeurt per platform (zie `windows.rs`).

use super::DriveModel;
use crate::toc::{Toc, TocTrack};

pub const LEADOUT_TRACK: u8 = 0xAA;

/// INQUIRY (6 bytes), 36 bytes antwoord.
pub fn inquiry_cdb() -> [u8; 6] {
    [0x12, 0, 0, 0, 36, 0]
}

/// Merk, model en firmware uit een INQUIRY-antwoord.
pub fn parse_inquiry(data: &[u8]) -> DriveModel {
    let field = |r: std::ops::Range<usize>| {
        data.get(r).map(|b| String::from_utf8_lossy(b).trim().to_string()).unwrap_or_default()
    };
    DriveModel { vendor: field(8..16), product: field(16..32), revision: field(32..36) }
}

/// READ TOC/PMA/ATIP, formaat 0, adressen als LBA.
pub fn read_toc_cdb(alloc_len: u16) -> [u8; 10] {
    let [hi, lo] = alloc_len.to_be_bytes();
    [0x43, 0, 0, 0, 0, 0, 1, hi, lo, 0]
}

pub fn parse_toc(data: &[u8]) -> anyhow::Result<Toc> {
    anyhow::ensure!(data.len() >= 4, "TOC-antwoord te kort");
    let len = usize::from(u16::from_be_bytes([data[0], data[1]])) + 2;
    let data = &data[..len.min(data.len())];
    let mut tracks = Vec::new();
    let mut leadout = None;
    for desc in data[4..].as_chunks::<8>().0 {
        let control = desc[1] & 0x0F;
        let number = desc[2];
        let lba = i32::from_be_bytes([desc[4], desc[5], desc[6], desc[7]]);
        if number == LEADOUT_TRACK {
            leadout = Some(lba);
        } else {
            tracks.push(TocTrack {
                number,
                start_lba: lba,
                is_audio: control & 0x04 == 0,
                pre_emphasis: control & 0x04 == 0 && control & 0x01 != 0,
                copy_permitted: control & 0x02 != 0,
            });
        }
    }
    let leadout_lba = leadout.ok_or_else(|| anyhow::anyhow!("geen lead-out in TOC"))?;
    anyhow::ensure!(!tracks.is_empty(), "geen tracks in TOC");
    Ok(Toc { tracks, leadout_lba })
}

/// READ CD (0xBE): alleen CD-DA, alleen gebruikersdata (2352 bytes/sector),
/// geen C2-foutinformatie en geen subkanaal.
pub fn read_cd_cdb(lba: i32, count: u32) -> [u8; 12] {
    let l = lba.to_be_bytes();
    let c = count.to_be_bytes();
    [0xBE, 0x04, l[0], l[1], l[2], l[3], c[1], c[2], c[3], 0x10, 0, 0]
}

/// READ CD met één sector audio plus 96 bytes ruwe P-W-subcode (2448 bytes).
pub fn read_cd_sub_cdb(lba: i32) -> [u8; 12] {
    let l = lba.to_be_bytes();
    [0xBE, 0x04, l[0], l[1], l[2], l[3], 0, 0, 1, 0x10, 0x01, 0]
}

/// READ SUB-CHANNEL (0x42): format 2 = MCN, format 3 = ISRC van `track`.
pub fn read_subchannel_cdb(format: u8, track: u8) -> [u8; 10] {
    [0x42, 0, 0x40, format, 0, 0, track, 0, 24, 0]
}

/// MCN uit een READ SUB-CHANNEL-antwoord (format 2). Windows' IOCTL
/// READ_Q_CHANNEL geeft dezelfde indeling.
pub fn parse_mcn(d: &[u8]) -> Option<String> {
    if d.len() < 22 || d[8] & 0x80 == 0 {
        return None;
    }
    let s: String = d[9..22].iter().map(|&b| b as char).collect();
    let s = s.trim_end_matches('\0').trim().to_string();
    (s.len() == 13 && s.bytes().all(|b| b.is_ascii_digit()) && s.bytes().any(|b| b != b'0')).then_some(s)
}

/// ISRC uit een READ SUB-CHANNEL-antwoord (format 3).
pub fn parse_isrc(d: &[u8]) -> Option<String> {
    if d.len() < 21 || d[8] & 0x80 == 0 {
        return None;
    }
    let s: String = d[9..21].iter().map(|&b| b as char).collect();
    let s = s.trim_end_matches('\0').trim().to_string();
    (s.len() == 12 && s.bytes().all(|b| b.is_ascii_alphanumeric()) && s.bytes().any(|b| b != b'0')).then_some(s)
}

/// START STOP UNIT met LoEj: lade openen.
pub fn eject_cdb() -> [u8; 6] {
    [0x1B, 0, 0, 0, 0x02, 0]
}

/// Leesbare omschrijving van SCSI-sense-data (fixed format).
pub fn describe_sense(sense: &[u8]) -> String {
    if sense.len() < 14 {
        return "geen sense-data".into();
    }
    let (key, asc) = (sense[2] & 0x0F, sense[12]);
    if key == 0x02 && asc == 0x3A {
        return "geen cd in het station (lade open?)".into();
    }
    format!("sense key {key:#x}, ASC {asc:#04x}, ASCQ {:#04x}", sense[13])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_toc_with_data_track_and_leadout() {
        let mut d = vec![0u8, 0, 1, 3];
        for (ctrl, n, lba) in [(0x10u8, 1u8, 0i32), (0x10, 2, 20000), (0x14, 3, 60000), (0x14, 0xAA, 80000)] {
            d.extend_from_slice(&[0, ctrl, n, 0]);
            d.extend_from_slice(&lba.to_be_bytes());
        }
        let len = (d.len() - 2) as u16;
        d[..2].copy_from_slice(&len.to_be_bytes());
        let toc = parse_toc(&d).unwrap();
        assert_eq!(toc.tracks.len(), 3);
        assert!(toc.tracks[1].is_audio);
        assert!(!toc.tracks[2].is_audio);
        assert_eq!(toc.leadout_lba, 80000);
    }

    #[test]
    fn read_cd_cdb_layout() {
        let cdb = read_cd_cdb(0x0102_0304, 20);
        assert_eq!(cdb, [0xBE, 0x04, 1, 2, 3, 4, 0, 0, 20, 0x10, 0, 0]);
    }

    #[test]
    fn mcn_and_isrc() {
        let mut d = vec![0u8; 24];
        d[8] = 0x80;
        d[9..22].copy_from_slice(b"5099746339029");
        assert_eq!(parse_mcn(&d).as_deref(), Some("5099746339029"));
        d[8] = 0;
        assert_eq!(parse_mcn(&d), None);
        let mut d = vec![0u8; 24];
        d[8] = 0x80;
        d[9..21].copy_from_slice(b"USSM19900001");
        assert_eq!(parse_isrc(&d).as_deref(), Some("USSM19900001"));
    }

    #[test]
    fn inquiry_fields() {
        let mut d = vec![0u8; 36];
        d[8..16].copy_from_slice(b"PLEXTOR ");
        d[16..32].copy_from_slice(b"DVDR   PX-716A  ");
        d[32..36].copy_from_slice(b"1.11");
        let m = parse_inquiry(&d);
        assert_eq!((m.vendor.as_str(), m.product.as_str(), m.revision.as_str()), ("PLEXTOR", "DVDR   PX-716A", "1.11"));
        assert_eq!(m.to_string(), "PLEXTOR DVDR   PX-716A 1.11");
    }
}
