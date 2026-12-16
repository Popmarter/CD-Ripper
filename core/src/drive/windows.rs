//! Native Windows-backend. Bij voorkeur stuurt hij MMC-commando's (READ TOC,
//! READ CD) via SCSI Pass Through Direct (SPTI) naar het station. Windows
//! staat SPTI vaak alleen toe voor administrators; zonder die rechten valt
//! de backend terug op de gewone CD-ROM-IOCTL's van Windows
//! (READ_TOC_EX en RAW_READ), die voor elke gebruiker werken.

use super::{scsi, subq, CdDrive, DriveModel};
use crate::toc::{Toc, BYTES_PER_SECTOR};
use std::ffi::c_void;

type Handle = *mut c_void;
const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_READ: u32 = 1;
const FILE_SHARE_WRITE: u32 = 2;
const OPEN_EXISTING: u32 = 3;
const DRIVE_CDROM: u32 = 5;
const IOCTL_SCSI_PASS_THROUGH_DIRECT: u32 = 0x0004_D014;
const SCSI_IOCTL_DATA_IN: u8 = 1;
const IOCTL_STORAGE_QUERY_PROPERTY: u32 = 0x002D_1400;
const IOCTL_CDROM_READ_TOC_EX: u32 = 0x0002_4054;
const IOCTL_CDROM_RAW_READ: u32 = 0x0002_403E;
const TRACK_MODE_CDDA: u32 = 2;
const TRACK_MODE_RAW_WITH_SUBCODE: u32 = 5;
const IOCTL_CDROM_READ_Q_CHANNEL: u32 = 0x0002_402C;
const IOCTL_STORAGE_EJECT_MEDIA: u32 = 0x002D_4808;
const IOCTL_STORAGE_CHECK_VERIFY: u32 = 0x002D_4800;
const ERROR_ACCESS_DENIED: i32 = 5;
const ERROR_NOT_READY: i32 = 21;
const ERROR_MEDIA_CHANGED: i32 = 1110;
/// Snelle controle zonder leesrechten (FILE_ANY_ACCESS).
const IOCTL_STORAGE_CHECK_VERIFY2: u32 = 0x002D_0800;
/// Grootte van de uitgelijnde transferbuffer (ruim boven 20 x 2352 bytes).
const BOUNCE_SIZE: usize = 64 * 1024;
/// Veel adapters (USB, AHCI) eisen een uitgelijnde databuffer; met een
/// paginagrens zit je altijd goed.
const BOUNCE_ALIGN: usize = 4096;

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *mut c_void,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn DeviceIoControl(
        h: Handle,
        code: u32,
        inbuf: *mut c_void,
        insize: u32,
        outbuf: *mut c_void,
        outsize: u32,
        returned: *mut u32,
        overlapped: *mut c_void,
    ) -> i32;
    fn CloseHandle(h: Handle) -> i32;
    fn GetLogicalDrives() -> u32;
    fn GetDriveTypeW(root: *const u16) -> u32;
}

#[repr(C)]
#[derive(Default)]
struct ScsiPassThroughDirect {
    length: u16,
    scsi_status: u8,
    path_id: u8,
    target_id: u8,
    lun: u8,
    cdb_length: u8,
    sense_info_length: u8,
    data_in: u8,
    data_transfer_length: u32,
    timeout_value: u32,
    data_buffer: usize,
    sense_info_offset: u32,
    cdb: [u8; 16],
}

// Moet exact overeenkomen met SCSI_PASS_THROUGH_DIRECT uit ntddscsi.h.
#[cfg(target_pointer_width = "64")]
const _: () = assert!(std::mem::size_of::<ScsiPassThroughDirect>() == 56);

