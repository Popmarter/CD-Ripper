//! Rip-kern van CD-Ripper: TOC en subkanaal lezen, secure rip met
//! read-offset-correctie, AccurateRip-controle en FLAC per track.

pub mod accuraterip;
pub mod album;
pub mod ctdb;
pub mod discogs;
pub mod dump;
pub mod mbdump;
pub mod drive;
pub mod flac;
pub mod history;
pub mod loudness;
pub mod musicbrainz;
pub mod offsets;
pub mod pipeline;
pub mod reload;
pub mod rip;
pub mod toc;
pub mod variants;
