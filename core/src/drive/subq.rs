//! Q-subkanaal: uitpakken uit ruwe P-W-data, CRC-controle en de
//! velden die we nodig hebben (tracknummer en index, voor pauzes/pregaps).

/// Een gecontroleerd Q-frame (positie-informatie, ADR 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QFrame {
    pub adr: u8,
    pub control: u8,
    /// Tracknummer (binair, niet BCD). 0xAA = lead-out.
    pub track: u8,
    /// Index binnen de track (0 = pauze vóór de track).
    pub index: u8,
}

/// Haalt de 12 bytes van het Q-kanaal uit 96 bytes ruwe P-W-subcode
/// (elke byte bevat één bit van elk kanaal; Q is bit 6).
pub fn deinterleave_q(raw: &[u8]) -> [u8; 12] {
    let mut q = [0u8; 12];
    for (i, b) in raw.iter().take(96).enumerate() {
        if b & 0x40 != 0 {
            q[i / 8] |= 0x80 >> (i % 8);
        }
    }
    q
}

/// CRC-16/CCITT (polynoom 0x1021, start 0), zoals in het Q-kanaal.
fn crc16(data: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &b in data {
        crc ^= u16::from(b) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x1021 } else { crc << 1 };
        }
    }
    crc
}

fn bcd(b: u8) -> Option<u8> {
    let (hi, lo) = (b >> 4, b & 0x0F);
    (hi < 10 && lo < 10).then_some(hi * 10 + lo)
}

/// Controleert de CRC (die op de disc geïnverteerd staat) en leest
/// tracknummer en index. Alleen ADR-1-frames (positie) geven een resultaat.
pub fn parse_q(q: &[u8; 12]) -> Option<QFrame> {
    let stored = u16::from_be_bytes([q[10], q[11]]);
    if crc16(&q[..10]) != !stored {
        return None;
    }
    let adr = q[0] & 0x0F;
    let control = q[0] >> 4;
    if adr != 1 {
        return None;
    }
    let track = if q[1] == 0xAA { 0xAA } else { bcd(q[1])? };
    let index = bcd(q[2])?;
    Some(QFrame { adr, control, track, index })
}

/// Maakt een geldig Q-frame (voor tests en het gesimuleerde station).
pub fn make_q(track: u8, index: u8) -> [u8; 12] {
    let to_bcd = |v: u8| ((v / 10) << 4) | (v % 10);
    let mut q = [0u8; 12];
    q[0] = 0x01;
    q[1] = to_bcd(track);
    q[2] = to_bcd(index);
    let crc = !crc16(&q[..10]);
    q[10..12].copy_from_slice(&crc.to_be_bytes());
    q
}

/// Zet 12 Q-bytes om naar 96 bytes ruwe P-W-subcode (alleen het Q-kanaal).
pub fn interleave_q(q: &[u8; 12]) -> [u8; 96] {
    let mut raw = [0u8; 96];
    for (i, r) in raw.iter_mut().enumerate() {
        if q[i / 8] & (0x80 >> (i % 8)) != 0 {
            *r = 0x40;
        }
    }
    raw
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_crc() {
        let q = make_q(12, 0);
        let raw = interleave_q(&q);
        assert_eq!(deinterleave_q(&raw), q);
        let f = parse_q(&q).unwrap();
        assert_eq!((f.track, f.index), (12, 0));
        let mut bad = q;
        bad[2] ^= 1;
        assert!(parse_q(&bad).is_none());
    }

    #[test]
    fn crc_known_value() {
        // CRC-16/XMODEM van "123456789" is 0x31C3.
        assert_eq!(crc16(b"123456789"), 0x31C3);
    }
}
