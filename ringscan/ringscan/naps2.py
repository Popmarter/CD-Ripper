"""Scannen met NAPS2 (gratis, open source; naps2.com) via NAPS2.Console.

Waarom een eigen NAPS2-profiel: NAPS2 slaat kleur- en grijsscans standaard intern op als JPEG
(kwaliteit 75), ook als je naar PNG schrijft. Dan verdwijnen de fijne gravures op de ring. Het
profiel "CD binnenring" moet daarom op "Maximale kwaliteit" staan. Scanner, resolutie, maat en
grijswaarden geeft deze app zelf mee; die overschrijven het profiel."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

PROFILE = "CD binnenring"

# Wat er gescand wordt: vanaf de hoek van de glasplaat (de oorsprong van de scanner) een
# vierkant van SCAN_MM. Een cd die tegen beide randen in die hoek ligt heeft zijn midden op
# ~60 mm van elke rand; de ring loopt tot 25 mm daaromheen, dus 90 mm is genoeg met speling.
SCAN_MM = 95

# Archiefbeeld van de hele cd (120 mm) vanuit dezelfde hoek, met wat speling.
DISC_MM = 125
DISC_DPI_CHOICES = ["uit", "300", "600", "1200"]


def find_console(configured: str = "") -> Path | None:
    if configured and Path(configured).is_file():
        return Path(configured)
    dirs = []
    for var in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"):
        if os.environ.get(var):
            dirs.append(Path(os.environ[var]) / "NAPS2")
    if os.environ.get("LOCALAPPDATA"):
        dirs.append(Path(os.environ["LOCALAPPDATA"]) / "Programs" / "NAPS2")
    dirs.append(Path(r"C:\Program Files\NAPS2"))
    for d in dirs:
        p = d / "NAPS2.Console.exe"
        if p.is_file():
            return p
    return None


def _profiles_xml() -> list[Path]:
    out = []
    for var in ("APPDATA", "LOCALAPPDATA"):
        if os.environ.get(var):
            out.append(Path(os.environ[var]) / "NAPS2" / "profiles.xml")
    return [p for p in out if p.is_file()]


@dataclass
class ProfileCheck:
    found: bool
    max_quality: bool | None  # None = niet vast te stellen
    note: str


def check_profile(name: str = PROFILE) -> ProfileCheck:
    """Kijkt in profiles.xml van NAPS2 of het profiel bestaat en op maximale kwaliteit staat."""
    files = _profiles_xml()
    if not files:
        return ProfileCheck(False, None, "Geen NAPS2-profielen gevonden (is NAPS2 al eens gestart?).")
    for f in files:
        try:
            xml = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for block in re.findall(r"<ScanProfile\b.*?</ScanProfile>", xml, re.S):
            m = re.search(r"<DisplayName>(.*?)</DisplayName>", block, re.S)
            if m and m.group(1).strip().lower() == name.lower():
                mq = re.search(r"<MaxQuality>\s*(true|false)\s*</MaxQuality>", block, re.I)
                if mq is None:
                    return ProfileCheck(True, None, f'Profiel "{name}" gevonden.')
                ok = mq.group(1).lower() == "true"
                return ProfileCheck(True, ok, f'Profiel "{name}" gevonden' + (
                    ", maximale kwaliteit staat aan." if ok else
                    ', maar "Maximale kwaliteit" staat uit: de scan wordt dan JPEG.'))
    return ProfileCheck(False, None, f'Profiel "{name}" bestaat nog niet in NAPS2.')


def _run(args: list[str], timeout: float) -> subprocess.CompletedProcess:
    flags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout,
                          creationflags=flags, encoding="utf-8", errors="replace")


def list_devices(console: Path, driver: str = "twain") -> list[str]:
    r = _run([str(console), "--listdevices", "--driver", driver], 120)
    return [ln.strip() for ln in r.stdout.splitlines() if ln.strip()]


def scan(console: Path, out: Path, dpi: int, size_mm: int = SCAN_MM, profile: str = PROFILE,
         driver: str = "", device: str = "", gray: bool = True) -> Path:
    """Scant het vierkant vanaf de hoek van de glasplaat naar `out` (PNG). Zonder driver/device
    gebruikt NAPS2 de scanner uit het profiel."""
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.unlink()
    args = [str(console), "-o", str(out), "-p", profile,
            "--dpi", str(dpi), "--pagesize", f"{size_mm}x{size_mm}mm",
            "--bitdepth", "gray" if gray else "color", "--source", "glass", "--force"]
    if driver:
        args += ["--driver", driver]
        if device:
            args += ["--device", device]
    # Groot gebied op hoge resolutie kan op een CCD-scanner minuten duren.
    r = _run(args, 1800)
    if r.returncode != 0 or not out.is_file():
        msg = next((ln.strip() for ln in (r.stderr + "\n" + r.stdout).splitlines() if ln.strip()), "geen beeld")
        raise RuntimeError(f"Scannen via NAPS2 mislukt: {msg}")
    return out
