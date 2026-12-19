//! Toegang tot het cd-station. Elke backend implementeert [`CdDrive`].

pub mod scsi;
pub mod sim;
pub mod subq;

#[cfg(windows)]
pub mod windows;


use crate::toc::Toc;

/// Merk, model en firmware zoals het station die meldt.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DriveModel {
    pub vendor: String,
    pub product: String,
    pub revision: String,
}

impl std::fmt::Display for DriveModel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let parts: Vec<&str> =
            [&self.vendor, &self.product, &self.revision].iter().map(|s| s.as_str()).filter(|s| !s.is_empty()).collect();
        write!(f, "{}", parts.join(" "))
    }
}

pub trait CdDrive {
    /// Korte omschrijving (merk/model) voor log en offset-opzoeking.
    fn description(&self) -> String;

    /// Merk/model, als de backend dat kan uitlezen.
    fn model(&self) -> Option<DriveModel> {
        None
    }

    fn read_toc(&mut self) -> anyhow::Result<Toc>;

    /// Leest `count` ruwe CD-DA-sectoren (2352 bytes, little-endian
    /// 16-bit stereo) vanaf `lba` in `buf`.
    fn read_audio(&mut self, lba: i32, count: u32, buf: &mut [u8]) -> anyhow::Result<()>;

    /// Hoeveel sectoren de backend per leesopdracht aankan.
    fn max_sectors_per_read(&self) -> u32 {
        20
    }

    /// Vaste offset (alleen het gesimuleerde station).
    fn known_offset(&self) -> Option<i64> {
        None
    }

    /// Opent de lade (na de rip).
    fn eject(&mut self) -> anyhow::Result<()> {
        Ok(())
    }

    /// `true` als er een cd in het station ligt.
    fn media_present(&mut self) -> bool {
        true
    }

    /// Media Catalog Number (barcode) uit het subkanaal, als de cd die heeft.
    fn read_mcn(&mut self) -> anyhow::Result<Option<String>> {
        Ok(None)
    }

    /// ISRC van een track uit het subkanaal, als die er is.
    fn read_isrc(&mut self, _track: u8) -> anyhow::Result<Option<String>> {
        Ok(None)
    }

    /// Q-subkanaal van één sector (12 bytes, CRC gecontroleerd), of `None`
    /// als de backend geen subkanaal kan lezen.
    fn read_q(&mut self, _lba: i32) -> anyhow::Result<Option<subq::QFrame>> {
        Ok(None)
    }
}

/// `true` als de app met een gesimuleerd station draait (CDRIP_SIM=1).
pub fn simulated() -> bool {
    std::env::var_os("CDRIP_SIM").is_some_and(|v| v == "1")
}

/// Stationsletters van alle cd-stations.
pub fn list() -> Vec<String> {
    if simulated() {
        return vec!["S:".into()];
    }
    #[cfg(windows)]
    {
        windows::list_drives()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// `true` als er een cd in het station ligt; snel genoeg om elke seconde
/// te vragen (het station wordt niet geïdentificeerd).
pub fn media_present(letter: &str) -> bool {
    if simulated() {
        return true;
    }
    #[cfg(windows)]
    {
        windows::media_present(letter)
    }
    #[cfg(not(windows))]
    {
        let _ = letter;
        false
    }
}

/// Opent een station.
pub fn open(letter: &str) -> anyhow::Result<Box<dyn CdDrive + Send>> {
    if simulated() {
        return Ok(Box::new(sim::SimDrive::demo()));
    }
    #[cfg(windows)]
    {
        Ok(Box::new(windows::WinDrive::open(letter)?))
    }
    #[cfg(not(windows))]
    {
        anyhow::bail!("cd-stations worden alleen op Windows ondersteund ({letter})")
    }
}
