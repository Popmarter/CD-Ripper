// Geen consolevenster op Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use cdrip::discogs;
use cdrip::drive;
use cdrip::identify::{self, Collection};
use cdrip::pipeline::{self, DiscInfo, RipResult};
use cdrip::rip::{Cancelled, RipOptions};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct Settings {
    /// Map voor de images (FLAC van de hele cd + cue + logboek).
    image_dir: String,
    /// Map voor de losse tracks.
    tracks_dir: String,
    /// Stationsletter, bijvoorbeeld "G:".
    drive: String,
    /// Persoonlijk Discogs-token (alleen op deze pc bewaard).
    discogs_token: String,
    /// Collectiemap op Discogs waarin de cd's staan.
    discogs_folder: u64,
    /// Map met per cd een submap met discogs-release.txt.
    matrix_dir: String,
}

const DEFAULT_FOLDER: u64 = 9708725;
const DEFAULT_MATRIX_DIR: &str = r"C:\Downloads\cd ripper rips\matrix";

#[derive(Default)]
struct AppState {
    disc: Mutex<Option<DiscInfo>>,
    busy: AtomicBool,
    cancel: Arc<AtomicBool>,
    syncing: AtomicBool,
}

type Res<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

fn config_dir(app: &AppHandle) -> Res<PathBuf> {
    app.path().app_config_dir().map_err(|e| e.to_string())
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
    if s.discogs_folder == 0 {
        s.discogs_folder = DEFAULT_FOLDER;
    }
    if s.matrix_dir.is_empty() {
        s.matrix_dir = DEFAULT_MATRIX_DIR.to_string();
    }
    let drives = drive::list();
    if s.drive.is_empty() || !drives.contains(&s.drive) {
        s.drive = drives.first().cloned().unwrap_or_default();
    }
    s
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Settings {
    load_settings(&app)
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Res<()> {
    let dir = config_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("settings.json"), text).map_err(|e| e.to_string())
}

#[tauri::command]
fn drives() -> Vec<String> {
    drive::list()
}

/// Leest de cd in (TOC, offset, subkanaal).
#[tauri::command]
async fn read_disc(state: State<'_, AppState>, drive_letter: String) -> Res<DiscInfo> {
    if state.busy.load(Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    let info = tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<DiscInfo> {
        let mut d = drive::open(&drive_letter)?;
        let offset = pipeline::drive_offset(d.as_ref())?;
        pipeline::inspect(d.as_mut(), offset)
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

/// Mapnaam voor een nieuwe rip: datum en tijd plus de CDDB-ID.
fn new_rip_dirs(settings: &Settings, info: &DiscInfo, stamp: &str) -> (PathBuf, PathBuf) {
    let (img, trk) = (PathBuf::from(&settings.image_dir), PathBuf::from(&settings.tracks_dir));
    let mut name = format!("{stamp} - {:08X}", info.ids.cddb);
    let mut n = 2;
    while img.join(&name).exists() || trk.join(&name).exists() {
        name = format!("{stamp} - {:08X} ({n})", info.ids.cddb);
        n += 1;
    }
    (img.join(&name), trk.join(&name))
}

/// De herkende Discogs-uitgave van deze cd (dezelfde keuze als op het scherm).
fn recognised(app: &AppHandle, info: &DiscInfo) -> Option<identify::Candidate> {
    let c = Collection::load(&collection_path(app).ok()?);
    let matrix_dir = load_settings(app).matrix_dir;
    let index = if matrix_dir.is_empty() { Vec::new() } else { identify::matrix_index(std::path::Path::new(&matrix_dir)) };
    let seconds: Vec<f64> = info.tracks.iter().map(|t| t.sectors as f64 / 75.0).collect();
    let has_matrix = |id: u64| index.iter().any(|(r, _)| *r == id);
    identify::identify(&seconds, info.mcn.as_deref(), &c.releases, &has_matrix).chosen
}

/// Na de rip: de mappen hernoemen naar `[release]-[artiest]-[titel]-rip`.
/// Niet herkend of hernoemen lukt niet: de naam blijft zoals hij was.
fn rename_to_release(info: &DiscInfo, app: &AppHandle, r: &mut RipResult) -> Vec<String> {
    let mut problems = Vec::new();
    let Some(c) = recognised(app, info) else { return problems };
    let name = identify::rip_folder_name(c.release.id, &c.release.artist, &c.release.title);
    for dir in [&mut r.image_dir, &mut r.tracks_dir] {
        match identify::rename_rip_dir(dir, &name) {
            Ok(p) => *dir = p,
            Err(e) => problems.push(format!("Map {} niet hernoemd: {e}", dir.display())),
        }
    }
    problems
}

/// Start de rip op de achtergrond; voortgang via events.
#[tauri::command]
fn start_rip(app: AppHandle, state: State<'_, AppState>, drive_letter: String) -> Res<()> {
    let info = state.disc.lock().unwrap().clone().ok_or("Lees eerst de cd in.")?;
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    let cancel = state.cancel.clone();
    let settings = load_settings(&app);
    std::thread::spawn(move || {
        // Wat de collectie over deze cd weet, alleen voor de verslagen.
        let about = recognised(&app, &info)
            .map(|c| cdrip::report::AboutDisc {
                album: format!("{} - {}", c.release.artist, c.release.title),
                release_id: Some(c.release.id),
                label: format!("{} {}", c.release.label, c.release.catno).trim().to_string(),
            })
            .unwrap_or_default();
        let now = chrono::Local::now();
        let stamp = now.format("%Y-%m-%d %H.%M").to_string();
        let (image_dir, tracks_dir) = new_rip_dirs(&settings, &info, &stamp);
        let result = (|| -> anyhow::Result<RipResult> {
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
            pipeline::rip(d.as_mut(), &info, &image_dir, &tracks_dir, &opts, &about, &mut progress)
        })();
        let state = app.state::<AppState>();
        state.busy.store(false, Ordering::SeqCst);
        match result {
            Ok(mut r) => {
                let problems = rename_to_release(&info, &app, &mut r);
                let _ = app.emit("rip-done", r);
                for p in problems {
                    let _ = app.emit("rename-failed", p);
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
fn eject(drive_letter: String) -> Res<()> {
    let mut d = drive::open(&drive_letter).map_err(err)?;
    d.eject().map_err(err)
}

/// `true` als er een cd in het station ligt (voor het automatisch inlezen).
#[tauri::command]
async fn disc_present(state: State<'_, AppState>, drive_letter: String) -> Res<bool> {
    if state.busy.load(Ordering::SeqCst) || drive_letter.is_empty() {
        return Ok(true);
    }
    blocking(move || Ok(drive::open(&drive_letter).map(|mut d| d.media_present()).unwrap_or(false))).await
}

#[tauri::command]
fn open_folder(app: AppHandle, path: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())
}

/// Opent het logboek (cd.log) van een rip in de standaard teksteditor.
#[tauri::command]
fn open_log(app: AppHandle, dir: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    let path = PathBuf::from(dir).join(pipeline::IMAGE_LOG);
    app.opener().open_path(path.display().to_string(), None::<&str>).map_err(|e| e.to_string())
}

// ------------------------------------------------- Herkenning via Discogs

fn collection_path(app: &AppHandle) -> Res<PathBuf> {
    Ok(config_dir(app)?.join("collectie.json"))
}

#[derive(Serialize)]
struct CollectionInfo {
    user: String,
    folder: u64,
    count: usize,
    updated: String,
    syncing: bool,
}

#[tauri::command]
fn collection_info(app: AppHandle, state: State<'_, AppState>) -> Res<CollectionInfo> {
    let c = Collection::load(&collection_path(&app)?);
    Ok(CollectionInfo {
        user: c.user,
        folder: c.folder,
        count: c.releases.len(),
        updated: c.updated,
        syncing: state.syncing.load(Ordering::SeqCst),
    })
}

/// Haalt de collectiemap op de achtergrond op; voortgang via events.
#[tauri::command]
fn sync_collection(app: AppHandle, state: State<'_, AppState>) -> Res<()> {
    let s = load_settings(&app);
    if s.discogs_token.trim().is_empty() {
        return Err("Vul eerst je Discogs-token in bij Instellingen.".into());
    }
    if state.syncing.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let path = collection_path(&app)?;
    std::thread::spawn(move || {
        let client = discogs::Client::new(&s.discogs_token);
        let mut c = Collection::load(&path);
        let mut progress = |done: usize, total: usize| {
            let _ = app.emit("sync-progress", (done, total));
        };
        let result = c.sync(&client, s.discogs_folder, &path, &mut progress);
        app.state::<AppState>().syncing.store(false, Ordering::SeqCst);
        match result {
            Ok(()) => {
                let _ = app.emit("sync-done", c.releases.len());
            }
            Err(e) => {
                let _ = app.emit("sync-failed", err(e));
            }
        }
    });
    Ok(())
}

#[derive(Serialize)]
struct CandidateView {
    release_id: u64,
    artist: String,
    title: String,
    year: u32,
    label: String,
    catno: String,
    country: String,
    formats: String,
    disc: u32,
    discs: u32,
    timed: usize,
    max_diff: f64,
    strong: bool,
    /// Speelduren wijken meer af dan normaal: laten controleren.
    deviates: bool,
    barcode: bool,
    /// Bijbehorende matrix-map (leeg als er geen is).
    matrix: String,
}

#[derive(Serialize)]
struct IdentifyView {
    chosen: Option<CandidateView>,
    /// Andere uitgaven in de collectie die precies even goed passen.
    also: Vec<CandidateView>,
    collection_size: usize,
    matrix_folders: usize,
}

fn view_of(c: &identify::Candidate, matrix: &[(u64, PathBuf)]) -> CandidateView {
    let r = &c.release;
    let matrix = matrix.iter().find(|(id, _)| *id == r.id).map(|(_, p)| p);
    CandidateView {
        release_id: r.id,
        artist: r.artist.clone(),
        title: r.title.clone(),
        year: r.year,
        label: r.label.clone(),
        catno: r.catno.clone(),
        country: r.country.clone(),
        formats: r.formats.join(", "),
        disc: c.disc,
        discs: c.discs,
        timed: c.timed,
        max_diff: c.max_diff,
        strong: c.strong,
        deviates: c.deviates,
        barcode: c.barcode,
        matrix: matrix.map(|p| p.display().to_string()).unwrap_or_default(),
    }
}

/// Vergelijkt de ingelezen cd met de bewaarde collectie.
#[tauri::command]
async fn identify_disc(app: AppHandle, state: State<'_, AppState>) -> Res<IdentifyView> {
    let info = state.disc.lock().unwrap().clone().ok_or("Lees eerst de cd in.")?;
    let path = collection_path(&app)?;
    let matrix_dir = load_settings(&app).matrix_dir;
    blocking(move || {
        let c = Collection::load(&path);
        let index =
            if matrix_dir.is_empty() { Vec::new() } else { identify::matrix_index(std::path::Path::new(&matrix_dir)) };
        let seconds: Vec<f64> = info.tracks.iter().map(|t| t.sectors as f64 / 75.0).collect();
        let has_matrix = |id: u64| index.iter().any(|(r, _)| *r == id);
        let id = identify::identify(&seconds, info.mcn.as_deref(), &c.releases, &has_matrix);
        Ok(IdentifyView {
            chosen: id.chosen.as_ref().map(|x| view_of(x, &index)),
            also: id.also.iter().map(|x| view_of(x, &index)).collect(),
            collection_size: c.releases.len(),
            matrix_folders: index.len(),
        })
    })
    .await
}

/// Opent een uitgave op de Discogs-website.
#[tauri::command]
fn open_release(app: AppHandle, id: u64) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(format!("https://www.discogs.com/release/{id}"), None::<&str>)
        .map_err(|e| e.to_string())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?.map_err(err)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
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
            open_log,
            collection_info,
            sync_collection,
            identify_disc,
            open_release
        ])
        .run(tauri::generate_context!())
        .expect("CD-Ripper kon niet starten");
}