#[repr(C)]
#[derive(Default)]
struct SptdWithSense {
    sptd: ScsiPassThroughDirect,
    sense: [u8; 32],
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Stationsletters van alle cd/dvd-stations, bijvoorbeeld `["D:"]`.
pub fn list_drives() -> Vec<String> {
    let mask = unsafe { GetLogicalDrives() };
    (0..26u8)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| format!("{}:", (b'A' + i) as char))
        .filter(|d| unsafe { GetDriveTypeW(wide(&format!("{d}\\")).as_ptr()) } == DRIVE_CDROM)
        .collect()
}

/// Snelle controle of er een cd in het station ligt, zonder het station
/// te identificeren (geen INQUIRY): handig om de lade elke seconde te bewaken.
pub fn media_present(letter: &str) -> bool {
    let letter = format!("{}:", letter.trim_end_matches(['\\', ':']).to_ascii_uppercase());
    let path = wide(&format!("\\\\.\\{letter}"));
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return false;
    }
    let mut returned = 0u32;
    let ok = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_CHECK_VERIFY2,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        )
    };
    let err = std::io::Error::last_os_error().raw_os_error();
    unsafe {
        CloseHandle(handle);
    }
    // "Media gewisseld" betekent: er is net een cd geplaatst.
    if ok != 0 || err == Some(ERROR_MEDIA_CHANGED) {
        return true;
    }
    if err == Some(ERROR_NOT_READY) {
        return false;
    }
    // Niet elk stuurprogramma kent de snelle controle: dan de gewone, met leesrechten.
    media_present_read(&letter)
}

fn media_present_read(letter: &str) -> bool {
    let path = wide(&format!("\\\\.\\{letter}"));
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return false;
    }
    let mut returned = 0u32;
    let ok = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_CHECK_VERIFY,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        )
    };
    let err = std::io::Error::last_os_error().raw_os_error();
    unsafe {
        CloseHandle(handle);
    }
    ok != 0 || err == Some(ERROR_MEDIA_CHANGED)
}

/// Paginagrens-uitgelijnde buffer voor SPTI-transfers.
struct Bounce {
    ptr: *mut u8,
}

impl Bounce {
    fn new() -> Self {
        let layout = std::alloc::Layout::from_size_align(BOUNCE_SIZE, BOUNCE_ALIGN).unwrap();
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        Self { ptr }
    }
}

impl Drop for Bounce {
    fn drop(&mut self) {
        let layout = std::alloc::Layout::from_size_align(BOUNCE_SIZE, BOUNCE_ALIGN).unwrap();
        unsafe { std::alloc::dealloc(self.ptr, layout) }
    }
}

pub struct WinDrive {
    handle: Handle,
    letter: String,
    model: Option<DriveModel>,
    ident_error: String,
    bounce: Bounce,
    /// `false` als Windows SPTI weigert: dan de CD-ROM-IOCTL's gebruiken.
    spti: bool,
}

fn is_access_denied(e: &anyhow::Error) -> bool {
    e.downcast_ref::<std::io::Error>().and_then(std::io::Error::raw_os_error) == Some(ERROR_ACCESS_DENIED)
}

