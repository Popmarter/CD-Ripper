//! Matrix Reader: wat vroeger de PowerShell-helper (cdhelper.ps1) deed, nu
//! als commando's in de app. Scans lezen uit de scanmap, beelden in een
//! tijdelijke map zetten, Claude Code (`claude -p`) laten uitlezen,
//! Discogs-foto's downloaden en de scans archiveren.

use base64::Engine as _;
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, UNIX_EPOCH};

type Res<T> = Result<T, String>;

const TIMEOUT: Duration = Duration::from_secs(300);

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

fn work_dir() -> PathBuf {
    std::env::temp_dir().join("cdmatrix")
}

/// `job-…`: kleine letters, cijfers en streepjes.
fn valid_job(job: &str) -> bool {
    (8..=40).contains(&job.len()) && job.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `beeld1.jpg`, `rapport.txt` …
fn valid_name(name: &str, exts: &[&str]) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    (1..=40).contains(&stem.len())
        && stem.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
        && exts.contains(&ext)
}

/// Mapnaam in het archief (één niveau, geen rare tekens).
fn valid_dir(dir: &str) -> bool {
    (1..=150).contains(&dir.chars().count())
        && !dir.starts_with('.')
        && !dir.contains("..")
        && !dir.chars().any(|c| matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control())
}

fn job_dir(job: &str) -> Res<PathBuf> {
    if !valid_job(job) {
        return Err("ongeldige job".into());
    }
    let dir = work_dir().join(job);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

// ---------------------------------------------------------------- Claude Code

/// Zoekt `claude`: eigen pad uit Instellingen, CDM_CLAUDE, PATH, en de
/// gebruikelijke installatieplekken.
pub fn find_claude(custom: &str) -> Option<PathBuf> {
    let custom = custom.trim().trim_matches('"');
    if !custom.is_empty() {
        return Some(PathBuf::from(custom)).filter(|p| p.is_file());
    }
    if let Ok(p) = std::env::var("CDM_CLAUDE") {
        if Path::new(&p).is_file() {
            return Some(p.into());
        }
    }
    let names: &[&str] = if cfg!(windows) { &["claude.exe", "claude.cmd", "claude.bat"] } else { &["claude"] };
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for n in names {
                let p = dir.join(n);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    let mut extra = Vec::new();
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        extra.push(Path::new(&home).join(".local").join("bin").join(if cfg!(windows) { "claude.exe" } else { "claude" }));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        extra.push(Path::new(&appdata).join("npm").join("claude.cmd"));
    }
    extra.into_iter().find(|p| p.is_file())
}

#[derive(Serialize)]
pub struct Status {
    claude: Option<String>,
}

#[tauri::command]
pub fn mx_status(claude_path: String) -> Status {
    Status { claude: find_claude(&claude_path).map(|p| p.display().to_string()) }
}

#[tauri::command]
pub async fn mx_upload(job: String, name: String, data: String) -> Res<()> {
    if !valid_name(&name, &["jpg", "png"]) {
        return Err("ongeldige bestandsnaam".into());
    }
    let bytes = b64().decode(data.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::write(job_dir(&job)?.join(name), bytes).map_err(|e| e.to_string())
}

/// Downloadt een foto van Discogs (alleen i.discogs.com) in de job-map.
#[tauri::command]
pub async fn mx_fetch(job: String, name: String, url: String) -> Res<()> {
    if !valid_name(&name, &["jpg", "png"]) {
        return Err("ongeldige bestandsnaam".into());
    }
    if !url.starts_with("https://i.discogs.com/") || url.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '<' | '>')) {
        return Err("alleen foto's van i.discogs.com".into());
    }
    let target = job_dir(&job)?.join(name);
    tauri::async_runtime::spawn_blocking(move || -> Res<()> {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(60)).build();
        let resp = agent
            .get(&url)
            .set("User-Agent", concat!("CD-Ripper/", env!("CARGO_PKG_VERSION")))
            .call()
            .map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        resp.into_reader().take(30 * 1024 * 1024).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        std::fs::write(target, bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    exit_code: i32,
    stdout: String,
    stderr: String,
}

/// Laat Claude Code de beelden in de job-map uitlezen. De prompt gaat via
/// stdin, het antwoord komt als JSON (`--output-format json`).
#[tauri::command]
pub async fn mx_read(job: String, prompt: String, schema: String, model: String, claude_path: String) -> Res<ReadResult> {
    if !valid_job(&job) {
        return Err("ongeldige job".into());
    }
    if !model.is_empty()
        && !(model.len() <= 60 && model.chars().all(|c| c.is_ascii_alphanumeric() || "._[]-".contains(c)))
    {
        return Err("ongeldige modelnaam".into());
    }
    let dir = work_dir().join(&job);
    if !dir.is_dir() {
        return Err("geen beelden ontvangen".into());
    }
    let claude = find_claude(&claude_path).ok_or(
        "Claude Code niet gevonden. Installeer het, of vul in Instellingen het pad naar claude.exe in.",
    )?;
    let r = tauri::async_runtime::spawn_blocking(move || run_claude(&claude, &dir, &prompt, &schema, &model))
        .await
        .map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(work_dir().join(&job));
    r
}

fn run_claude(claude: &Path, dir: &Path, prompt: &str, schema: &str, model: &str) -> Res<ReadResult> {
    let mut cmd = Command::new(claude);
    cmd.args(["-p", "--output-format", "json", "--json-schema", schema])
        .args(["--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch"]);
    if !model.is_empty() {
        cmd.args(["--model", model]);
    }
    cmd.current_dir(dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("Claude Code starten mislukt ({}): {e}", claude.display()))?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let t_out = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = out.read_to_end(&mut s);
        String::from_utf8_lossy(&s).into_owned()
    });
    let t_err = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = err.read_to_end(&mut s);
        String::from_utf8_lossy(&s).into_owned()
    });
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes());
    }
    let start = Instant::now();
    let code = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code().unwrap_or(-1),
            Ok(None) if start.elapsed() > TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(ReadResult {
                    exit_code: -1,
                    stdout: String::new(),
                    stderr: format!("Claude Code reageerde niet binnen {} seconden.", TIMEOUT.as_secs()),
                });
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(e) => return Err(e.to_string()),
        }
    };
    Ok(ReadResult { exit_code: code, stdout: t_out.join().unwrap_or_default(), stderr: t_err.join().unwrap_or_default() })
}

