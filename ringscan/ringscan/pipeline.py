"""Van scan tot tekstbestand: midden vinden, ring ontrollen en lezen, resultaat wegschrijven."""

from __future__ import annotations

import datetime as _dt
import shutil
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from . import __version__, ring
from .ocr import Reader, Reading

SURE = 0.80  # vanaf deze zekerheid telt een lezing als zeker


@dataclass
class Result:
    folder: Path
    txt: Path
    readings: list[Reading]
    text: str
    warnings: list[str]


def dpi_from_size(path: Path, size_mm: float) -> float | None:
    """De echte resolutie van een NAPS2-scan uit zijn breedte in pixels (de scanner kan een
    andere resolutie geven dan gevraagd)."""
    with Image.open(path) as im:
        w = im.size[0]
    return w / (size_mm / 25.4) if w else None


def process(image: Path, out_dir: Path, *, dpi: float | None = None, name: str = "",
            source: str = "", copy_scan: bool = True, progress=None, reader: Reader | None = None) -> Result:
    progress = progress or (lambda msg, frac: None)
    warnings: list[str] = []
    stamp = _dt.datetime.now()
    folder = out_dir / (safe(name) if name.strip() else stamp.strftime("%Y-%m-%d %H%M%S"))
    folder.mkdir(parents=True, exist_ok=True)

    progress("Scan laden en het midden van de cd zoeken", 0.0)
    scan, (ox, oy) = ring.load_hub(image, dpi)
    cx, cy = ring.find_center(scan)
    h, w = scan.gray.shape
    m = ring.RING_MAX * scan.ppm
    if cx < m or cy < m or cx > w - m or cy > h - m:
        warnings.append("De binnenring valt deels buiten de scan. Leg de cd in de hoek van de "
                        "glasplaat waar het scangebied begint, tegen beide randen.")
    if scan.dpi < 1100:
        warnings.append(f"De scan is {scan.dpi:.0f} dpi; voor de fijne gravures is 2400 dpi beter.")
    blk = ring.jpeg_blockiness(scan.gray[int(cy - 15 * scan.ppm):int(cy + 15 * scan.ppm),
                                         int(cx - 15 * scan.ppm):int(cx + 15 * scan.ppm)])
    if blk > 1.25:
        warnings.append("De scan lijkt als JPEG opgeslagen (blokjes van 8×8). Zet in NAPS2 bij het "
                        "profiel 'Maximale kwaliteit' aan en scan opnieuw.")

    shown = image
    if copy_scan:
        shown = folder / ("scan" + image.suffix.lower())
        if image.resolve() != shown.resolve():
            with Image.open(image) as im:
                has_dpi = bool(im.info.get("dpi"))
                if not has_dpi and shown.suffix in (".png", ".tif", ".tiff"):
                    # Resolutie erin zetten, zodat de scan later opnieuw te lezen is.
                    im.save(shown, dpi=(scan.dpi, scan.dpi))
            if not shown.exists():
                shutil.copy2(image, shown)

    progress("Ring ontrollen", 0.05)
    cv2.imwrite(str(folder / "ring-ontrold.png"), ring.overview(scan, cx, cy))

    reader = reader or Reader()
    reader.progress = lambda msg, frac: progress(msg, 0.08 + 0.9 * frac)
    readings = reader.read_ring(scan, cx, cy, min_score=0.5)

    cv2.imwrite(str(folder / "ring-gelezen.png"), ring.annotate(scan, cx, cy, readings))

    text = report(readings, image=shown, source=source, dpi=scan.dpi,
                  center=(ox + cx, oy + cy), when=stamp, warnings=warnings)
    txt = folder / "binnenring.txt"
    txt.write_text(text, encoding="utf-8-sig")  # met BOM: Kladblok toont é en – goed
    progress("Klaar", 1.0)
    return Result(folder, txt, readings, text, warnings)


def report(readings: list[Reading], *, image: Path, source: str, dpi: float,
           center: tuple[float, float], when: _dt.datetime, warnings: list[str]) -> str:
    sure = [r for r in readings if r.score >= SURE]
    unsure = [r for r in readings if r.score < SURE]
    L = []
    L.append("CD-binnenring")
    L.append("=" * 13)
    L.append(f"Datum:  {when:%d-%m-%Y %H:%M}")
    L.append(f"Scan:   {image.name} ({dpi:.0f} dpi{', ' + source if source else ''})")
    L.append(f"Midden: x {center[0]:.1f}, y {center[1]:.1f} px")
    L.append("")
    if not readings:
        L.append("Er is geen tekst gevonden op de binnenring.")
        L.append("Kijk in ring-ontrold.png of de tekst zichtbaar is.")
    else:
        L.append("Tekst op de ring (van buiten naar binnen):")
        L.append("")
        for r in sure:
            L.append(f"  {r.text}")
        if unsure:
            L.append("")
            L.append("Onzeker gelezen:")
            L.append("")
            for r in unsure:
                L.append(f"  {r.text}")
        L.append("")
        L.append("Details (nummer = nummer in ring-gelezen.png; hoek met de klok mee vanaf 12 uur):")
        L.append("")
        for i, r in enumerate(readings, 1):
            L.append(f"  {i}. {r.text}")
            L.append(f"     straal {r.r_mm:.1f} mm, {r.a0:.0f}°–{(r.a0 + r.span) % 360:.0f}°, "
                     f"regelhoogte {r.height_mm:.1f} mm, zekerheid {r.score * 100:.0f}%, "
                     f"{r.orientation}, {r.polarity}")
            others = [t for t, s in r.alternatives if t != r.text][:3]
            if others:
                L.append("     andere lezingen: " + " | ".join(others))
    if warnings:
        L.append("")
        L.append("Let op:")
        for w in warnings:
            L.append(f"  - {w}")
    L.append("")
    L.append(f"(ringscan {__version__})")
    return "\r\n".join(L) + "\r\n"


def safe(name: str) -> str:
    bad = '<>:"/\\|?*'
    s = "".join("_" if c in bad or ord(c) < 32 else c for c in name).strip(" .")
    return s or "scan"
