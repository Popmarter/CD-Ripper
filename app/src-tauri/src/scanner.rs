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
param([string]$DeviceId = '', [int]$Dpi = 1200, [double]$XMm = 0, [double]$YMm = 0, [double]$WidthMm = 0, [double]$HeightMm = 0, [string]$OutFile, [string]$OrigFile = '')
$ErrorActionPreference = 'Stop'
$jpeg = '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}'
# Formaten in volgorde van voorkeur: verliesvrij eerst, JPEG alleen als laatste uitweg.
$formats = @(
  @('BMP', '{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}'),
  @('PNG', '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}'),
  @('TIFF', '{B96B3CB1-0728-11D3-9D7B-0000F81EF32E}'),
  @('JPEG', $jpeg))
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
  # Gebied in mm; breedte/hoogte 0 = de hele glasplaat (de scanner beperkt tot het maximum).
  $x0 = SetProp 6149 ([math]::Round($XMm / 25.4 * $xd))
  $y0 = SetProp 6150 ([math]::Round($YMm / 25.4 * $yd))
  $wp = 1000000; if ($WidthMm -gt 0) { $wp = [math]::Round($WidthMm / 25.4 * $xd) }
  $hp = 1000000; if ($HeightMm -gt 0) { $hp = [math]::Round($HeightMm / 25.4 * $yd) }
  [void](SetProp 6151 $wp)
  [void](SetProp 6152 $hp)
  Note 'formaat kiezen'
  # Welke formaten kent de driver (WIA_IPA_FORMAT, 4106)? Leeg = onbekend: dan alles proberen.
  $known = @()
  foreach ($p in $item.Properties) {
    if ($p.PropertyID -eq 4106) { try { foreach ($v in $p.SubTypeValues) { $known += ([string]$v).ToUpper() } } catch {} }
  }
  $bits = SetProp 4104 24
  Note 'scannen'
  $img = $null; $got = ''; $tried = @()
  foreach ($f in $formats) {
    if ($known.Count -gt 0 -and -not ($known -contains $f[1].ToUpper())) { continue }
    $tried += $f[0]
    try { foreach ($p in $item.Properties) { if ($p.PropertyID -eq 4106) { $p.Value = $f[1] } } } catch {}
    try { $img = $item.Transfer($f[1]) } catch { $img = $null }
    if ($img -ne $null) { $got = $f[0]; break }
  }
  if ($img -eq $null) { $tried += 'standaard'; $img = $item.Transfer(); $got = 'standaard' }
  $fid = ([string]$img.FormatID).ToUpper()
  foreach ($f in $formats) { if ($f[1].ToUpper() -eq $fid) { $got = $f[0] } }
  Note 'opslaan'
  if (Test-Path $OutFile) { Remove-Item $OutFile -Force }
  $png = $OutFile.ToLower().EndsWith('.png')
  if ($fid -eq $jpeg.ToUpper() -and -not $png) {
    $img.SaveFile($OutFile)
  } else {
    # Ander formaat (meestal BMP): via .NET omzetten naar PNG (verliesvrij) of JPEG.
    $tmp = $OutFile + '.raw'
    if (Test-Path $tmp) { Remove-Item $tmp -Force }
    $img.SaveFile($tmp)
    Add-Type -AssemblyName System.Drawing
    $bmp = [System.Drawing.Image]::FromFile($tmp)
    try {
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]95)
      if ($png) { $bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png) }
      else { $bmp.Save($OutFile, $codec, $ep) }
      # Het onbewerkte origineel verliesvrij bewaren (voor het archief).
      if ($OrigFile -ne '') { $bmp.Save($OrigFile, [System.Drawing.Imaging.ImageFormat]::Png) }
    } finally { $bmp.Dispose() }
    Remove-Item $tmp -Force
  }
  $name = ''; try { $name = [string]$info.Properties.Item('Name').Value } catch {}
  $knownNames = @(); foreach ($f in $formats) { if ($known -contains $f[1].ToUpper()) { $knownNames += $f[0] } }
  $o = [ordered]@{ dpi = $xd; x = $x0; y = $y0; w = $wp; h = $hp; bits = $bits; format = $got; fallback = ($tried.Count -gt 1); tried = ($tried -join ','); known = ($knownNames -join ','); device = $name; device_id = [string]$info.DeviceID }
  Write-Output (ConvertTo-Json -Compress -InputObject $o)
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

