//! FLAC schrijven (pure Rust via flacenc), tags (Vorbis comments) en een
//! controle door het bestand terug te decoderen.

use flacenc::component::BitRepr;
use flacenc::error::{SourceError, Verify};
use flacenc::source::{Fill, Source};
use std::path::Path;

/// Bron die PCM (16-bit stereo, little-endian) uit een `Read` haalt.
struct PcmSource<R: std::io::Read> {
    inner: R,
    remaining: u64,
    buf: Vec<u8>,
}

impl<R: std::io::Read> Source for PcmSource<R> {
    fn channels(&self) -> usize {
        2
    }
    fn bits_per_sample(&self) -> usize {
        16
    }
    fn sample_rate(&self) -> usize {
        44_100
    }
    fn read_samples<F: Fill>(&mut self, block_size: usize, dest: &mut F) -> Result<usize, SourceError> {
        let n = ((block_size * 4) as u64).min(self.remaining) as usize;
        self.buf.resize(n, 0);
        self.inner.read_exact(&mut self.buf).map_err(SourceError::from_io_error)?;
        self.remaining -= n as u64;
        dest.fill_le_bytes(&self.buf, 2)?;
        Ok(n / 4)
    }
    fn len_hint(&self) -> Option<usize> {
        Some((self.remaining / 4) as usize)
    }
}

/// Codeert `bytes` PCM-bytes uit `pcm` naar een FLAC-stroom (zonder tags).
pub fn encode<R: std::io::Read>(pcm: R, bytes: u64) -> anyhow::Result<Vec<u8>> {
    let config = flacenc::config::Encoder::default()
        .into_verified()
        .map_err(|(_, e)| anyhow::anyhow!("FLAC-config: {e:?}"))?;
    let block = config.block_size;
    let mut src = PcmSource { inner: pcm, remaining: bytes, buf: Vec::new() };
    let stream = flacenc::encode_with_fixed_block_size(&config, &mut src, block)
        .map_err(|e| anyhow::anyhow!("FLAC-encoding mislukt: {e:?}"))?;
    let mut sink = flacenc::bitsink::ByteSink::new();
    stream.write(&mut sink).map_err(|e| anyhow::anyhow!("FLAC schrijven: {e:?}"))?;
    let mut out = sink.as_slice().to_vec();
    fix_streaminfo(&mut out, block as u16)?;
    Ok(out)
}

/// Bij vaste blokgrootte moeten min- en max-blokgrootte gelijk zijn; het
/// (kortere) laatste blok telt niet mee voor het minimum.
fn fix_streaminfo(flac: &mut [u8], block: u16) -> anyhow::Result<()> {
    anyhow::ensure!(flac.len() > 42 && &flac[..4] == b"fLaC" && flac[4] & 0x7F == 0, "geen geldige FLAC-stroom");
    flac[8..10].copy_from_slice(&block.to_be_bytes());
    flac[10..12].copy_from_slice(&block.to_be_bytes());
    Ok(())
}

/// Metadatablokken en audioframes van een FLAC-bestand.
struct Parsed {
    /// (type, data) zonder de 4-byte koppen.
    blocks: Vec<(u8, Vec<u8>)>,
    frames_at: usize,
}

fn parse(flac: &[u8]) -> anyhow::Result<Parsed> {
    anyhow::ensure!(flac.len() >= 8 && &flac[..4] == b"fLaC", "geen FLAC-bestand");
    let mut p = 4;
    let mut blocks = Vec::new();
    loop {
        anyhow::ensure!(p + 4 <= flac.len(), "FLAC-metadata afgebroken");
        let last = flac[p] & 0x80 != 0;
        let kind = flac[p] & 0x7F;
        let len = u32::from_be_bytes([0, flac[p + 1], flac[p + 2], flac[p + 3]]) as usize;
        anyhow::ensure!(p + 4 + len <= flac.len(), "FLAC-metadata afgebroken");
        blocks.push((kind, flac[p + 4..p + 4 + len].to_vec()));
        p += 4 + len;
        if last {
            break;
        }
    }
    Ok(Parsed { blocks, frames_at: p })
}

const VORBIS_COMMENT: u8 = 4;
const PADDING: u8 = 1;
const PICTURE: u8 = 6;

fn vorbis_comment(tags: &[(String, String)]) -> Vec<u8> {
    let vendor = concat!("CD-Ripper ", env!("CARGO_PKG_VERSION"));
    let mut v = Vec::new();
    v.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    v.extend_from_slice(vendor.as_bytes());
    let items: Vec<_> = tags.iter().filter(|(_, val)| !val.is_empty()).collect();
    v.extend_from_slice(&(items.len() as u32).to_le_bytes());
    for (k, val) in items {
        let s = format!("{}={}", k.to_ascii_uppercase(), val);
        v.extend_from_slice(&(s.len() as u32).to_le_bytes());
        v.extend_from_slice(s.as_bytes());
    }
    v
}

