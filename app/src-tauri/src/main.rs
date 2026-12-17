// Geen consolevenster op Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use cdrip::album::{self, AlbumData};
use cdrip::discogs::{self, Client, Release};
use cdrip::ctdb;
use cdrip::drive;
use cdrip::history;
use cdrip::musicbrainz;
use cdrip::pipeline::{self, DiscInfo, RipResult};
use cdrip::rip::{Cancelled, RipOptions};
use cdrip::variants::{self, Filter, Search};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

mod matrix;
mod ollama;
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
    /// Persoonlijk Discogs-token.
    discogs_token: String,
    /// Collectiemap voor cd's waarvan de juiste uitgave gevonden is.
    folder_found: u64,
    /// Collectiemap voor cd's waarvan de uitgave niet gevonden is.
    folder_unsure: u64,
    /// Matrix Reader: map voor gearchiveerde scans die (nog) niet bij een rip horen.
    scan_archive_dir: String,
    /// WIA-scanner (leeg = de eerste die Windows kent) en zijn naam.
    scanner_id: String,
    scanner_name: String,
    /// Resolutie en grootte (vierkant rond de gevonden cd) van een scan.
    scan_dpi: u32,
    scan_area_mm: f64,
    /// Ollama op deze pc (leeg = http://localhost:11434) en het visiemodel (leeg = automatisch).
    ollama_url: String,
    ollama_model: String,
}

