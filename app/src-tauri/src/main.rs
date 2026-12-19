// Geen consolevenster op Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use cdrip::drive;
use cdrip::history;
use cdrip::pipeline::{self, DiscInfo, RipResult};
use cdrip::rip::{Cancelled, RipOptions};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

mod scanner;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct Settings {
    /// Map voor de images (FLAC van de hele cd + cue + logboek).
    image_dir: String,
    /// Map voor de losse tracks.
    tracks_dir: String,
    /// Stationsletter, bijvoorbeeld "G:".
    drive: String,
    /// Map voor scans die (nog) niet bij een rip horen.
    scan_archive_dir: String,
    /// WIA-scanner (leeg = de eerste die Windows kent) en zijn naam.
    scanner_id: String,
    scanner_name: String,
    /// Resolutie en grootte (vierkant rond de gevonden cd) van een scan.
    scan_dpi: u32,
    scan_area_mm: f64,
    /// Persoonlijk Discogs-token (alleen voor "Zoek op Discogs").
    discogs_token: String,
    /// Map voor de lokale Discogs-data (alleen cd's uit de maandelijkse dump).
    discogs_data_dir: String,
    /// Map voor de lokale MusicBrainz-data (uitgaven met een disc-ID uit mbdump.tar.bz2).
    mb_data_dir: String,
}

/// Eén ripproces: een album van één of meer cd's.
#[derive(Clone, Serialize)]
struct Project {
    /// Tijdstempel van het begin, ook de mapnaam bij meer cd's.
    id: String,
    discs: u32,
    /// Geripte cd's, in volgorde.
    ripped: Vec<RippedDisc>,
}

#[derive(Clone, Serialize)]
struct RippedDisc {
    cddb: String,
    accurate: bool,
    image_dir: PathBuf,
    tracks_dir: PathBuf,
}

impl Project {
    fn next_disc(&self) -> u32 {
        self.ripped.len() as u32 + 1
    }
    fn done(&self) -> bool {
        self.ripped.len() as u32 >= self.discs
    }
}

#[derive(Default)]
struct AppState {
    disc: Mutex<Option<DiscInfo>>,
    project: Mutex<Option<Project>>,
    busy: AtomicBool,
    cancel: Arc<AtomicBool>,
    dump_busy: AtomicBool,
    dump_cancel: Arc<AtomicBool>,
}

type Res<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

fn config_dir(app: &AppHandle) -> Res<PathBuf> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

fn history_path(app: &AppHandle) -> Res<PathBuf> {
    Ok(config_dir(app)?.join("rips.json"))
}

fn default_dir(app: &AppHandle, sub: &str) -> String {
    app.path()
        .audio_dir()
        .or_else(|_| app.path().home_dir())
        .map(|p| p.join("CD-Ripper").join(sub).display().to_string())
        .unwrap_or_default()
}

fn load_settings(app: &AppHandle) -> Settings {
    let mut s: Settings = config_dir(app)
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("settings.json")).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    if s.image_dir.is_empty() {
        s.image_dir = default_dir(app, "Images");
    }
    if s.tracks_dir.is_empty() {
        s.tracks_dir = default_dir(app, "Tracks");
    }
    if s.scan_archive_dir.is_empty() {
        s.scan_archive_dir = default_dir(app, "Scanarchief");
    }
    if s.scan_dpi == 0 {
        s.scan_dpi = 1200;
    }
    if s.discogs_data_dir.is_empty() {
        // Liefst op D: (C: heeft vaak weinig ruimte).
        s.discogs_data_dir = if Path::new("D:\\").exists() { "D:\\CD-Ripper\\Discogs-data".into() } else { default_dir(app, "Discogs-data") };
    }
    if s.mb_data_dir.is_empty() {
        s.mb_data_dir = if Path::new("D:\\").exists() { "D:\\CD-Ripper\\MusicBrainz-data".into() } else { default_dir(app, "MusicBrainz-data") };
    }
    if !(125.0..=300.0).contains(&s.scan_area_mm) {
        s.scan_area_mm = 130.0;
    }
    let drives = drive::list();
    if s.drive.is_empty() || !drives.contains(&s.drive) {
        s.drive = drives.first().cloned().unwrap_or_default();
    }
    s
}

#[tauri::command]
async fn get_settings(app: AppHandle) -> Settings {
    load_settings(&app)
}

#[tauri::command]
async fn save_settings(app: AppHandle, settings: Settings) -> Res<()> {
    let dir = config_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("settings.json"), text).map_err(|e| e.to_string())
}

#[tauri::command]
async fn drives() -> Vec<String> {
    drive::list()
}