/// Zet tags (en eventueel een hoesafbeelding als PICTURE-blok) in een
/// FLAC-stroom; bestaande tags/afbeeldingen worden vervangen.
pub fn with_tags(flac: &[u8], tags: &[(String, String)], picture: Option<&[u8]>) -> anyhow::Result<Vec<u8>> {
    let parsed = parse(flac)?;
    let mut blocks: Vec<(u8, Vec<u8>)> = parsed
        .blocks
        .into_iter()
        .filter(|(k, _)| *k != VORBIS_COMMENT && *k != PADDING && *k != PICTURE)
        .collect();
    blocks.push((VORBIS_COMMENT, vorbis_comment(tags)));
    if let Some(img) = picture {
        blocks.push((PICTURE, picture_block(img)));
    }
    blocks.push((PADDING, vec![0; 4096]));
    let mut out = b"fLaC".to_vec();
    let n = blocks.len();
    for (i, (kind, data)) in blocks.into_iter().enumerate() {
        let flag = if i + 1 == n { 0x80 } else { 0 };
        out.push(flag | kind);
        out.extend_from_slice(&(data.len() as u32).to_be_bytes()[1..]);
        out.extend_from_slice(&data);
    }
    out.extend_from_slice(&flac[parsed.frames_at..]);
    Ok(out)
}

fn picture_block(img: &[u8]) -> Vec<u8> {
    let mime = if img.starts_with(&[0x89, b'P', b'N', b'G']) { "image/png" } else { "image/jpeg" };
    let mut v = Vec::new();
    v.extend_from_slice(&3u32.to_be_bytes()); // voorkant
    v.extend_from_slice(&(mime.len() as u32).to_be_bytes());
    v.extend_from_slice(mime.as_bytes());
    v.extend_from_slice(&0u32.to_be_bytes()); // geen omschrijving
    for _ in 0..4 {
        v.extend_from_slice(&0u32.to_be_bytes()); // breedte, hoogte, diepte, kleuren onbekend
    }
    v.extend_from_slice(&(img.len() as u32).to_be_bytes());
    v.extend_from_slice(img);
    v
}

/// Vervangt de tags van een bestaand FLAC-bestand (audio blijft gelijk).
pub fn retag_file(path: &Path, tags: &[(String, String)], picture: Option<&[u8]>) -> anyhow::Result<()> {
    let data = std::fs::read(path)?;
    let new = with_tags(&data, tags, picture)?;
    let tmp = path.with_extension("flac.tmp");
    std::fs::write(&tmp, new)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Decodeert een FLAC-stroom volledig en geeft CRC32 en aantal samples van
/// de PCM terug. Zo controleren we dat het bestand exact de rip bevat.
pub fn decode_crc(flac: &[u8]) -> anyhow::Result<(u32, u64)> {
    let mut reader = claxon::FlacReader::new(std::io::Cursor::new(flac))?;
    let info = reader.streaminfo();
    anyhow::ensure!(info.channels == 2 && info.bits_per_sample == 16, "onverwacht FLAC-formaat");
    let mut crc = crc32fast::Hasher::new();
    let mut n = 0u64;
    let mut buf = Vec::with_capacity(1 << 16);
    let mut samples = reader.samples();
    loop {
        buf.clear();
        for _ in 0..8192 {
            match samples.next() {
                Some(s) => buf.extend_from_slice(&(s? as i16).to_le_bytes()),
                None => break,
            }
        }
        if buf.is_empty() {
            break;
        }
        n += buf.len() as u64 / 2;
        crc.update(&buf);
    }
    Ok((crc.finalize(), n / 2))
}

/// Leest de tags van een FLAC-bestand.
pub fn read_tags(path: &Path) -> anyhow::Result<Vec<(String, String)>> {
    let data = std::fs::read(path)?;
    let parsed = parse(&data)?;
    let Some((_, v)) = parsed.blocks.iter().find(|(k, _)| *k == VORBIS_COMMENT) else { return Ok(Vec::new()) };
    let rd = |o: usize| v.get(o..o + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize);
    let mut p = 4 + rd(0).unwrap_or(0);
    let n = rd(p).unwrap_or(0);
    p += 4;
    let mut out = Vec::new();
    for _ in 0..n {
        let Some(len) = rd(p) else { break };
        let Some(s) = v.get(p + 4..p + 4 + len) else { break };
        if let Some((k, val)) = String::from_utf8_lossy(s).split_once('=') {
            out.push((k.to_string(), val.to_string()));
        }
        p += 4 + len;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm(samples: usize) -> Vec<u8> {
        (0..samples * 2).flat_map(|i| (((i * 7919) % 65536) as u16).to_le_bytes()).collect()
    }

    #[test]
    fn roundtrip_crc_and_streaminfo() {
        let data = pcm(10_000);
        let flac = encode(&data[..], data.len() as u64).unwrap();
        // min == max blokgrootte
        assert_eq!(flac[8..10], flac[10..12]);
        let (crc, n) = decode_crc(&flac).unwrap();
        assert_eq!(n, 10_000);
        assert_eq!(crc, crc32fast::hash(&data));
    }

    #[test]
    fn tags_are_replaced() {
        let data = pcm(5000);
        let flac = encode(&data[..], data.len() as u64).unwrap();
        let tagged = with_tags(&flac, &[("TITLE".into(), "Één".into())], None).unwrap();
        let again = with_tags(&tagged, &[("ARTIST".into(), "X".into())], Some(&[0xFF, 0xD8, 1, 2])).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.flac");
        std::fs::write(&p, &again).unwrap();
        assert_eq!(read_tags(&p).unwrap(), vec![("ARTIST".to_string(), "X".to_string())]);
        assert_eq!(decode_crc(&again).unwrap().0, crc32fast::hash(&data));
    }
}
