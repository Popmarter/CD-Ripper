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
param([string]$DeviceId = '', [int]$Dpi = 1200, [double]$WidthMm = 130, [double]$HeightMm = 130, [string]$OutFile)
$ErrorActionPreference = 'Stop'
$jpeg = '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}'
$step = 'start'
function Note($s) { $script:step = $s }
# Kiest de toegestane waarde die het dichtst bij $want ligt (lijst of bereik).
function Allowed($p, $want) {
  try {
    if ($p.SubType -eq 2) {
      $best = $null
      foreach ($v in $p.SubTypeValues) { if ($best -eq $null -or [math]::Abs([int]$v - $want) -lt [math]::Abs([int]$best - $want)) { $best = [int]$v } }
      if ($best -ne $null) { return $best }
    } elseif ($p.SubType -eq 1) {
      $v = [math]::Max([int]$p.SubTypeMin, [math]::Min([int]$p.SubTypeMax, $want))
      $st = [int]$p.SubTypeStep
      if ($st -gt 1) { $v = [int]$p.SubTypeMin + [int]([math]::Floor(($v - [int]$p.SubTypeMin) / $st) * $st) }
      return $v
    }
  } catch {}
  return $want
}
function SetProp($id, $want) {
  foreach ($p in $item.Properties) {
    if ($p.PropertyID -eq $id) {
      $v = Allowed $p ([int]$want)
      try { $p.Value = [int]$v } catch { try { $p.Value = [int]$want } catch {} }
      try { return [int]$p.Value } catch { return [int]$v }
    }
  }
  return [int]$want
}
try {
  Note 'scanner zoeken'
  $m = New-Object -ComObject WIA.DeviceManager
  $info = $null
  foreach ($d in $m.DeviceInfos) {
    if ([int]$d.Type -ne 1) { continue }
    if ($DeviceId -eq '' -or [string]$d.DeviceID -eq $DeviceId) { $info = $d; break }
  }
  if ($info -eq $null) { foreach ($d in $m.DeviceInfos) { if ([int]$d.Type -eq 1) { $info = $d; break } } }
  if ($info -eq $null) { throw 'Geen scanner gevonden.' }
  Note 'verbinden'
  $dev = $info.Connect()
  $item = $null
  foreach ($i in $dev.Items) { $item = $i; break }
  if ($item -eq $null) { throw 'De scanner meldt geen glasplaat.' }
  Note 'instellen'
  [void](SetProp 6146 1)      # kleur
  [void](SetProp 4104 24)     # 24 bit
  $xd = SetProp 6147 $Dpi
  $yd = SetProp 6148 $xd
  [void](SetProp 6149 0)
  [void](SetProp 6150 0)
  [void](SetProp 6151 ([math]::Round($WidthMm / 25.4 * $xd)))
  [void](SetProp 6152 ([math]::Round($HeightMm / 25.4 * $yd)))
  Note 'scannen'
  $img = $null
  try { $img = $item.Transfer($jpeg) } catch { $img = $null }
  if ($img -eq $null) { $img = $item.Transfer() }
  Note 'opslaan'
  if (Test-Path $OutFile) { Remove-Item $OutFile -Force }
  if ([string]$img.FormatID -eq $jpeg) {
    $img.SaveFile($OutFile)
  } else {
    # Ander formaat (meestal BMP): via .NET naar JPEG omzetten.
    $tmp = $OutFile + '.raw'
    if (Test-Path $tmp) { Remove-Item $tmp -Force }
    $img.SaveFile($tmp)
    Add-Type -AssemblyName System.Drawing
    $bmp = [System.Drawing.Image]::FromFile($tmp)
    try {
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]95)
      $bmp.Save($OutFile, $codec, $ep)
    } finally { $bmp.Dispose() }
    Remove-Item $tmp -Force
  }
  Write-Output ('{"dpi":' + $xd + '}')
} catch {
  [Console]::Error.WriteLine('[' + $step + '] ' + $_.Exception.Message)
  exit 1
}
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
    // Een lege waarde valt bij powershell -File weg en verschuift de rest.
    let mut args = Vec::new();
    if !device.is_empty() {
        args.extend(["-DeviceId".to_string(), device.to_string()]);
    }
    args.extend([
        "-Dpi".into(),
        dpi.to_string(),
        "-WidthMm".into(),
        format!("{area_mm:.1}"),
        "-HeightMm".into(),
        format!("{area_mm:.1}"),
        "-OutFile".into(),
        out.display().to_string(),
    ]);
    let stdout = run_ps(SCAN_PS, &args, Duration::from_secs(300))?;
    // De scanner kan een andere resolutie gekozen hebben dan gevraagd.
    let dpi = serde_json::from_str::<serde_json::Value>(stdout.trim().lines().last().unwrap_or(""))
        .ok()
        .and_then(|v| v["dpi"].as_u64())
        .filter(|&d| (100..=12800).contains(&d))
        .map_or(dpi, |d| d as u32);
    if !out.is_file() {
        return Err("De scanner gaf geen beeld terug.".into());
    }
    Ok(ScanResult { path: out.display().to_string(), dpi })
}