impl WinDrive {
    /// Opent een station, bijvoorbeeld `"D:"` of `"D"`.
    pub fn open(letter: &str) -> anyhow::Result<Self> {
        let letter = format!("{}:", letter.trim_end_matches(['\\', ':']).to_ascii_uppercase());
        let path = wide(&format!("\\\\.\\{letter}"));
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            anyhow::bail!("kan station {letter} niet openen: {}", std::io::Error::last_os_error());
        }
        let mut d = Self {
            handle,
            letter,
            model: None,
            ident_error: String::new(),
            bounce: Bounce::new(),
            spti: true,
        };
        let mut inq = [0u8; 36];
        let inquiry = d.command(&scsi::inquiry_cdb(), &mut inq, 10);
        if inquiry.as_ref().is_err_and(is_access_denied) {
            d.spti = false;
        }
        let empty = |m: &DriveModel| m.vendor.is_empty() && m.product.is_empty();
        match inquiry {
            Ok(()) if !empty(&scsi::parse_inquiry(&inq)) => d.model = Some(scsi::parse_inquiry(&inq)),
            inquiry => match d.storage_identity() {
                Ok(m) if !empty(&m) => d.model = Some(m),
                other => {
                    d.ident_error = match (inquiry, other) {
                        (Err(e), _) if !is_access_denied(&e) => format!("INQUIRY: {e:#}"),
                        (_, Err(e)) => format!("{e:#}"),
                        _ => "geen naam gemeld".into(),
                    };
                }
            },
        }
        Ok(d)
    }

    /// Merk/model via IOCTL_STORAGE_QUERY_PROPERTY (gaat niet via SCSI).
    fn storage_identity(&self) -> anyhow::Result<DriveModel> {
        // STORAGE_PROPERTY_QUERY { PropertyId = StorageDeviceProperty (0),
        // QueryType = PropertyStandardQuery (0), AdditionalParameters[1] }
        let mut query = [0u32; 3];
        let mut out = vec![0u8; 1024];
        let mut returned = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                self.handle,
                IOCTL_STORAGE_QUERY_PROPERTY,
                query.as_mut_ptr().cast(),
                std::mem::size_of_val(&query) as u32,
                out.as_mut_ptr().cast(),
                out.len() as u32,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            anyhow::bail!("storage query: {}", std::io::Error::last_os_error());
        }
        let out = &out[..returned as usize];
        let field = |at: usize| -> String {
            let off = out
                .get(at..at + 4)
                .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
                .unwrap_or(0);
            if off == 0 || off >= out.len() {
                return String::new();
            }
            let end = out[off..].iter().position(|&b| b == 0).map_or(out.len(), |p| off + p);
            String::from_utf8_lossy(&out[off..end]).trim().to_string()
        };
        // STORAGE_DEVICE_DESCRIPTOR: VendorIdOffset @12, ProductIdOffset @16,
        // ProductRevisionOffset @20.
        Ok(DriveModel { vendor: field(12), product: field(16), revision: field(20) })
    }

    fn command(&mut self, cdb: &[u8], data: &mut [u8], timeout_s: u32) -> anyhow::Result<()> {
        anyhow::ensure!(data.len() <= BOUNCE_SIZE, "transfer te groot");
        let mut p = SptdWithSense::default();
        p.sptd.length = std::mem::size_of::<ScsiPassThroughDirect>() as u16;
        p.sptd.cdb_length = cdb.len() as u8;
        p.sptd.cdb[..cdb.len()].copy_from_slice(cdb);
        p.sptd.data_in = SCSI_IOCTL_DATA_IN;
        p.sptd.data_transfer_length = data.len() as u32;
        p.sptd.data_buffer = self.bounce.ptr as usize;
        p.sptd.timeout_value = timeout_s;
        p.sptd.sense_info_length = p.sense.len() as u8;
        p.sptd.sense_info_offset = std::mem::offset_of!(SptdWithSense, sense) as u32;
        let size = std::mem::size_of::<SptdWithSense>() as u32;
        let mut returned = 0u32;
        let ptr = &mut p as *mut SptdWithSense as *mut c_void;
        let ok = unsafe {
            DeviceIoControl(
                self.handle,
                IOCTL_SCSI_PASS_THROUGH_DIRECT,
                ptr,
                size,
                ptr,
                size,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(anyhow::Error::new(std::io::Error::last_os_error()).context("SPTI-commando mislukt"));
        }
        if p.sptd.scsi_status != 0 {
            anyhow::bail!(
                "SCSI-status {:#x} ({}) bij commando {:#04x}",
                p.sptd.scsi_status,
                scsi::describe_sense(&p.sense),
                cdb[0]
            );
        }
        let got = unsafe { std::slice::from_raw_parts(self.bounce.ptr, data.len()) };
        data.copy_from_slice(got);
        Ok(())
    }
}

