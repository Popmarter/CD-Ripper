//! Scannen vanuit de app via Windows Image Acquisition (WIA). De WIA-
//! automatisering is een COM-bibliotheek; die spreken we aan met een klein
//! PowerShell-script (Windows PowerShell 5.1 zit in elke Windows 10/11).

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

/// Alleen ASCII: Windows PowerShell 5.1 leest scripts zonder BOM als ANSI.
const LIST_PS: &str = r#"
$ErrorActionPreference = 'Stop'
$m = New-Object -ComObject WIA.DeviceManager
$out = @()
foreach ($d in $m.DeviceInfos) {
  if ($d.Type -eq 1) {
    $name = ''
    foreach ($p in $d.Properties) { if ($p.Name -eq 'Name') { $name = [string]$p.Value } }
    $out += @{ id = [string]$d.DeviceID; name = $name }
  }
}
ConvertTo-Json -Compress -InputObject @($out)
"#;

const SCAN_PS: &str = r#"
param([string]$DeviceId, [int]$Dpi, [double]$WidthMm, [double]$HeightMm, [string]$OutFile)
$ErrorActionPreference = 'Stop'
$jpeg = '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}'
$m = New-Object -ComObject WIA.DeviceManager
$info = $null
foreach ($d in $m.DeviceInfos) { if ($d.Type -eq 1 -and ($DeviceId -eq '' -or $d.DeviceID -eq $DeviceId)) { $info = $d; break } }
if ($info -eq $null) { throw 'Geen scanner gevonden.' }
$dev = $info.Connect()
$item = $dev.Items.Item(1)
function SetProp($id, $val) {
  foreach ($p in $item.Properties) { if ($p.PropertyID -eq $id) { try { $p.Value = $val } catch {} } }
}
$w = [int][math]::Round($WidthMm / 25.4 * $Dpi)
$h = [int][math]::Round($HeightMm / 25.4 * $Dpi)
SetProp 6146 1      # kleur
SetProp 4104 24     # 24 bit
SetProp 6147 $Dpi
SetProp 6148 $Dpi
SetProp 6149 0
SetProp 6150 0
SetProp 6151 $w
SetProp 6152 $h
$img = $item.Transfer($jpeg)
if ($img.FormatID -ne $jpeg) {
  $ip = New-Object -ComObject WIA.ImageProcess
  $ip.Filters.Add($ip.FilterInfos.Item('Convert').FilterID)
  $ip.Filters.Item(1).Properties.Item('FormatID').Value = $jpeg
  $ip.Filters.Item(1).Properties.Item('Quality').Value = 95
  $img = $ip.Apply($img)
}
if (Test-Path $OutFile) { Remove-Item $OutFile -Force }
$img.SaveFile($OutFile)
Write-Output ('{"width":' + $img.Width + ',"height":' + $img.Height + '}')
"#;

fn powershell() -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let p = Path::new(&root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    if p.is_file() { p } else { PathBuf::from("powershell.exe") }
}

/// Draait een script (verborgen venster) en geeft stdout terug.
fn run_ps(script: &str, args: &[String], timeout: Duration) -> Res<String> {
    let dir = std::env::temp_dir().join("cd-ripper");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("wia-{}.ps1", std::process::id()));
    std::fs::write(&file, script).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(powershell());
    cmd.args(["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&file)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("PowerShell starten mislukt: {e}"))?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let t_out = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let t_err = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("De scanner reageerde niet op tijd.".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let (stdout, stderr) = (t_out.join().unwrap_or_default(), t_err.join().unwrap_or_default());
    let _ = std::fs::remove_file(&file);
    if !status.success() {
        return Err(friendly(&stderr));
    }
    Ok(stdout)
}

/// De eerste zinnige regel van een PowerShell-foutmelding.
fn friendly(stderr: &str) -> String {
    let line = stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("At ") && !l.starts_with('+'))
        .unwrap_or("onbekende fout");
    if line.contains("0x80210006") || line.contains("busy") {
        return "De scanner is bezet (staat Epson Scan 2 nog open?).".into();
    }
    if line.contains("0x80210005") || line.contains("offline") {
        return "De scanner staat uit of is niet aangesloten.".into();
    }
    format!("Scannen mislukt: {line}")
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Scanner {
    pub id: String,
    pub name: String,
}

pub async fn list() -> Res<Vec<Scanner>> {
    tauri::async_runtime::spawn_blocking(|| {
        let out = run_ps(LIST_PS, &[], Duration::from_secs(60))?;
        let t = out.trim();
        if t.is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_str(t).map_err(|e| format!("scannerlijst onleesbaar: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct ScanResult {
    pub path: String,
    pub dpi: u32,
}

/// Scant het gebied linksboven op de glasplaat naar `<map>/<naam>.jpg`.
pub fn scan(device: &str, dpi: u32, area_mm: f64, out: &Path) -> Res<ScanResult> {
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let args = vec![
        "-DeviceId".to_string(),
        device.to_string(),
        "-Dpi".into(),
        dpi.to_string(),
        "-WidthMm".into(),
        format!("{area_mm:.1}"),
        "-HeightMm".into(),
        format!("{area_mm:.1}"),
        "-OutFile".into(),
        out.display().to_string(),
    ];
    run_ps(SCAN_PS, &args, Duration::from_secs(300))?;
    if !out.is_file() {
        return Err("De scanner gaf geen beeld terug.".into());
    }
    Ok(ScanResult { path: out.display().to_string(), dpi })
}
