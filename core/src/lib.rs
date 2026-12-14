//! Rip-kern van CD-Ripper: TOC en subkanaal lezen, secure rip met
//! read-offset-correctie, AccurateRip-controle en FLAC per track.

pub mod accuraterip;
pub mod ctdb;
pub mod drive;
pub mod flac;
pub mod offsets;
pub mod pipeline;
pub mod rip;
pub mod toc;