/// De laatste rip die nog aan Discogs gekoppeld moet worden.
struct Pending {
    id: String,
    info: DiscInfo,
    result: RipResult,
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
    pending: Mutex<Option<Pending>>,
    search: Mutex<Search>,
    busy: AtomicBool,
    cancel: Arc<AtomicBool>,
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
            Ok((r, mut d)) => {
                // Lade open: de cd kan eruit (en naar de scanner).
                let ejected = d.eject().is_ok();
                drop(d);
                let id = now.format("%Y%m%d%H%M%S").to_string();
                if let Ok(p) = history_path(&app) {
                    let _ = history::upsert(
                        &p,
                        history::Entry {
                            id: id.clone(),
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
                // Koppelen aan Discogs kan (nog) alleen bij een album van één cd.
                *state.pending.lock().unwrap() =
                    (discs == 1).then(|| Pending { id, info: info.clone(), result: r.clone() });
                *state.search.lock().unwrap() = Search::default();
                let _ = app.emit("rip-done", RipDone { result: r, disc: disc_no, discs, ejected });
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

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with("https://www.discogs.com/") {
        return Err("alleen Discogs-links".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- Discogs

fn client(app: &AppHandle) -> Res<Client> {
    let s = load_settings(app);
    if s.discogs_token.trim().is_empty() {
        return Err("Vul eerst je Discogs-token in bij Instellingen.".into());
    }
    Ok(Client::new(&s.discogs_token))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?.map_err(err)
}

/// Collectiemappen van de gebruiker (voor Instellingen).
#[tauri::command]
async fn discogs_folders(token: String) -> Res<Vec<discogs::Folder>> {
    blocking(move || {
        let c = Client::new(&token);
        let user = c.username()?;
        c.folders(&user)
    })
    .await
}

/// Eén variant zoals het scherm hem toont.
#[derive(Serialize)]
struct VariantView {
    id: u64,
    title: String,
    label: String,
    catno: String,
    country: String,
    released: String,
    format: String,
    hint: String,
    /// `null` = nog niet te beoordelen (gegevens nog niet opgehaald).
    matches: Option<bool>,
    barcodes: Vec<String>,
    matrix: Vec<String>,
    /// Aantal tracks volgens Discogs (0 = onbekend).
    tracks: usize,
}

#[derive(Serialize)]
struct VariantList {
    variants: Vec<VariantView>,
    /// Aantal varianten waarvan de gegevens nog opgehaald moeten worden.
    pending: usize,
    has_master: bool,
    /// Wat er geprobeerd is en wat misging (voor de statusregel).
    notes: Vec<String>,
    /// Artiest en album die gevonden zijn (om de zoekvelden te vullen).
    artist: String,
    album: String,
}

fn view(search: &Search, filter: &Filter) -> VariantList {
    let mut pending = 0;
    let variants = search
        .candidates
        .iter()
        .map(|c| {
            let m = variants::matches(c, filter);
            if m.is_none() {
                pending += 1;
            }
            let d = c.detail.as_ref();
            VariantView {
                id: c.version.id,
                title: c.version.title.clone(),
                label: c.version.label.clone(),
                catno: c.version.catno.clone(),
                country: c.version.country.clone(),
                released: c.version.released.clone(),
                format: c.version.format.clone(),
                hint: c.hint.clone(),
                matches: m,
                barcodes: d.map(|d| d.barcodes()).unwrap_or_default(),
                matrix: d
                    .map(|d| {
                        d.identifiers.iter().filter(|i| i.kind.starts_with("Matrix")).map(|i| i.value.clone()).collect()
                    })
                    .unwrap_or_default(),
                tracks: d.map(|d| d.tracks.len()).unwrap_or(0),
            }
        })
        .collect();
    VariantList { variants, pending, has_master: !search.masters.is_empty(), notes: Vec::new(), artist: String::new(), album: String::new() }
}

/// Zoekt op artiest/titel en/of barcode/cat.nr. en voegt de gevonden
/// uitgaven (met alle cd-versies van hun masters) toe.
fn text_search(c: &discogs::Client, search: &mut Search, params: &[(&str, &str)], notes: &mut Vec<String>) {
    let results = match c.search(params) {
        Ok(r) => r,
        Err(e) => {
            notes.push(format!("Discogs: {e}"));
            return;
        }
    };
    let mut masters: Vec<u64> = Vec::new();
    for (id, master) in results {
        if master != 0 {
            if !masters.contains(&master) && masters.len() < 5 {
                masters.push(master);
            }
        } else if search.candidates.len() < 200 {
            if let Err(e) = search.add_seed(c, id, "") {
                notes.push(format!("Discogs {id}: {e}"));
            }
        }
    }
    for m in masters {
        if let Err(e) = search.add_master(c, m) {
            notes.push(format!("Discogs master {m}: {e}"));
        }
    }
}

/// Zoekt met een barcode op Discogs (cijfers, met spaties als op het
/// doosje, en tot slot als vrije zoekterm).
fn barcode_search(c: &discogs::Client, search: &mut Search, barcode: &str, hint: &str, notes: &mut Vec<String>) {
    let digits: String = barcode.chars().filter(char::is_ascii_digit).collect();
    if digits.len() < 8 {
        return;
    }
    let mut tries = vec![("barcode", digits.clone())];
    if digits.len() == 13 {
        tries.push(("barcode", format!("{} {} {}", &digits[..1], &digits[1..7], &digits[7..])));
    }
    if digits.len() == 12 {
        tries.push(("barcode", format!("{} {} {} {}", &digits[..1], &digits[1..6], &digits[6..11], &digits[11..])));
    }
    tries.push(("q", digits.clone()));
    for (k, v) in tries {
        match c.search(&[(k, v.as_str())]) {
            Ok(ids) if !ids.is_empty() => {
                for (id, _) in ids.into_iter().take(20) {
                    if let Err(e) = search.add_seed(c, id, hint) {
                        notes.push(format!("Discogs {id}: {e}"));
                    }
                }
                return;
            }
            Ok(_) => {}
            Err(e) => {
                notes.push(format!("Discogs: {e}"));
                return;
            }
        }
    }
}

/// Zoekt de varianten van de zojuist geripte cd: MusicBrainz (disc-ID),
/// CTDB, de barcode op de cd, en als dat niets oplevert op artiest/album.
#[tauri::command]
async fn variant_search(app: AppHandle) -> Res<VariantList> {
    let c = client(&app)?;
    let info = {
        let st = app.state::<AppState>();
        let p = st.pending.lock().unwrap();
        p.as_ref().ok_or("Er is geen rip om te koppelen.")?.info.clone()
    };
    blocking(move || {
        let mut search = Search::default();
        let mut notes = Vec::new();
        let mut names: Vec<(String, String)> = Vec::new();
        let mbid = musicbrainz::disc_id(&info.toc);
        match musicbrainz::lookup_disc(&mbid) {
            Ok(f) => {
                for id in f.discogs {
                    if let Err(e) = search.add_seed(&c, id, "MusicBrainz") {
                        notes.push(format!("Discogs {id}: {e}"));
                    }
                }
                names.extend(f.names);
            }
            Err(e) => notes.push(e.to_string()),
        }
        match ctdb::fetch_meta(&info.toc) {
            Ok(meta) => {
                for m in meta {
                    if let Some(id) = m.discogs_id() {
                        if let Err(e) = search.add_seed(&c, id, "CTDB") {
                            notes.push(format!("Discogs {id}: {e}"));
                        }
                    }
                    let pair = (m.artist.clone(), m.album.clone());
                    if !pair.1.is_empty() && !names.contains(&pair) {
                        names.push(pair);
                    }
                }
            }
            Err(e) => notes.push(e.to_string()),
        }
        if let Some(mcn) = &info.mcn {
            barcode_search(&c, &mut search, mcn, "barcode van de cd", &mut notes);
            if names.is_empty() {
                if let Ok(f) = musicbrainz::lookup_barcode(mcn) {
                    names.extend(f.names);
                }
            }
        }
        if search.candidates.is_empty() {
            if let Some((artist, album)) = names.first() {
                let mut params = vec![("release_title", album.as_str())];
                if !artist.is_empty() {
                    params.push(("artist", artist.as_str()));
                }
                text_search(&c, &mut search, &params, &mut notes);
            }
        }
        search.sort();
        let mut list = view(&search, &Filter::default());
        list.notes = notes;
        if let Some((artist, album)) = names.into_iter().next() {
            list.artist = artist;
            list.album = album;
        }
        *app.state::<AppState>().search.lock().unwrap() = search;
        Ok(list)
    })
    .await
}

/// Zoekt met wat Bas heeft ingevuld: artiest/titel, barcode en cat.nr.
#[tauri::command]
async fn variant_text_search(
    app: AppHandle,
    artist: String,
    title: String,
    barcode: String,
    catno: String,
) -> Res<VariantList> {
    let c = client(&app)?;
    blocking(move || {
        let mut search = app.state::<AppState>().search.lock().unwrap().clone();
        let mut notes = Vec::new();
        let (artist, title, catno) = (artist.trim(), title.trim(), catno.trim());
        anyhow::ensure!(
            !(artist.is_empty() && title.is_empty() && barcode.trim().is_empty() && catno.is_empty()),
            "vul een artiest, album, barcode of cat.nr. in"
        );
        if !barcode.trim().is_empty() {
            barcode_search(&c, &mut search, &barcode, "", &mut notes);
        }
        if !catno.is_empty() {
            // Cat.nr. zoals ingevuld; niets gevonden, dan als vrije zoekterm
            // (Discogs schrijft spaties soms anders).
            let before = search.candidates.len();
            text_search(&c, &mut search, &[("catno", catno)], &mut notes);
            if search.candidates.len() == before {
                text_search(&c, &mut search, &[("q", catno)], &mut notes);
            }
        }
        let mut params = Vec::new();
        if !artist.is_empty() {
            params.push(("artist", artist));
        }
        if !title.is_empty() {
            params.push(("release_title", title));
        }
        if !params.is_empty() {
            text_search(&c, &mut search, &params, &mut notes);
        }
        search.sort();
        let mut list = view(&search, &Filter::default());
        list.notes = notes;
        *app.state::<AppState>().search.lock().unwrap() = search;
        Ok(list)
    })
    .await
}

/// Past het filter toe. Voor barcode/matrix worden de gegevens van nog
/// niet beoordeelde varianten opgehaald (per keer maximaal 25).
#[tauri::command]
async fn variant_filter(app: AppHandle, filter: Filter) -> Res<VariantList> {
    let c = client(&app)?;
    blocking(move || {
        let mut search = app.state::<AppState>().search.lock().unwrap().clone();
        let todo: Vec<usize> = search
            .candidates
            .iter()
            .enumerate()
            .filter(|(_, x)| variants::matches(x, &filter).is_none())
            .map(|(i, _)| i)
            .take(25)
            .collect();
        for i in todo {
            let id = search.candidates[i].version.id;
            search.candidates[i].detail = Some(c.release(id)?);
        }
        let list = view(&search, &filter);
        *app.state::<AppState>().search.lock().unwrap() = search;
        Ok(list)
    })
    .await
}

/// Volledige gegevens van één variant (bij openklappen).
#[tauri::command]
async fn variant_detail(app: AppHandle, id: u64) -> Res<Release> {
    let cached = {
        let st = app.state::<AppState>();
        let s = st.search.lock().unwrap();
        s.candidates.iter().find(|c| c.version.id == id).and_then(|c| c.detail.clone())
    };
    if let Some(d) = cached {
        return Ok(d);
    }
    let c = client(&app)?;
    blocking(move || {
        let d = c.release(id)?;
        let st = app.state::<AppState>();
        if let Some(x) = st.search.lock().unwrap().candidates.iter_mut().find(|x| x.version.id == id) {
            x.detail = Some(d.clone());
        }
        Ok(d)
    })
    .await
}

#[derive(Clone, Serialize)]
struct Chosen {
    image_dir: PathBuf,
    tracks_dir: PathBuf,
    artist: String,
    album: String,
    discogs: String,
}

/// Koppelt de rip aan een uitgave, tagt, hernoemt en zet hem in de
/// Discogs-collectie. `id = Some(..)`: de juiste variant is gevonden.
/// `id = None`: niet gevonden, dan de hoofduitgave van het album.
fn choose(app: &AppHandle, c: &Client, pending: &Pending, id: Option<u64>) -> anyhow::Result<Chosen> {
    let settings = load_settings(app);
    let masters = app.state::<AppState>().search.lock().unwrap().masters.clone();
    let sure = id.is_some();
    let (release_id, master_year) = match id {
        Some(id) => (id, 0),
        None => {
            let master =
                *masters.first().ok_or_else(|| anyhow::anyhow!("geen album gevonden; zoek eerst op artiest en titel"))?;
            c.master(master)?
        }
    };
    let rel = c.release(release_id)?;
    let data = AlbumData::from_release(&rel, sure, master_year, pending.result.tracks.len());
    let cover = rel.cover_url.as_deref().and_then(|u| c.image(u).ok());
    let applied = album::apply(
        &pending.info,
        &pending.result,
        &data,
        cover.as_deref(),
        &PathBuf::from(&settings.image_dir),
        &PathBuf::from(&settings.tracks_dir),
    )?;
    // Discogs-collectie
    let folder = if sure { settings.folder_found } else { settings.folder_unsure };
    let (discogs, folder_name) = if folder == 0 {
        ("Niet aan Discogs toegevoegd: kies de collectiemappen bij Instellingen.".to_string(), String::new())
    } else {
        let user = c.username()?;
        let name = c
            .folders(&user)
            .ok()
            .and_then(|f| f.into_iter().find(|x| x.id == folder).map(|x| x.name))
            .unwrap_or_else(|| folder.to_string());
        match c.put_in_folder(&user, folder, rel.id) {
            Ok(what) => (format!("Discogs-map \"{name}\": {what}."), name),
            Err(e) => (format!("Discogs: toevoegen mislukt ({e:#})."), String::new()),
        }
    };
    if let Ok(p) = history_path(app) {
        let old = history::load(&p).into_iter().find(|e| e.id == pending.id).unwrap_or_default();
        let _ = history::upsert(
            &p,
            history::Entry {
                artist: data.artist.clone(),
                album: data.album.clone(),
                year: data.year,
                catno: data.catno.clone(),
                image_dir: applied.image_dir.display().to_string(),
                tracks_dir: applied.tracks_dir.display().to_string(),
                discogs_status: if sure { "gevonden".into() } else { "niet gevonden".into() },
                discogs_release: rel.id,
                discogs_folder: folder_name,
                ..old
            },
        );
    }
    Ok(Chosen {
        image_dir: applied.image_dir,
        tracks_dir: applied.tracks_dir,
        artist: data.artist,
        album: data.album,
        discogs,
    })
}

/// Koppelt de wachtende rip aan uitgave `id` (of `None`: niet gevonden).
async fn link(app: &AppHandle, id: Option<u64>) -> Res<Chosen> {
    let c = client(app)?;
    let pending = app.state::<AppState>().pending.lock().unwrap().take().ok_or("Er is geen rip om te koppelen.")?;
    let app2 = app.clone();
    let (result, pending) = tauri::async_runtime::spawn_blocking(move || {
        let r = choose(&app2, &c, &pending, id);
        (r, pending)
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_err() {
        // Opnieuw proberen moet mogelijk blijven.
        *app.state::<AppState>().pending.lock().unwrap() = Some(pending);
    } else if let Ok(c) = &result {
        // De mappen zijn hernoemd: het project (voor het scannen) bijwerken.
        if let Some(p) = app.state::<AppState>().project.lock().unwrap().as_mut() {
            for d in p.ripped.iter_mut().filter(|d| d.image_dir == pending.result.image_dir) {
                d.image_dir = c.image_dir.clone();
                d.tracks_dir = c.tracks_dir.clone();
            }
        }
    }
    result.map_err(err)
}

#[tauri::command]
async fn choose_variant(app: AppHandle, id: Option<u64>) -> Res<Chosen> {
    let chosen = link(&app, id).await?;
    let _ = app.emit("rip-linked", (id, chosen.clone()));
    Ok(chosen)
}

// ---------------------------------------------------------------- Codes lezen (Ollama)

#[tauri::command]
async fn ollama_status(app: AppHandle) -> Res<ollama::Status> {
    let s = load_settings(&app);
    tauri::async_runtime::spawn_blocking(move || ollama::status(&s.ollama_url, &s.ollama_model))
        .await
        .map_err(|e| e.to_string())
}

/// Laadt het visiemodel alvast (eerste keer: minuten).
#[tauri::command]
async fn ollama_load(app: AppHandle) -> Res<String> {
    let s = load_settings(&app);
    tauri::async_runtime::spawn_blocking(move || ollama::load(&s.ollama_url, &s.ollama_model))
        .await
        .map_err(|e| e.to_string())?
}

/// Leest beelden (JPEG, base64) met het lokale visiemodel; antwoord volgens `schema`.
#[tauri::command]
async fn ollama_read(app: AppHandle, images: Vec<String>, prompt: String, schema: serde_json::Value) -> Res<serde_json::Value> {
    let s = load_settings(&app);
    tauri::async_runtime::spawn_blocking(move || ollama::ask(&s.ollama_url, &s.ollama_model, images, &prompt, schema))
        .await
        .map_err(|e| e.to_string())?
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
            ScanDisc { disc: i as u32 + 1, image_dir: d.image_dir.clone(), play: file("speelkant"), label: file("labelkant") }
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
) -> Res<scanner::ScanResult> {
    let d = project_disc(&app.state::<AppState>(), disc)?;
    let s = load_settings(&app);
    // Overzicht: de hele glasplaat op lage resolutie, om de cd te vinden.
    let preview = preview.unwrap_or(false);
    let (dpi, region, out) = if preview {
        (PREVIEW_DPI, None, scans_dir(&d).join("overzicht.jpg"))
    } else {
        (s.scan_dpi, region, scans_dir(&d).join(scan_name()))
    };
    tauri::async_runtime::spawn_blocking(move || scanner::scan(&s.scanner_id, dpi, region, &out, false))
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
    Ok(scanner::ScanResult { path: out.display().to_string(), dpi: 0 })
}

/// Pad moet in de map Scans van een cd uit het project liggen.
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
async fn scan_assign(state: State<'_, AppState>, disc: u32, play: Option<String>, label: Option<String>) -> Res<()> {
    let d = project_disc(&state, disc)?;
    let dir = scans_dir(&d);
    // Eerst naar tijdelijke namen, zodat omwisselen ook werkt.
    let mut moves = Vec::new();
    for (src, name) in [(play, "speelkant"), (label, "labelkant")] {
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

// ---------------------------------------------------------------- Matrix Reader

/// Opent het venster van de Matrix Reader (of haalt het naar voren).
fn show_matrix(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window("matrix") {
        let _ = w.unminimize();
        return w.set_focus();
    }
    WebviewWindowBuilder::new(app, "matrix", WebviewUrl::App("matrix.html".into()))
        .title("CD-Ripper – Matrix Reader")
        .inner_size(1280.0, 900.0)
        .min_inner_size(900.0, 600.0)
        .build()?;
    Ok(())
}

#[tauri::command]
fn open_matrix(app: AppHandle) -> Res<()> {
    show_matrix(&app).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct RipCandidate {
    id: u64,
    hint: String,
}

/// Wat de Matrix Reader over de wachtende rip moet weten.
#[derive(Serialize, Default)]
struct RipStatus {
    pending: bool,
    tracks: usize,
    cddb: String,
    accurate: bool,
    /// Varianten die de ripper al vond (via disc-ID, CTDB, barcode, master).
    candidates: Vec<RipCandidate>,
}

#[tauri::command]
fn mx_rip_status(state: State<'_, AppState>) -> RipStatus {
    let p = state.pending.lock().unwrap();
    let Some(p) = p.as_ref() else { return RipStatus::default() };
    let s = state.search.lock().unwrap();
    RipStatus {
        pending: true,
        tracks: p.result.tracks.len(),
        cddb: format!("{:08X}", p.info.ids.cddb),
        accurate: p.result.accurate,
        candidates: s.candidates.iter().map(|c| RipCandidate { id: c.version.id, hint: c.hint.clone() }).collect(),
    }
}

/// De Matrix Reader heeft de persing gevonden: koppel de wachtende rip eraan
/// (taggen, hernoemen, collectiemap), net als "Dit is mijn cd".
#[tauri::command]
async fn mx_link_rip(app: AppHandle, id: u64) -> Res<Chosen> {
    let chosen = link(&app, Some(id)).await?;
    let _ = app.emit("rip-linked", (Some(id), chosen.clone()));
    Ok(chosen)
}

/// Archiveert een bestand van de Matrix Reader. `base`: image-map van de
/// zojuist gekoppelde rip; leeg = het scanarchief uit Instellingen.
#[tauri::command]
async fn mx_archive(app: AppHandle, dir: String, name: String, data: String, base: Option<String>) -> Res<matrix::Archived> {
    let root = match base.filter(|b| !b.trim().is_empty()) {
        Some(b) => {
            let p = PathBuf::from(b);
            if !p.is_dir() {
                return Err("de map van de rip bestaat niet".into());
            }
            p
        }
        None => PathBuf::from(load_settings(&app).scan_archive_dir),
    };
    matrix::archive(&root, &dir, &name, &data)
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
        // Hoofdvenster dicht = hele app dicht (ook als de Matrix Reader nog open staat).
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
                .text("view-cd", "&Cd-pagina")
                .text("view-overview", "&Overzicht")
                .separator()
                .text("view-matrix", "&Matrix Reader (scans)...")
                .build()?;
            let opts = SubmenuBuilder::new(h, "&Opties").text("settings", "&Instellingen...").build()?;
            let help = SubmenuBuilder::new(h, "&Help").text("about", "&Over CD-Ripper").build()?;
            let menu = MenuBuilder::new(h).items(&[&file, &view, &opts, &help]).build()?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                let id = event.id().0.as_str();
                if id == "quit" {
                    app.exit(0);
                } else if id == "view-matrix" {
                    let _ = show_matrix(app);
                } else {
                    let _ = app.emit("menu", id);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            drives,
            read_disc,
            start_rip,
            cancel_rip,
            eject,
            disc_present,
            open_folder,
            open_url,
            discogs_folders,
            variant_search,
            variant_text_search,
            variant_filter,
            variant_detail,
            choose_variant,
            rips,
            remove_rip,
            open_matrix,
            new_project,
            project_status,
            cancel_project,
            scan_project,
            scanner_list,
            scan_cancel,
            scan_only_project,
            scan_now,
            ollama_status,
            ollama_read,
            ollama_load,
            scan_import,
            scan_read,
            scan_assign,
            scan_write,
            mx_rip_status,
            mx_link_rip,
            mx_archive,
            matrix::mx_status,
            matrix::mx_upload,
            matrix::mx_fetch,
            matrix::mx_read,
            matrix::mx_list_scans,
            matrix::mx_read_scan
        ])
        .run(tauri::generate_context!())
        .expect("CD-Ripper kon niet starten");
}