/// Eén scanneropdracht tegelijk (scannen of zoeken); WIA kan er niet meer aan.
static BUSY: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// Gezet door "Stoppen": de lopende opdracht wordt afgebroken.
static CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Breekt de lopende scan (of het zoeken naar scanners) af.
pub fn cancel() {
    CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
}

fn lock() -> Res<std::sync::MutexGuard<'static, ()>> {
    match BUSY.try_lock() {
        Ok(g) => {
            CANCEL.store(false, std::sync::atomic::Ordering::SeqCst);
            Ok(g)
        }
        Err(std::sync::TryLockError::Poisoned(p)) => Ok(p.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => {
            Err("De scanner is nog bezig. Wacht even of klik op Stoppen.".into())
        }
    }
}

/// Draait een script (verborgen venster) en geeft stdout terug.
fn run_ps(script: &str, args: &[String], timeout: Duration) -> Res<String> {
    let dir = std::env::temp_dir().join("cd-ripper");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let file = dir.join(format!("wia-{}-{n}.ps1", std::process::id()));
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
            Ok(None) if CANCEL.load(std::sync::atomic::Ordering::SeqCst) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&file);
                return Err("Scannen gestopt.".into());
            }
            Ok(None) if start.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&file);
                return Err("De scanner reageerde niet op tijd. Staat hij aan, en is Epson Scan 2 dicht?".into());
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
        let _busy = lock()?;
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
    /// Wat de scanner meldde: echte dpi, gebied (pixels), formaat (en of er teruggevallen is),
    /// bitdiepte, scannernaam. Voor de herkomst van de scan.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wia: Option<serde_json::Value>,
}

/// Gebied op de glasplaat in mm, gemeten vanaf de oorsprong van de scanner.
#[derive(Deserialize, Clone, Copy)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Scant naar `out` (PNG of JPEG, naar de extensie): het gebied `region`, of zonder gebied de hele glasplaat.
/// Met `keep_original` komt ernaast ook het onbewerkte origineel als `<naam>.orig.png`.
pub fn scan(device: &str, dpi: u32, region: Option<Region>, out: &Path, keep_original: bool) -> Res<ScanResult> {
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let r = region.unwrap_or(Region { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
    // Een lege waarde valt bij powershell -File weg en verschuift de rest.
    let mut args = Vec::new();
    if !device.is_empty() {
        args.extend(["-DeviceId".to_string(), device.to_string()]);
    }
    // Getallen zonder decimalen: geen gedoe met komma of punt.
    for (name, v) in [("-XMm", r.x), ("-YMm", r.y), ("-WidthMm", r.w), ("-HeightMm", r.h)] {
        args.extend([name.to_string(), format!("{}", v.max(0.0).round() as i64)]);
    }
    args.extend(["-Dpi".into(), dpi.to_string(), "-OutFile".into(), out.display().to_string()]);
    if keep_original {
        args.extend(["-OrigFile".into(), out.with_extension("orig.png").display().to_string()]);
    }
    let _busy = lock()?;
    let secs = if region.is_none() && dpi < 300 { 240 } else if dpi > 1200 { 1200 } else { 420 };
    let stdout = run_ps(SCAN_PS, &args, Duration::from_secs(secs))?;
    // De scanner kan een andere resolutie gekozen hebben dan gevraagd.
    let wia = serde_json::from_str::<serde_json::Value>(stdout.trim().lines().last().unwrap_or("")).ok();
    let dpi = wia
        .as_ref()
        .and_then(|v| v["dpi"].as_u64())
        .filter(|&d| (50..=12800).contains(&d))
        .map_or(dpi, |d| d as u32);
    if !out.is_file() {
        return Err("De scanner gaf geen beeld terug.".into());
    }
    let wia = wia.map(|mut v| {
        v["requested_dpi"] = dpi.into();
        v
    });
    Ok(ScanResult { path: out.display().to_string(), dpi, wia })
}