/// Leest de cd in (TOC, offset, subkanaal). Een net geplaatste cd draait
/// vaak nog op: tot `wait_secs` seconden blijft het opnieuw proberen, elke
/// seconde, en meldt de voortgang met het event "disc-reading".
#[tauri::command]
async fn read_disc(app: AppHandle, state: State<'_, AppState>, drive_letter: String, wait_secs: Option<u64>) -> Res<DiscInfo> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    let wait = std::time::Duration::from_secs(wait_secs.unwrap_or(0).min(120));
    let info = tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<DiscInfo> {
        let say = |text: String| {
            let _ = app.emit("disc-reading", text);
        };
        let started = std::time::Instant::now();
        let mut d = loop {
            let attempt = drive::open(&drive_letter).and_then(|mut d| d.read_toc().map(|_| d));
            match attempt {
                Ok(d) => break d,
                Err(_) if started.elapsed() < wait => {
                    say(format!("Cd draait op, even wachten ({} s)…", started.elapsed().as_secs()));
                    std::thread::sleep(std::time::Duration::from_millis(1000));
                }
                Err(e) => return Err(e),
            }
        };
        say("Inhoud lezen…".into());
        let offset = pipeline::drive_offset(d.as_ref())?;
        pipeline::inspect_with(d.as_mut(), offset, &mut |n, of| say(format!("Pauzes en ISRC's zoeken: track {n} van {of}…")))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(err)?;
    *state.disc.lock().unwrap() = Some(info.clone());
    Ok(info)
}

#[derive(Clone, Serialize)]
struct Progress {
    stage: String,
    done: u64,
    total: u64,
}

/// Tijdelijke mapnaam voor een nieuwe rip, tot de uitgave gekozen is.
/// Bij een project van meer cd's: `<project> - N cd's/CD<n>`.
fn new_rip_dirs(settings: &Settings, info: &DiscInfo, stamp: &str, project: &Project) -> (PathBuf, PathBuf) {
    let (mut img, mut trk) = (PathBuf::from(&settings.image_dir), PathBuf::from(&settings.tracks_dir));
    if project.discs > 1 {
        let folder = format!("{} - {} cd's", project.id, project.discs);
        let cd = format!("CD{}", project.next_disc());
        img = img.join(&folder);
        trk = trk.join(&folder);
        if !img.join(&cd).exists() && !trk.join(&cd).exists() {
            return (img.join(&cd), trk.join(&cd));
        }
    }
    let mut name = format!("{stamp} - {:08X}", info.ids.cddb);
    let mut n = 2;
    while img.join(&name).exists() || trk.join(&name).exists() {
        name = format!("{stamp} - {:08X} ({n})", info.ids.cddb);
        n += 1;
    }
    (img.join(&name), trk.join(&name))
}

fn verification(r: &RipResult) -> String {
    let n = r.tracks.len();
    let ar = r.tracks.iter().filter(|t| t.ar.accurate()).count();
    let ct = r.tracks.iter().filter(|t| t.ctdb.accurate()).count();
    let ar = if r.ar_found { format!("AccurateRip {ar}/{n}") } else { "AccurateRip: niet in database".into() };
    let ct = if r.ctdb_found { format!("CTDB {ct}/{n}") } else { "CTDB: niet in database".into() };
    format!("{ar}, {ct}")
}

/// Start de rip op de achtergrond; voortgang via events.
/// Begint een nieuw project (album) van `discs` cd's.
#[tauri::command]
fn new_project(state: State<'_, AppState>, discs: u32) -> Res<Project> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    if !(1..=20).contains(&discs) {
        return Err("Kies 1 tot 20 cd's.".into());
    }
    let p = Project { id: chrono::Local::now().format("%Y-%m-%d %H.%M").to_string(), discs, ripped: Vec::new() };
    *state.project.lock().unwrap() = Some(p.clone());
    Ok(p)
}

/// Scannen (en codes lezen) zonder eerst te rippen: een project van één cd
/// zonder rip, met de scans in het scanarchief.
#[tauri::command]
fn scan_only_project(app: AppHandle, state: State<'_, AppState>) -> Res<()> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    let id = chrono::Local::now().format("%Y-%m-%d %H.%M.%S").to_string();
    let dir = PathBuf::from(load_settings(&app).scan_archive_dir).join(format!("Zonder rip {id}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let p = Project {
        id,
        discs: 1,
        ripped: vec![RippedDisc { cddb: String::new(), accurate: false, image_dir: dir.clone(), tracks_dir: dir }],
    };
    *state.project.lock().unwrap() = Some(p);
    Ok(())
}

/// Een eerdere rip (van deze app) die geladen kan worden: één cd, of een album met CD1, CD2…
#[derive(Clone, Serialize)]
struct FoundRip {
    label: String,
    /// Per cd: [image-map, tracks-map].
    discs: Vec<[String; 2]>,
}

fn has_log(d: &Path) -> bool {
    d.join(pipeline::IMAGE_LOG).is_file()
}

/// CD1, CD2… onder `d` met elk een logboek, op volgorde.
fn album_discs(d: &Path) -> Vec<PathBuf> {
    let mut v: Vec<(u32, PathBuf)> = std::fs::read_dir(d)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().to_uppercase();
            let k = n.strip_prefix("CD")?.trim().parse::<u32>().ok()?;
            has_log(&e.path()).then(|| (k, e.path()))
        })
        .collect();
    v.sort();
    v.into_iter().map(|(_, p)| p).collect()
}

/// De tracks-map die bij een image-map hoort: uit het overzicht, of dezelfde plek onder
/// de map Tracks (instelling of een map "Tracks" naast "Images").
fn tracks_for(app: &AppHandle, img: &Path) -> PathBuf {
    if let Ok(h) = history_path(app) {
        if let Some(e) = history::load(&h).into_iter().find(|e| Path::new(&e.image_dir) == img && !e.tracks_dir.is_empty()) {
            return PathBuf::from(e.tracks_dir);
        }
    }
    let s = load_settings(app);
    if let Ok(rel) = img.strip_prefix(&s.image_dir) {
        let t = Path::new(&s.tracks_dir).join(rel);
        if t.is_dir() {
            return t;
        }
    }
    let parts: Vec<_> = img.components().collect();
    for i in (0..parts.len()).rev() {
        if parts[i].as_os_str().to_string_lossy().eq_ignore_ascii_case("images") {
            let mut t: PathBuf = parts[..i].iter().collect();
            t.push("Tracks");
            for c in &parts[i + 1..] {
                t.push(c);
            }
            if t.is_dir() {
                return t;
            }
        }
    }
    img.to_path_buf()
}

/// Zoekt eerdere rips in `path`: de map van één rip, een album (CD1, CD2…) of een map met
/// de submappen Images en Tracks.
#[tauri::command]
fn find_rips(app: AppHandle, path: String) -> Res<Vec<FoundRip>> {
    let p = PathBuf::from(&path);
    let one = |img: &Path| [img.display().to_string(), tracks_for(&app, img).display().to_string()];
    let name = |d: &Path| d.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let found_in = |d: &Path| -> Option<FoundRip> {
        if has_log(d) {
            return Some(FoundRip { label: name(d), discs: vec![one(d)] });
        }
        let a = album_discs(d);
        (!a.is_empty()).then(|| FoundRip { label: format!("{} ({} cd's)", name(d), a.len()), discs: a.iter().map(|x| one(x)).collect() })
    };
    if let Some(f) = found_in(&p) {
        return Ok(vec![f]);
    }
    let root = std::fs::read_dir(&p)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .find(|x| x.is_dir() && name(x).eq_ignore_ascii_case("images"))
        .unwrap_or(p.clone());
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).filter(|x| x.is_dir()).collect();
    dirs.sort();
    let list: Vec<FoundRip> = dirs.iter().filter_map(|d| found_in(d)).collect();
    if list.is_empty() {
        return Err(format!("Geen rips van CD-Ripper gevonden in {path} (een rip heeft een map met {}).", pipeline::IMAGE_LOG));
    }
    Ok(list)
}

