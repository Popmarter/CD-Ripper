// Geen consolevenster op Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use cdrip::drive;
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
}

#[derive(Default)]
struct AppState {
    disc: Mutex<Option<DiscInfo>>,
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
            pipeline::rip(d.as_mut(), &info, &image_dir, &tracks_dir, &opts, &mut progress)
        })();
        let state = app.state::<AppState>();
        state.busy.store(false, Ordering::SeqCst);
        match result {
            Ok(r) => {
                let _ = app.emit("rip-done", r);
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

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?.map_err(err)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(|app| {
            use tauri::menu::{MenuBuilder, SubmenuBuilder};
            let h = app.handle();
            let file = SubmenuBuilder::new(h, "&Bestand")
                .text("read", "Cd &inlezen")
                .text("rip", "&Rippen")
                .text("eject", "&Lade openen")
                .separator()
                .text("quit", "&Afsluiten")
                .build()?;
            let opts = SubmenuBuilder::new(h, "&Opties").text("settings", "&Instellingen...").build()?;
            let help = SubmenuBuilder::new(h, "&Help").text("about", "&Over CD-Ripper").build()?;
            let menu = MenuBuilder::new(h).items(&[&file, &opts, &help]).build()?;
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
            get_settings,
            save_settings,
            drives,
            read_disc,
            start_rip,
            cancel_rip,
            eject,
            disc_present,
            open_folder,
            open_log
        ])
        .run(tauri::generate_context!())
        .expect("CD-Ripper kon niet starten");
}