impl WinDrive {
    /// DeviceIoControl met uitvoer in de uitgelijnde buffer.
    fn ioctl_read(&mut self, code: u32, input: &mut [u8], out: &mut [u8]) -> anyhow::Result<usize> {
        anyhow::ensure!(out.len() <= BOUNCE_SIZE, "transfer te groot");
        let mut returned = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                self.handle,
                code,
                input.as_mut_ptr().cast(),
                input.len() as u32,
                self.bounce.ptr.cast(),
                out.len() as u32,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(anyhow::Error::new(std::io::Error::last_os_error())
                .context(format!("CD-ROM-IOCTL {code:#x} mislukt")));
        }
        let n = (returned as usize).min(out.len());
        out[..n].copy_from_slice(unsafe { std::slice::from_raw_parts(self.bounce.ptr, n) });
        Ok(n)
    }

    fn ioctl_read_toc(&mut self) -> anyhow::Result<Toc> {
        // CDROM_READ_TOC_EX: Format = TOC (0), Msf = 0 (LBA), SessionTrack = 1.
        let mut req = [0u8, 1, 0, 0];
        let mut buf = vec![0u8; 804];
        self.ioctl_read(IOCTL_CDROM_READ_TOC_EX, &mut req, &mut buf)?;
        scsi::parse_toc(&buf)
    }

    fn ioctl_read_audio(&mut self, lba: i32, count: u32, buf: &mut [u8]) -> anyhow::Result<()> {
        // RAW_READ_INFO { DiskOffset: i64 (sector x 2048), SectorCount: u32, TrackMode: u32 }
        let mut req = [0u8; 16];
        req[0..8].copy_from_slice(&(i64::from(lba) * 2048).to_le_bytes());
        req[8..12].copy_from_slice(&count.to_le_bytes());
        req[12..16].copy_from_slice(&TRACK_MODE_CDDA.to_le_bytes());
        let len = count as usize * BYTES_PER_SECTOR;
        let n = self.ioctl_read(IOCTL_CDROM_RAW_READ, &mut req, &mut buf[..len])?;
        anyhow::ensure!(n == len, "RAW_READ gaf {n} van {len} bytes");
        Ok(())
    }

    /// Eén sector audio + 96 bytes ruwe subcode via de IOCTL.
    fn ioctl_read_with_sub(&mut self, lba: i32, buf: &mut [u8; 2448]) -> anyhow::Result<()> {
        let mut req = [0u8; 16];
        req[0..8].copy_from_slice(&(i64::from(lba) * 2048).to_le_bytes());
        req[8..12].copy_from_slice(&1u32.to_le_bytes());
        req[12..16].copy_from_slice(&TRACK_MODE_RAW_WITH_SUBCODE.to_le_bytes());
        let n = self.ioctl_read(IOCTL_CDROM_RAW_READ, &mut req, buf)?;
        anyhow::ensure!(n == buf.len(), "RAW_READ met subcode gaf {n} bytes");
        Ok(())
    }

    /// READ SUB-CHANNEL (MCN = 2, ISRC = 3), via SPTI of de IOCTL.
    fn subchannel(&mut self, format: u8, track: u8) -> anyhow::Result<[u8; 24]> {
        let mut out = [0u8; 24];
        if self.spti {
            match self.command(&scsi::read_subchannel_cdb(format, track), &mut out, 10) {
                Ok(()) => return Ok(out),
                Err(e) if is_access_denied(&e) => self.spti = false,
                Err(e) => return Err(e),
            }
        }
        let mut req = [format, track];
        self.ioctl_read(IOCTL_CDROM_READ_Q_CHANNEL, &mut req, &mut out)?;
        Ok(out)
    }

    fn eject_impl(&mut self) -> anyhow::Result<()> {
        let mut none = [0u8; 0];
        let mut out = [0u8; 0];
        if self.ioctl_read(IOCTL_STORAGE_EJECT_MEDIA, &mut none, &mut out).is_ok() {
            return Ok(());
        }
        self.command(&scsi::eject_cdb(), &mut out, 30)
    }

    fn media_present_impl(&mut self) -> bool {
        let mut none = [0u8; 0];
        let mut out = [0u8; 0];
        match self.ioctl_read(IOCTL_STORAGE_CHECK_VERIFY, &mut none, &mut out) {
            Ok(_) => true,
            Err(e) => {
                e.downcast_ref::<std::io::Error>().and_then(std::io::Error::raw_os_error) == Some(ERROR_MEDIA_CHANGED)
            }
        }
    }
}