#[derive(Clone, Serialize)]
struct LoadedDisc {
    done: RipDone,
    info: DiscInfo,
}

/// Laadt een eerdere rip als het lopende project, alsof hij net geript is. Schrijft niets
/// in de map van de rip; zet hem alleen in het overzicht als hij daar nog niet staat.
#[tauri::command]
fn load_rip(app: AppHandle, state: State<'_, AppState>, discs: Vec<[String; 2]>) -> Res<Vec<LoadedDisc>> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("Er loopt nog een rip.".into());
    }
    if discs.is_empty() {
        return Err("Geen rip gekozen.".into());
    }
    let n = discs.len() as u32;
    let first = PathBuf::from(&discs[0][0]);
    let id = if n > 1 { first.parent().unwrap_or(&first) } else { &first }
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d %H.%M").to_string());
    let mut out = Vec::new();
    let mut ripped = Vec::new();
    let hist = history_path(&app).ok();
    for (i, [img, trk]) in discs.iter().enumerate() {
        let (info, r) = cdrip::reload::load(Path::new(img), Path::new(trk)).map_err(err)?;
        let cddb = format!("{:08X}", info.ids.cddb);
        if let Some(h) = &hist {
            if !history::load(h).iter().any(|e| Path::new(&e.image_dir) == Path::new(img)) {
                let _ = history::upsert(
                    h,
                    history::Entry {
                        id: format!("geladen-{}-{}", chrono::Local::now().format("%Y%m%d%H%M%S"), i + 1),
                        date: chrono::Local::now().format("%d-%m-%Y %H:%M").to_string(),
                        album: format!("Onbekende cd ({cddb})"),
                        tracks: r.tracks.len(),
                        accurate: r.accurate,
                        suspicious: r.suspicious,
                        verification: verification(&r),
                        disc_crc: r.disc_crc.clone(),
                        image_dir: img.clone(),
                        tracks_dir: trk.clone(),
                        project: id.clone(),
                        disc: i as u32 + 1,
                        discs: n,
                        dr: r.loudness.dr,
                        lufs: r.loudness.lufs,
                        ..Default::default()
                    },
                );
            }
        }
        ripped.push(RippedDisc { cddb, accurate: r.accurate, image_dir: PathBuf::from(img), tracks_dir: PathBuf::from(trk) });
        let mb_disc_id = cdrip::musicbrainz::disc_id(&info.toc);
        let mb_toc = cdrip::musicbrainz::toc_string(&info.toc);
        out.push(LoadedDisc { done: RipDone { result: r, disc: i as u32 + 1, discs: n, ejected: false, mb_disc_id, mb_toc }, info });
    }
    *state.project.lock().unwrap() = Some(Project { id, discs: n, ripped });
    Ok(out)
}

/// Het lopende project, als er nog cd's van geript moeten worden.
#[tauri::command]
fn project_status(state: State<'_, AppState>) -> Option<Project> {
    state.project.lock().unwrap().clone().filter(|p| !p.done())
}

/// Stopt het lopende project (de geripte cd's blijven staan).
#[tauri::command]
fn cancel_project(state: State<'_, AppState>) -> Res<()> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("Er loopt nog een rip.".into());
    }
    *state.project.lock().unwrap() = None;
    Ok(())
}

#[derive(Clone, Serialize)]
struct RipDone {
    result: RipResult,
    disc: u32,
    discs: u32,
    /// `true` als de lade na de rip open is gegaan.
    ejected: bool,
    /// MusicBrainz disc-ID van deze cd.
    mb_disc_id: String,
    /// De TOC in MusicBrainz-vorm ("eerste laatste leadout offsets…"), voor bijna-gelijke TOC's.
    mb_toc: String,
}