// ---------------------------------------------------------------- scanmap

#[derive(Serialize)]
pub struct ScanFile {
    name: String,
    size: u64,
    modified: u64,
}

/// JPEG/PNG-bestanden in de scanmap.
#[tauri::command]
pub async fn mx_list_scans(dir: String) -> Res<Vec<ScanFile>> {
    let mut list = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| format!("Map lezen mislukt: {e}"))?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let lower = name.to_lowercase();
        if !(lower.ends_with(".jpg") || lower.ends_with(".jpeg") || lower.ends_with(".png")) {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified =
            meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
        list.push(ScanFile { name, size: meta.len(), modified });
    }
    list.sort_by(|a, b| a.modified.cmp(&b.modified).then_with(|| a.name.cmp(&b.name)));
    Ok(list)
}

/// Eén scan uit de scanmap, als base64.
#[tauri::command]
pub async fn mx_read_scan(dir: String, name: String) -> Res<String> {
    if name.contains(['/', '\\']) || name.contains("..") {
        return Err("ongeldige bestandsnaam".into());
    }
    let bytes = std::fs::read(Path::new(&dir).join(name)).map_err(|e| e.to_string())?;
    Ok(b64().encode(bytes))
}

// ---------------------------------------------------------------- archief

#[derive(Serialize)]
pub struct Archived {
    path: String,
}

/// Schrijft één bestand in `<basis>/<map>/`. Basis is de image-map van een
/// gekoppelde rip, of anders het scanarchief.
pub fn archive(root: &Path, dir: &str, name: &str, data: &str) -> Res<Archived> {
    if !valid_dir(dir) || !valid_name(name, &["jpg", "png", "txt", "json"]) {
        return Err("ongeldige map of bestandsnaam".into());
    }
    let bytes = b64().decode(data.as_bytes()).map_err(|e| e.to_string())?;
    let target = root.join(dir);
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    std::fs::write(target.join(name), bytes).map_err(|e| e.to_string())?;
    Ok(Archived { path: target.display().to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(valid_job("job-lx3k2abc9"));
        assert!(!valid_job("../../x"));
        assert!(valid_name("beeld12.jpg", &["jpg", "png"]));
        assert!(!valid_name("beeld.exe", &["jpg", "png"]));
        assert!(!valid_name("../a.jpg", &["jpg"]));
        assert!(valid_dir("Joan Baez - Ring Them Bells (Europe GRACD208) [r123]"));
        assert!(!valid_dir("..\\x"));
        assert!(!valid_dir("a/b"));
        assert!(!valid_dir(".verborgen"));
    }
}