// De handle en buffer worden alleen vanuit één thread tegelijk gebruikt.
unsafe impl Send for WinDrive {}

impl Drop for WinDrive {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.handle);
        }
    }
}

impl CdDrive for WinDrive {
    fn description(&self) -> String {
        let via = if self.spti { "SPTI" } else { "Windows CD-ROM-IOCTL, zonder adminrechten" };
        let name = match &self.model {
            Some(m) => m.to_string(),
            None => format!("onbekend station [{}]", self.ident_error),
        };
        format!("{name} ({}, native via {via})", self.letter)
    }

    fn model(&self) -> Option<DriveModel> {
        self.model.clone()
    }

    fn read_toc(&mut self) -> anyhow::Result<Toc> {
        if self.spti {
            let mut buf = vec![0u8; 804];
            match self.command(&scsi::read_toc_cdb(buf.len() as u16), &mut buf, 30) {
                Ok(()) => return scsi::parse_toc(&buf),
                Err(e) if is_access_denied(&e) => self.spti = false,
                Err(e) => return Err(e),
            }
        }
        self.ioctl_read_toc().map_err(|e| {
            let code = e.downcast_ref::<std::io::Error>().and_then(std::io::Error::raw_os_error);
            if code == Some(ERROR_NOT_READY) {
                anyhow::anyhow!("geen cd gevonden in {} (lade open of disc nog niet ingelezen?)", self.letter)
            } else {
                e
            }
        })
    }

    fn read_audio(&mut self, lba: i32, count: u32, buf: &mut [u8]) -> anyhow::Result<()> {
        let len = count as usize * BYTES_PER_SECTOR;
        let mut last_err = None;
        // Een paar pogingen bij harde leesfouten; inhoudelijke verificatie
        // gebeurt in de rip-engine.
        for _ in 0..5 {
            let r = if self.spti {
                self.command(&scsi::read_cd_cdb(lba, count), &mut buf[..len], 60)
            } else {
                self.ioctl_read_audio(lba, count, buf)
            };
            match r {
                Ok(()) => return Ok(()),
                Err(e) if self.spti && is_access_denied(&e) => self.spti = false,
                Err(e) => last_err = Some(e),
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("onbekende fout")).context(format!("lezen van sector {lba} (+{count}) mislukt")))
    }

    fn eject(&mut self) -> anyhow::Result<()> {
        self.eject_impl()
    }

    fn media_present(&mut self) -> bool {
        self.media_present_impl()
    }

    fn read_mcn(&mut self) -> anyhow::Result<Option<String>> {
        Ok(scsi::parse_mcn(&self.subchannel(2, 0)?))
    }

    fn read_isrc(&mut self, track: u8) -> anyhow::Result<Option<String>> {
        Ok(scsi::parse_isrc(&self.subchannel(3, track)?))
    }

    fn read_q(&mut self, lba: i32) -> anyhow::Result<Option<subq::QFrame>> {
        let mut buf = [0u8; 2448];
        if self.spti {
            match self.command(&scsi::read_cd_sub_cdb(lba), &mut buf, 30) {
                Ok(()) => return Ok(subq::parse_q(&subq::deinterleave_q(&buf[2352..]))),
                Err(e) if is_access_denied(&e) => self.spti = false,
                Err(e) => return Err(e),
            }
        }
        self.ioctl_read_with_sub(lba, &mut buf)?;
        Ok(subq::parse_q(&subq::deinterleave_q(&buf[2352..])))
    }
}