#[tauri::command]
fn start_rip(app: AppHandle, state: State<'_, AppState>, drive_letter: String) -> Res<()> {
    let info = state.disc.lock().unwrap().clone().ok_or("Lees eerst de cd in.")?;
    let project = state
        .project
        .lock()
        .unwrap()
        .clone()
        .filter(|p| !p.done())
        .ok_or("Geef eerst aan hoeveel cd's het album heeft.")?;
    let cddb = format!("{:08X}", info.ids.cddb);
    let mb_disc_id = cdrip::musicbrainz::disc_id(&info.toc);
    let mb_toc = cdrip::musicbrainz::toc_string(&info.toc);
    if let Some(i) = project.ripped.iter().position(|d| d.cddb == cddb) {
        return Err(format!(
            "Deze cd is al geript als cd {} van dit project. Plaats cd {} van {}.",
            i + 1,
            project.next_disc(),
            project.discs
        ));
    }
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    let cancel = state.cancel.clone();
    let settings = load_settings(&app);
    std::thread::spawn(move || {
        let now = chrono::Local::now();
        let stamp = now.format("%Y-%m-%d %H.%M").to_string();
        let (image_dir, tracks_dir) = new_rip_dirs(&settings, &info, &stamp, &project);
        let (disc_no, discs) = (project.next_disc(), project.discs);
        let result = (|| -> anyhow::Result<(RipResult, Box<dyn drive::CdDrive + Send>)> {
            let mut d = drive::open(&drive_letter)?;
            let opts = RipOptions { cancel: Some(cancel), ..Default::default() };
            let mut last = (String::new(), u64::MAX);
            let mut progress = |stage: &str, done: u64, total: u64| {
                let pct = (done * 1000).checked_div(total).unwrap_or(0);
                if stage != last.0 || pct != last.1 {
                    last = (stage.to_string(), pct);
                    let _ = app.emit("rip-progress", Progress { stage: stage.into(), done, total });
                }
            };
            let r = pipeline::rip(d.as_mut(), &info, &image_dir, &tracks_dir, &opts, &mut progress)?;
            Ok((r, d))
        })();
        let state = app.state::<AppState>();
        state.busy.store(false, Ordering::SeqCst);
        match result {
            Ok((r, d)) => {
                // Eerst de uitslag, dan pas de lade: reageert het station niet (na leesfouten
                // kan dat), dan blijft de app niet hangen. Hoogstens 20 seconden wachten.
                let ejected = false;
                let id = now.format("%Y%m%d%H%M%S").to_string();
                if let Ok(p) = history_path(&app) {
                    let _ = history::upsert(
                        &p,
                        history::Entry {
                            id,
                            date: now.format("%d-%m-%Y %H:%M").to_string(),
                            album: if discs > 1 {
                                format!("Onbekende cd ({:08X}), cd {disc_no} van {discs}", info.ids.cddb)
                            } else {
                                format!("Onbekende cd ({:08X})", info.ids.cddb)
                            },
                            tracks: r.tracks.len(),
                            accurate: r.accurate,
                            suspicious: r.suspicious,
                            verification: verification(&r),
                            disc_crc: r.disc_crc.clone(),
                            image_dir: r.image_dir.display().to_string(),
                            tracks_dir: r.tracks_dir.display().to_string(),
                            project: project.id.clone(),
                            disc: disc_no,
                            discs,
                            dr: r.loudness.dr,
                            lufs: r.loudness.lufs,
                            ..Default::default()
                        },
                    );
                }
                if let Some(p) = state.project.lock().unwrap().as_mut().filter(|p| p.id == project.id) {
                    p.ripped.push(RippedDisc {
                        cddb,
                        accurate: r.accurate,
                        image_dir: r.image_dir.clone(),
                        tracks_dir: r.tracks_dir.clone(),
                    });
                }
                let _ = app.emit("rip-done", RipDone { result: r, disc: disc_no, discs, ejected, mb_disc_id, mb_toc });
                {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        let (tx, rx) = std::sync::mpsc::channel();
                        std::thread::spawn(move || {
                            let mut d = d;
                            let ok = d.eject().is_ok();
                            drop(d);
                            let _ = tx.send(ok);
                        });
                        let res = match rx.recv_timeout(std::time::Duration::from_secs(20)) {
                            Ok(true) => "geopend",
                            Ok(false) => "mislukt",
                            Err(_) => "reageert niet",
                        };
                        let _ = app.emit("rip-ejected", res);
                    });
                }
            }
            Err(e) => {
                let cancelled = e.downcast_ref::<Cancelled>().is_some();
                if cancelled {
                    let _ = std::fs::remove_dir_all(&image_dir);
                    let _ = std::fs::remove_dir_all(&tracks_dir);
                }
                let msg = if cancelled { "Rip gestopt.".to_string() } else { err(e) };
                let _ = app.emit("rip-failed", msg);
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn cancel_rip(state: State<'_, AppState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn eject(drive_letter: String) -> Res<()> {
    let mut d = drive::open(&drive_letter).map_err(err)?;
    d.eject().map_err(err)
}

/// `true` als er een cd in het station ligt (voor het automatisch inlezen).
#[tauri::command]
async fn disc_present(state: State<'_, AppState>, drive_letter: String) -> Res<bool> {
    if state.busy.load(Ordering::SeqCst) || drive_letter.is_empty() {
        return Ok(true);
    }
    blocking(move || Ok(drive::media_present(&drive_letter))).await
}

#[tauri::command]
async fn open_folder(app: AppHandle, path: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())
}

/// Opent een Discogs-pagina in de standaardbrowser (alleen https://www.discogs.com/).
#[tauri::command]
async fn open_url(app: AppHandle, url: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with("https://www.discogs.com/") && !url.starts_with("https://musicbrainz.org/") && !url.starts_with("https://data.discogs.com/")
        && !url.starts_with("https://data.metabrainz.org/")
    {
        return Err("alleen Discogs- en MusicBrainz-pagina's".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Wat de lokale Discogs-data bevat (`null` als die er nog niet is).
#[tauri::command]
fn dump_status(app: AppHandle) -> Option<serde_json::Value> {
    cdrip::dump::status(Path::new(&load_settings(&app).discogs_data_dir))
}

#[derive(Clone, Serialize)]
struct DumpProgress {
    done: u64,
    total: u64,
    releases: u64,
}

/// Leest een gedownloade Discogs-dump (releases.xml.gz) in. Voortgang via "dump-progress",
/// einde via "dump-done" (tekst) of "dump-failed".
#[tauri::command]
fn dump_import(app: AppHandle, state: State<'_, AppState>, path: String) -> Res<()> {
    if state.dump_busy.swap(true, Ordering::SeqCst) {
        return Err("Er loopt al een import.".into());
    }
    state.dump_cancel.store(false, Ordering::SeqCst);
    let cancel = state.dump_cancel.clone();
    let dir = PathBuf::from(load_settings(&app).discogs_data_dir);
    std::thread::spawn(move || {
        let mut last = 0u64;
        let r = cdrip::dump::import(Path::new(&path), &dir, &cancel, &mut |done, total, releases| {
            if releases != last || done == total {
                last = releases;
                let _ = app.emit("dump-progress", DumpProgress { done, total, releases });
            }
        });
        app.state::<AppState>().dump_busy.store(false, Ordering::SeqCst);
        match r {
            Ok(n) => {
                let _ = app.emit("dump-done", format!("{n} cd-uitgaven ingelezen."));
            }
            Err(e) => {
                let _ = app.emit("dump-failed", err(e));
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn dump_stop(state: State<'_, AppState>) {
    state.dump_cancel.store(true, Ordering::SeqCst);
}

/// Cd-uitgaven uit de lokale Discogs-data bij deze sleutels (b:barcode, c:catno, m:master, r:id).
#[tauri::command]
async fn dump_lookup(app: AppHandle, keys: Vec<String>, max: Option<usize>) -> Res<Vec<serde_json::Value>> {
    let dir = PathBuf::from(load_settings(&app).discogs_data_dir);
    blocking(move || cdrip::dump::lookup(&dir, &keys, max.unwrap_or(300))).await
}

/// Zet een uitgave in de Discogs-collectie (map "Uncategorized") met het token uit Instellingen.
#[tauri::command]
async fn discogs_collect(app: AppHandle, release: u64) -> Res<String> {
    let token = load_settings(&app).discogs_token;
    if token.trim().is_empty() {
        return Err("Vul eerst je Discogs-token in bij Instellingen.".into());
    }
    blocking(move || {
        let c = cdrip::discogs::Client::new(&token);
        let user = c.username()?;
        c.put_in_folder(&user, 1, release)
    })
    .await
}

/// Wat de lokale MusicBrainz-data bevat (`null` als die er nog niet is).
#[tauri::command]
fn mbdump_status(app: AppHandle) -> Option<serde_json::Value> {
    cdrip::mbdump::status(Path::new(&load_settings(&app).mb_data_dir))
}

/// Leest mbdump.tar.bz2 in (op de achtergrond; events "mbdump-progress", "mbdump-done",
/// "mbdump-failed"). Stoppen met `dump_stop`.
#[tauri::command]
fn mbdump_import(app: AppHandle, state: State<'_, AppState>, path: String) -> Res<()> {
    if state.dump_busy.swap(true, Ordering::SeqCst) {
        return Err("Er loopt al een import.".into());
    }
    state.dump_cancel.store(false, Ordering::SeqCst);
    let cancel = state.dump_cancel.clone();
    let dir = PathBuf::from(load_settings(&app).mb_data_dir);
    std::thread::spawn(move || {
        let r = cdrip::mbdump::import(Path::new(&path), &dir, &cancel, &mut |done, total, releases| {
            let _ = app.emit("mbdump-progress", DumpProgress { done, total, releases });
        });
        app.state::<AppState>().dump_busy.store(false, Ordering::SeqCst);
        match r {
            Ok(n) => {
                let _ = app.emit("mbdump-done", format!("{n} uitgaven met een disc-ID ingelezen."));
            }
            Err(e) => {
                let _ = app.emit("mbdump-failed", err(e));
            }
        }
    });
    Ok(())
}

/// MusicBrainz lokaal: uitgaven bij deze disc-ID (exact), bij een bijna gelijke TOC, of
/// (als er niets is) bij de barcode. Geen internet.
#[tauri::command]
async fn mb_local(app: AppHandle, disc_id: String, toc: Option<String>, barcode: Option<String>) -> Res<Vec<serde_json::Value>> {
    let dir = PathBuf::from(load_settings(&app).mb_data_dir);
    if cdrip::mbdump::status(&dir).is_none() {
        return Err("MusicBrainz-data is nog niet ingelezen (Instellingen → MusicBrainz → Dump inlezen).".into());
    }
    blocking(move || cdrip::mbdump::lookup(&dir, &disc_id, &toc.unwrap_or_default(), &barcode.unwrap_or_default())).await
}

/// Leest musicbrainz.json uit de map van een rip (`null` als die er niet is).
#[tauri::command]
fn mb_load(dir: String) -> Res<Option<String>> {
    let p = std::path::PathBuf::from(dir).join("musicbrainz.json");
    Ok(std::fs::read_to_string(p).ok())
}

/// Bewaart wat MusicBrainz gaf en de keuze (Ja/Nee) als musicbrainz.json in de map van de rip.
#[tauri::command]
fn mb_save(dir: String, json: String) -> Res<()> {
    let dir = std::path::PathBuf::from(dir);
    if !dir.is_dir() {
        return Err("map van de rip niet gevonden".into());
    }
    std::fs::write(dir.join("musicbrainz.json"), json).map_err(|e| e.to_string())
}

/// Een concept-inzending voor Discogs (tekst) in de map van de rip.
#[tauri::command]
fn concept_save(dir: String, text: String) -> Res<String> {
    let dir = std::path::PathBuf::from(dir);
    if !dir.is_dir() {
        return Err("map van de rip niet gevonden".into());
    }
    let f = dir.join("discogs-inzending.txt");
    std::fs::write(&f, text).map_err(|e| e.to_string())?;
    Ok(f.display().to_string())
}

/// Bewaart het verslag van de Analyse als analyse.json in de map van de rip (naast Scans).
#[tauri::command]
fn analyse_save(dir: String, json: String) -> Res<String> {
    let mut dir = std::path::PathBuf::from(dir);
    if dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case("scans")) {
        if let Some(p) = dir.parent() {
            dir = p.to_path_buf();
        }
    }
    if !dir.is_dir() {
        return Err("map van de rip niet gevonden".into());
    }
    let f = dir.join("analyse.json");
    std::fs::write(&f, json).map_err(|e| e.to_string())?;
    Ok(f.display().to_string())
}

/// Een foto van Discogs (alleen i.discogs.com), als ruwe bytes.
#[tauri::command]
async fn discogs_image(url: String) -> Res<tauri::ipc::Response> {
    if !url.starts_with("https://i.discogs.com/") {
        return Err("alleen foto's van i.discogs.com".into());
    }
    let bytes = blocking(move || {
        let resp = ureq::AgentBuilder::new()
            .timeout(std::time::Duration::from_secs(30))
            .user_agent("CD-Ripper/1.0")
            .build()
            .get(&url)
            .call()?;
        let mut buf = Vec::new();
        use std::io::Read;
        resp.into_reader().take(20 << 20).read_to_end(&mut buf)?;
        Ok(buf)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Eén GET op de Discogs-API met het token uit Instellingen. Alleen paden op api.discogs.com.
#[tauri::command]
async fn discogs_get(app: AppHandle, path: String) -> Res<serde_json::Value> {
    let token = load_settings(&app).discogs_token;
    if token.trim().is_empty() {
        return Err("Vul eerst je Discogs-token in bij Instellingen.".into());
    }
    if !path.starts_with('/') {
        return Err("ongeldig Discogs-pad".into());
    }
    blocking(move || cdrip::discogs::Client::new(&token).get(&path)).await
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?.map_err(err)
}

// ---------------------------------------------------------------- Scannen

fn scans_dir(d: &RippedDisc) -> PathBuf {
    d.image_dir.join("Scans")
}

#[derive(Serialize)]
struct ScanDisc {
    disc: u32,
    image_dir: PathBuf,
    play: Option<PathBuf>,
    label: Option<PathBuf>,
    /// Extra scans met de cd gedraaid (voor de binnenring).
    play2: Option<PathBuf>,
    label2: Option<PathBuf>,
    /// Het inlaykaartje (achterkant van het doosje), één scan.
    inlay: Option<PathBuf>,
    /// Scan Binnenring: alleen het midden op hoge resolutie (per kant, met -2 gedraaid).
    hub_play: Option<PathBuf>,
    hub_play2: Option<PathBuf>,
    hub_label: Option<PathBuf>,
    hub_label2: Option<PathBuf>,
    /// Per scan (play, label, play2, label2, inlay): maat, resolutie en tijd.
    info: std::collections::BTreeMap<String, FileInfo>,
    /// De map Artwork (rechtgezette, bijgesneden afbeeldingen) en wat daar al staat.
    artwork_dir: PathBuf,
    artwork: Vec<String>,
    /// Aantekeningen van de app per scan (bron, bestandsnaam, wat erop lag), Scans/scans.json.
    notes: serde_json::Value,
}

#[derive(Serialize)]
struct FileInfo {
    w: u32,
    h: u32,
    dpi: u32,
    bytes: u64,
    time: String,
}

/// Maat en resolutie uit de kop van een PNG (IHDR, pHYs) of JPEG (JFIF, SOF).
fn file_info(path: &Path) -> Option<FileInfo> {
    use std::io::Read;
    let meta = std::fs::metadata(path).ok()?;
    let time = meta
        .modified()
        .ok()
        .map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%d-%m-%Y %H:%M").to_string())
        .unwrap_or_default();
    let mut head = vec![0u8; 256 * 1024];
    let n = std::fs::File::open(path).ok()?.read(&mut head).ok()?;
    let b = &head[..n];
    let be32 = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    let be16 = |i: usize| u16::from_be_bytes([b[i], b[i + 1]]) as u32;
    let (mut w, mut h, mut dpi) = (0, 0, 0);
    if b.starts_with(b"\x89PNG") && b.len() > 33 {
        w = be32(16);
        h = be32(20);
        let mut i = 8;
        while i + 12 <= b.len() {
            let len = be32(i) as usize;
            if &b[i + 4..i + 8] == b"pHYs" && i + 17 <= b.len() && b[i + 16] == 1 {
                dpi = (be32(i + 8) as f64 * 0.0254).round() as u32;
            }
            if &b[i + 4..i + 8] == b"IDAT" {
                break;
            }
            i += 12 + len;
        }
    } else if b.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 9 < b.len() && b[i] == 0xFF {
            let m = b[i + 1];
            let len = be16(i + 2) as usize;
            if m == 0xE0 && &b[i + 4..i + 9] == b"JFIF\0" && i + 16 < b.len() {
                let unit = b[i + 11];
                let x = be16(i + 12);
                dpi = if unit == 1 { x } else if unit == 2 { (x as f64 * 2.54).round() as u32 } else { 0 };
            }
            if (0xC0..=0xCF).contains(&m) && m != 0xC4 && m != 0xC8 && m != 0xCC && i + 9 < b.len() {
                h = be16(i + 5);
                w = be16(i + 7);
                break;
            }
            i += 2 + len;
        }
    }
    Some(FileInfo { w, h, dpi, bytes: meta.len(), time })
}

fn artwork_dir(d: &RippedDisc) -> PathBuf {
    d.image_dir.join("Artwork")
}

#[derive(Serialize)]
struct ScanProject {
    id: String,
    discs: u32,
    /// `true` als alle cd's van het album geript zijn.
    ripped_all: bool,
    list: Vec<ScanDisc>,
}

/// Het laatste project met de scans die er al zijn.
#[tauri::command]
fn scan_project(state: State<'_, AppState>) -> Option<ScanProject> {
    let p = state.project.lock().unwrap().clone()?;
    let list = p
        .ripped
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let dir = scans_dir(d);
            // Eén bestand per kant: PNG (vanaf 0.9.8), oudere scans nog JPEG.
            let file = |n: &str| ["png", "jpg"].iter().map(|e| dir.join(format!("{n}.{e}"))).find(|f| f.is_file());
            let mut info = std::collections::BTreeMap::new();
            for (k, n) in [
                ("play", "speelkant"),
                ("label", "labelkant"),
                ("play2", "speelkant-2"),
                ("label2", "labelkant-2"),
                ("inlay", "inlay"),
                ("hub_play", "binnenring-speelkant"),
                ("hub_play2", "binnenring-speelkant-2"),
                ("hub_label", "binnenring-labelkant"),
                ("hub_label2", "binnenring-labelkant-2"),
            ] {
                if let Some(i) = file(n).and_then(|f| file_info(&f)) {
                    info.insert(k.to_string(), i);
                }
            }
            let art = artwork_dir(d);
            let artwork = ART_NAMES
                .iter()
                .filter(|n| art.join(format!("{n}.png")).is_file())
                .map(|n| n.to_string())
                .collect();
            let notes = std::fs::read_to_string(dir.join("scans.json"))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(serde_json::Value::Null);
            ScanDisc {
                disc: i as u32 + 1,
                image_dir: d.image_dir.clone(),
                play: file("speelkant"),
                label: file("labelkant"),
                play2: file("speelkant-2"),
                label2: file("labelkant-2"),
                inlay: file("inlay"),
                hub_play: file("binnenring-speelkant"),
                hub_play2: file("binnenring-speelkant-2"),
                hub_label: file("binnenring-labelkant"),
                hub_label2: file("binnenring-labelkant-2"),
                info,
                artwork_dir: art,
                artwork,
                notes,
            }
        })
        .collect();
    Some(ScanProject { id: p.id.clone(), discs: p.discs, ripped_all: p.done(), list })
}

fn project_disc(state: &AppState, disc: u32) -> Res<RippedDisc> {
    let p = state.project.lock().unwrap();
    let p = p.as_ref().ok_or("Er is geen project om te scannen.")?;
    p.ripped.get((disc as usize).wrapping_sub(1)).cloned().ok_or_else(|| format!("Cd {disc} is (nog) niet geript."))
}

fn scan_name() -> String {
    format!("scan-{}.png", chrono::Local::now().format("%H%M%S%3f"))
}

#[tauri::command]
fn scan_cancel() {
    scanner::cancel();
}

#[tauri::command]
async fn scanner_list() -> Res<Vec<scanner::Scanner>> {
    scanner::list().await
}

/// Scant cd `disc` (één kant) naar de map Scans van die cd.
#[tauri::command]
async fn scan_now(
    app: AppHandle,
    disc: u32,
    preview: Option<bool>,
    region: Option<scanner::Region>,
    dpi: Option<u32>,
) -> Res<scanner::ScanResult> {
    let d = project_disc(&app.state::<AppState>(), disc)?;
    let s = load_settings(&app);
    // Overzicht: de hele glasplaat op lage resolutie, om de cd te vinden.
    let preview = preview.unwrap_or(false);
    let (dpi, region, out) = if preview {
        (PREVIEW_DPI, None, scans_dir(&d).join("overzicht.jpg"))
    } else {
        // Een andere resolutie alleen lager dan ingesteld (de inlay: 600 dpi is genoeg).
        // Een gevraagde resolutie (de binnenring: 3200 dpi) geldt; anders die uit Instellingen.
        (dpi.filter(|&v| (150..=6400).contains(&v)).unwrap_or(s.scan_dpi), region, scans_dir(&d).join(scan_name()))
    };
    tauri::async_runtime::spawn_blocking(move || scanner::scan(&s.scanner_id, dpi, region, &out, false))
        .await
        .map_err(|e| e.to_string())?
}

/// Of NAPS2 (nodig voor Scan Binnenring boven 1200 dpi) geïnstalleerd is.
#[tauri::command]
fn naps2_status() -> Option<String> {
    scanner::naps2_exe().map(|p| p.display().to_string())
}

/// Scan Binnenring via NAPS2 (TWAIN): het vlak vanaf de hoek van de scanner tot en met
/// `region`, op `dpi`; alleen `region` wordt bewaard.
#[tauri::command]
async fn scan_hub_twain(app: AppHandle, disc: u32, region: scanner::Region, dpi: u32) -> Res<scanner::ScanResult> {
    let d = project_disc(&app.state::<AppState>(), disc)?;
    let s = load_settings(&app);
    let out = scans_dir(&d).join(scan_name());
    let dpi = dpi.clamp(150, 6400);
    tauri::async_runtime::spawn_blocking(move || scanner::scan_twain(&s.scanner_name, dpi, region, &out))
        .await
        .map_err(|e| e.to_string())?
}

const PREVIEW_DPI: u32 = 75;

/// Neemt een bestaande scan (JPEG of PNG) over voor cd `disc`.
#[tauri::command]
async fn scan_import(state: State<'_, AppState>, disc: u32, source: String) -> Res<scanner::ScanResult> {
    let d = project_disc(&state, disc)?;
    let src = PathBuf::from(&source);
    let ext = src.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !["jpg", "jpeg", "png"].contains(&ext.as_str()) {
        return Err("Kies een JPEG- of PNG-bestand.".into());
    }
    let out = scans_dir(&d).join(scan_name().replace(".png", &format!(".{ext}")));
    std::fs::create_dir_all(scans_dir(&d)).map_err(|e| e.to_string())?;
    std::fs::copy(&src, &out).map_err(|e| e.to_string())?;
    Ok(scanner::ScanResult { path: out.display().to_string(), dpi: 0, wia: None })
}

/// Pad moet in de map Scans van een cd uit het project liggen.
/// Een nieuwe scan die niet gebruikt wordt (twijfel, "Opnieuw scannen") weggooien. Alleen
/// tijdelijke scans (scan-…) in de map Scans; nooit een toegewezen scan.
#[tauri::command]
async fn scan_discard(state: State<'_, AppState>, path: String) -> Res<()> {
    let path = PathBuf::from(path);
    check_scan_path(&state, &path)?;
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if !name.starts_with("scan-") {
        return Err("alleen een nieuwe, nog niet gebruikte scan kan weg".into());
    }
    std::fs::remove_file(&path).map_err(|e| e.to_string())
}

fn check_scan_path(state: &AppState, path: &Path) -> Res<()> {
    let p = state.project.lock().unwrap();
    let ok = p.as_ref().is_some_and(|p| {
        p.ripped.iter().any(|d| path.parent() == Some(scans_dir(d).as_path()))
    }) && !path.to_string_lossy().contains("..");
    if ok { Ok(()) } else { Err("onbekend scanbestand".into()) }
}

/// Een scan als ruwe bytes (om te tonen, de kant te herkennen en de codes te lezen).
#[tauri::command]
async fn scan_read(state: State<'_, AppState>, path: String) -> Res<tauri::ipc::Response> {
    // Ruwe bytes (ArrayBuffer in de webview), geen base64: een 1200 dpi PNG is al gauw
    // 45 MB, en als base64-tekst liep de app daarop vast.
    let p = PathBuf::from(&path);
    check_scan_path(&state, &p)?;
    let bytes = std::fs::read(&p).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Legt vast welke scan de speelkant en welke de labelkant is
/// (speelkant.png / labelkant.png in de map Scans van de cd; één bestand per kant).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn scan_assign(
    state: State<'_, AppState>,
    disc: u32,
    play: Option<String>,
    label: Option<String>,
    extra: Option<bool>,
    inlay: Option<String>,
    hub: Option<String>,
    hub_side: Option<String>,
) -> Res<()> {
    let d = project_disc(&state, disc)?;
    let dir = scans_dir(&d);
    // Extra scans (cd gedraaid) krijgen de namen speelkant-2 / labelkant-2.
    let (np, nl) = if extra.unwrap_or(false) { ("speelkant-2", "labelkant-2") } else { ("speelkant", "labelkant") };
    // Eerst naar tijdelijke namen, zodat omwisselen ook werkt.
    let mut moves = Vec::new();
    // Scan Binnenring: binnenring-speelkant / binnenring-labelkant (met extra: -2).
    let hub_name = match (hub_side.as_deref(), extra.unwrap_or(false)) {
        (Some("label"), false) => "binnenring-labelkant",
        (Some("label"), true) => "binnenring-labelkant-2",
        (_, false) => "binnenring-speelkant",
        (_, true) => "binnenring-speelkant-2",
    };
    for (src, name) in [(play, np), (label, nl), (inlay, "inlay"), (hub, hub_name)] {
        let Some(src) = src else { continue };
        let src = PathBuf::from(src);
        check_scan_path(&state, &src)?;
        let ext = src.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_else(|| "png".into());
        let ext = if ext == "jpeg" { "jpg".to_string() } else { ext };
        let tmp = dir.join(format!(".{name}.tmp"));
        std::fs::rename(&src, &tmp).map_err(|e| e.to_string())?;
        moves.push((tmp, dir.join(format!("{name}.{ext}"))));
    }
    for (tmp, target) in moves {
        for old in ["jpg", "png"] {
            let _ = std::fs::remove_file(target.with_extension(old));
        }
        // Geen tweede afbeelding meer: een oud origineel van vóór 0.9.8 gaat weg.
        if let Some(stem) = target.file_stem() {
            let _ = std::fs::remove_file(dir.join(format!("{}-origineel.png", stem.to_string_lossy())));
        }
        std::fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Overschrijft een scan met een bewerkte versie (PNG-bytes als ruwe body; het pad in
/// de kop x-path). Gebruikt om het label rechtgezet op te slaan. Geeft het nieuwe pad.
#[tauri::command]
async fn scan_write(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Res<String> {
    let path = request.headers().get("x-path").and_then(|v| v.to_str().ok()).ok_or("pad ontbreekt")?;
    let path = PathBuf::from(urlencoding_decode(path));
    check_scan_path(&state, &path)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("geen afbeelding".into()) };
    if !bytes.starts_with(b"\x89PNG") {
        return Err("geen PNG".into());
    }
    let out = path.with_extension("png");
    let tmp = path.with_extension("png.tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
    if out != path {
        let _ = std::fs::remove_file(&path);
    }
    Ok(out.display().to_string())
}

/// De bewerkte afbeeldingen in de map Artwork: één per scan van de vaste volgorde.
const ART_NAMES: [&str; 7] = ["inlay", "labelkant", "labelkant-2", "binnenring-labelkant", "binnenring-speelkant", "speelkant", "speelkant-2"];

/// Slaat een bewerkte afbeelding (PNG-bytes als ruwe body) op in de map Artwork van de cd:
/// kop x-disc (nummer) en x-name (labelkant, speelkant of inlay).
#[tauri::command]
async fn art_write(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Res<String> {
    let h = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let disc: u32 = h("x-disc").and_then(|v| v.parse().ok()).ok_or("cd ontbreekt")?;
    let name = h("x-name").ok_or("naam ontbreekt")?;
    if !ART_NAMES.contains(&name.as_str()) {
        return Err("onbekende naam".into());
    }
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("geen afbeelding".into()) };
    if !bytes.starts_with(b"\x89PNG") {
        return Err("geen PNG".into());
    }
    let d = project_disc(&state, disc)?;
    let dir = artwork_dir(&d);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let out = dir.join(format!("{name}.png"));
    let tmp = dir.join(format!(".{name}.png.tmp"));
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
    Ok(out.display().to_string())
}

/// Bewaart de aantekeningen van de app over de scans van cd `disc` (Scans/scans.json).
#[tauri::command]
async fn scan_note(state: State<'_, AppState>, disc: u32, notes: serde_json::Value) -> Res<()> {
    let d = project_disc(&state, disc)?;
    let dir = scans_dir(&d);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("scans.json"), serde_json::to_vec_pretty(&notes).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn urlencoding_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------------------------------------------------------------- Overzicht

#[tauri::command]
async fn rips(app: AppHandle) -> Res<Vec<history::Entry>> {
    let mut all = history::load(&history_path(&app)?);
    all.reverse();
    Ok(all)
}

#[tauri::command]
async fn remove_rip(app: AppHandle, id: String) -> Res<()> {
    history::remove(&history_path(&app)?, &id).map_err(err)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        // Hoofdvenster dicht = hele app dicht.
        .on_window_event(|w, e| {
            if w.label() == "main" && matches!(e, tauri::WindowEvent::Destroyed) {
                w.app_handle().exit(0);
            }
        })
        .setup(|app| {
            use tauri::menu::{MenuBuilder, SubmenuBuilder};
            let h = app.handle();
            // Versienummer in de titelbalk.
            if let Some(w) = h.get_webview_window("main") {
                let _ = w.set_title(&format!("CD-Ripper {}", h.package_info().version));
            }
            let file = SubmenuBuilder::new(h, "&Bestand")
                .text("read", "Cd &inlezen")
                .text("rip", "&Rippen")
                .text("eject", "&Lade openen")
                .separator()
                .text("scan-only", "&Scannen zonder rip")
                .text("cancel-project", "Project a&fbreken")
                .separator()
                .text("quit", "&Afsluiten")
                .build()?;
            let view = SubmenuBuilder::new(h, "Bee&ld")
                .text("view-rip", "&Rippen")
                .text("view-scan", "&Scannen")
                .text("view-read", "&Gelezen")
                .text("view-overview", "&Overzicht")
                .build()?;
            let opts = SubmenuBuilder::new(h, "&Opties").text("settings", "&Instellingen...").build()?;
            let help = SubmenuBuilder::new(h, "&Help").text("about", "&Over CD-Ripper").build()?;
            let menu = MenuBuilder::new(h).items(&[&file, &view, &opts, &help]).build()?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                let id = event.id().0.as_str();
                if id == "quit" {
                    app.exit(0);
                } else {
                    let _ = app.emit("menu", id);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            discogs_get,
            discogs_image,
            concept_save,
            mbdump_status,
            mbdump_import,
            mb_local,
            mb_save,
            dump_status,
            dump_import,
            dump_stop,
            dump_lookup,
            discogs_collect,
            mb_load,
            open_url,
            get_settings,
            save_settings,
            drives,
            read_disc,
            start_rip,
            cancel_rip,
            eject,
            disc_present,
            open_folder,
            rips,
            remove_rip,
            new_project,
            project_status,
            cancel_project,
            scan_project,
            find_rips,
            analyse_save,
            load_rip,
            scanner_list,
            scan_cancel,
            scan_only_project,
            scan_now,
            naps2_status,
            scan_hub_twain,
            scan_import,
            scan_discard,
            scan_read,
            scan_assign,
            art_write,
            scan_note,
            scan_write
        ])
        .run(tauri::generate_context!())
        .expect("CD-Ripper kon niet starten");
}
