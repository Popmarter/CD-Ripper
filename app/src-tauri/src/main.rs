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

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

fn default_dir(app: &AppHandle, sub: &str) -> String {
    app.path()
        .audio_dir()
        .or_else(|_| app.path().home_dir())
        .map(|p| p.join("CD-Ripper").join(sub).display().to_string())
        .unwrap_or_default()
}

fn load_settings(app: &AppHandle) -> Settings {
    let mut s: Settings = settings_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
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
fn save_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    let path = settings_path(&app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

#[tauri::command]
fn drives() -> Vec<String> {
    drive::list()
}

/// Leest de cd in (TOC, offset, subkanaal).
#[tauri::command]
async fn read_disc(state: State<'_, AppState>, drive_letter: String) -> Result<DiscInfo, String> {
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
    .map_err(|e| format!("{e:#}"))?;
    *state.disc.lock().unwrap() = Some(info.clone());
    Ok(info)
}

#[derive(Clone, Serialize)]
struct Progress {
    stage: String,
    done: u64,
    total: u64,
}

/// Mapnaam voor een nieuwe rip (nog zonder albumgegevens), die in geen
/// van beide hoofdmappen al bestaat.
fn new_rip_dirs(settings: &Settings, info: &DiscInfo) -> (PathBuf, PathBuf) {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H.%M");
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
fn start_rip(app: AppHandle, state: State<'_, AppState>, drive_letter: String) -> Result<(), String> {
    let info = state.disc.lock().unwrap().clone().ok_or("Lees eerst de cd in.")?;
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("Er loopt al een rip.".into());
    }
    state.cancel.store(false, Ordering::SeqCst);
    let cancel = state.cancel.clone();
    let settings = load_settings(&app);
    std::thread::spawn(move || {
        let (image_dir, tracks_dir) = new_rip_dirs(&settings, &info);
        let result = (|| -> anyhow::Result<RipResult> {
            let mut d = drive::open(&drive_letter)?;
            let opts = RipOptions { cancel: Some(cancel), ..Default::default() };
            let mut last = (String::new(), u64::MAX);
            let mut progress = |stage: &str, done: u64, total: u64| {
                // Niet bij elk blok een event: alleen bij elke procent.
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
                let msg = if cancelled { "Rip gestopt.".to_string() } else { format!("{e:#}") };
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
fn eject(drive_letter: String) -> Result<(), String> {
    let mut d = drive::open(&drive_letter).map_err(|e| format!("{e:#}"))?;
    d.eject().map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn open_folder(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())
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
            open_folder
        ])
        .run(tauri::generate_context!())
        .expect("CD-Ripper kon niet starten");
}
