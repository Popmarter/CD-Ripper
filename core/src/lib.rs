//! Kern van CD-Ripper: TOC en subkanaal lezen, secure rip met
//! read-offset-correctie, AccurateRip- en CTDB-controle, FLAC, en
//! DR- en LUFS-meting.

pub mod accuraterip;
pub mod ctdb;
pub mod drive;
pub mod flac;
pub mod measure;
pub mod offsets;
pub mod pipeline;
pub mod rip;
pub mod toc;
