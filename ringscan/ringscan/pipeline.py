"""Van scan tot tekstbestand: midden vinden, ring ontrollen en lezen, resultaat wegschrijven."""

from __future__ import annotations

import datetime as _dt
import shutil
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from . import __version__, ring
from .ocr import Reader, Reading

SURE = 0.80  # vanaf deze zekerheid telt een lezing als zeker


@dataclass
class Analysis:
    """Wat er van één scan gelezen is, plus een kleine kopie van het midden (voor de plaatjes
    en om een tweede scan ertegen uit te lijnen)."""
    n: int
    image: Path
    source: str
    dpi: float
    center: tuple[float, float]  # in pixels van de originele scan
    thumb: tuple[ring.Scan, float, float]
    readings: list[Reading]
    warnings: list[str]


@dataclass
class Line:
    """Eén regel op de ring, na het samenvoegen van één of twee scans. Hoeken in die van scan 1."""
    text: str
    score: float
    r_mm: float
    a0: float
    span: float
    height_mm: float
    orientation: str
    polarity: str
    status: str  # "" (één scan), "bevestigd", "verschilt", "alleen op scan N"
    sources: list[tuple[int, str, float]] = field(default_factory=list)  # (scan, tekst, zekerheid)
    alternatives: list[tuple[str, float]] = field(default_factory=list)


@dataclass
class Result:
    folder: Path
    txt: Path
    lines: list[Line]
    text: str
    warnings: list[str]
    scans: list[Analysis]
    rotation: float | None = None


def dpi_from_size(path: Path, size_mm: float) -> float | None:
    """De echte resolutie van een NAPS2-scan uit zijn breedte in pixels (de scanner kan een
    andere resolutie geven dan gevraagd)."""
    with Image.open(path) as im:
        w = im.size[0]
    return w / (size_mm / 25.4) if w else None


def make_folder(out_dir: Path, name: str) -> Path:
    folder = out_dir / (safe(name) if name.strip() else _dt.datetime.now().strftime("%Y-%m-%d %H%M%S"))
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _suffix(n: int) -> str:
    return "" if n == 1 else f"-{n}"


def analyse(image: Path, folder: Path, n: int = 1, *, dpi: float | None = None, source: str = "",
            copy_scan: bool = True, progress=None, reader: Reader | None = None) -> Analysis:
    """Leest één scan en bewaart scan[-n], ring-ontrold[-n].png en ring-gelezen[-n].png."""
    progress = progress or (lambda msg, frac: None)
    warnings: list[str] = []
    progress(f"Scan {n}: laden en het midden van de cd zoeken", 0.0)
    scan, (ox, oy) = ring.load_hub(image, dpi)
    cx, cy = ring.find_center(scan)
    h, w = scan.gray.shape
    m = ring.RING_MAX * scan.ppm
    if cx < m or cy < m or cx > w - m or cy > h - m:
        warnings.append(f"Scan {n}: de binnenring valt deels buiten de scan. Leg de cd in de hoek van de "
                        "glasplaat waar het scangebied begint, tegen beide randen.")
    if scan.dpi < 1100:
        warnings.append(f"Scan {n} is {scan.dpi:.0f} dpi; voor de fijne gravures is 4800 dpi het best.")
    blk = ring.jpeg_blockiness(scan.gray[int(cy - 15 * scan.ppm):int(cy + 15 * scan.ppm),
                                         int(cx - 15 * scan.ppm):int(cx + 15 * scan.ppm)])
    if blk > 1.25:
        warnings.append(f"Scan {n} lijkt als JPEG opgeslagen (blokjes van 8×8). Zet in NAPS2 bij het "
                        "profiel 'Maximale kwaliteit' aan en scan opnieuw.")

    shown = image
    if copy_scan:
        shown = folder / (f"scan{_suffix(n)}" + image.suffix.lower())
        if image.resolve() != shown.resolve():
            with Image.open(image) as im:
                has_dpi = bool(im.info.get("dpi"))
                if not has_dpi and shown.suffix in (".png", ".tif", ".tiff"):
                    # Resolutie erin zetten, zodat de scan later opnieuw te lezen is.
                    im.save(shown, dpi=(scan.dpi, scan.dpi))
            if not shown.exists():
                shutil.copy2(image, shown)

    progress(f"Scan {n}: ring ontrollen", 0.05)
    cv2.imwrite(str(folder / f"ring-ontrold{_suffix(n)}.png"), ring.overview(scan, cx, cy))

    reader = reader or Reader()
    reader.progress = lambda msg, frac: progress(f"Scan {n}: {msg[0].lower()}{msg[1:]}", 0.08 + 0.9 * frac)
    readings = reader.read_ring(scan, cx, cy, min_score=0.5)
    thumb = ring.thumbnail(scan, cx, cy)
    cv2.imwrite(str(folder / f"ring-gelezen{_suffix(n)}.png"), ring.annotate(*thumb, readings))
    return Analysis(n, shown, source, scan.dpi, (ox + cx, oy + cy), thumb, readings, warnings)


def _as_line(r: Reading, n: int, shift: float = 0.0, status: str = "") -> Line:
    return Line(r.text, r.score, r.r_mm, (r.a0 + shift) % 360, r.span, r.height_mm, r.orientation,
                r.polarity, status, [(n, r.text, r.score)], list(r.alternatives))


def _norm(t: str) -> str:
    return t.replace(" ", "").upper()


def _overlap(a0, sa, b0, sb) -> float:
    best = 0.0
    for sh in (-360.0, 0.0, 360.0):
        best = max(best, min(a0 + sa, b0 + sb + sh) - max(a0, b0 + sh))
    return best


_FORWARD = {"rechtop": True, "gespiegeld, op zijn kop": True, "op zijn kop": False, "gespiegeld": False}


def _span_union(items: list[tuple[float, float]]) -> tuple[float, float]:
    """(begin, lengte) in graden van een paar stukken die dicht bij elkaar liggen."""
    ref = items[0][0]
    lo = min(((a - ref + 180) % 360) - 180 for a, _ in items)
    hi = max(((a - ref + 180) % 360) - 180 + s for a, s in items)
    return (ref + lo) % 360, hi - lo


def _join(lines: list[Line]) -> tuple[str, float]:
    """Stukken van één regel in leesvolgorde aan elkaar; zekerheid = die van het zwakste stuk."""
    if not lines:
        return "", 0.0
    ref = lines[0].a0
    fwd = _FORWARD.get(lines[0].orientation, True)
    order = sorted(lines, key=lambda ln: ((ln.a0 - ref + 180) % 360) - 180, reverse=not fwd)
    return " ".join(ln.text for ln in order), min(ln.score for ln in lines)


def combine(first: Analysis, second: Analysis, shift: float) -> list[Line]:
    """Legt de regels van twee scans van dezelfde cd naast elkaar (scan 2 eerst teruggedraaid).
    Regels die elkaar raken (zelfde straal, zelfde stand, overlap langs de ring) vormen een
    groep; zo telt het ook als de ene scan een regel in stukken las en de andere in één keer.
    Zelfde tekst op beide: bevestigd, met een grotere zekerheid. De ene een stuk van de andere:
    de langere geldt. Verschillend, maar op één scan duidelijk zeker en op de andere niet: de
    zekere (verbeterd). Allebei zeker en toch verschillend: de zekerste, met de andere ernaast,
    en nooit 'zeker'.
    Alleen op één scan: die lezing zoals hij is."""
    A = [_as_line(r, 1) for r in first.readings]
    B = [_as_line(r, 2, shift) for r in second.readings]
    allx = A + B
    n = len(allx)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(A)):
        for j in range(len(A), n):
            a, b = allx[i], allx[j]
            if a.orientation != b.orientation:
                continue
            if abs(a.r_mm - b.r_mm) > 0.8 * max(a.height_mm, b.height_mm):
                continue
            if _overlap(a.a0, a.span, b.a0, b.span) > 0.3 * min(a.span, b.span):
                parent[find(i)] = find(j)
    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)

    out = []
    for idx in groups.values():
        g1 = [allx[i] for i in idx if i < len(A)]
        g2 = [allx[i] for i in idx if i >= len(A)]
        base = (g1 or g2)[0]
        a0, span = _span_union([(x.a0, x.span) for x in g1 + g2])
        ln = Line("", 0.0, sum(x.r_mm for x in g1 + g2) / len(g1 + g2), a0, span,
                  max(x.height_mm for x in g1 + g2), base.orientation, base.polarity, "")
        t1, s1 = _join(g1)
        t2, s2 = _join(g2)
        ln.sources = ([(1, t1, s1)] if g1 else []) + ([(2, t2, s2)] if g2 else [])
        n1, n2 = _norm(t1), _norm(t2)
        if not g2 or not g1:
            ln.text, ln.score = (t1, s1) if g1 else (t2, s2)
            ln.status = "alleen op scan 1" if g1 else "alleen op scan 2"
            ln.alternatives = [a for x in g1 + g2 for a in x.alternatives]
        elif n1 == n2:
            ln.status = "bevestigd"
            ln.score = 1 - (1 - s1) * (1 - s2)
            # De lezing met de meeste spaties (die met de witruimte) houden.
            ln.text = t2 if t2.count(" ") > t1.count(" ") else t1
        elif n1 in n2 or n2 in n1:
            ln.status = "bevestigd (deels)"
            ln.text, ln.score = (t2, s2) if len(n2) > len(n1) else (t1, s1)
        elif max(s1, s2) >= SURE and min(s1, s2) < max(s1, s2) - 0.1:
            # Op de ene scan duidelijk leesbaar, op de andere niet: de duidelijke geldt.
            better = 2 if s2 > s1 else 1
            ln.status = f"verbeterd door scan {better}"
            ln.text, ln.score = (t2, s2) if better == 2 else (t1, s1)
            ln.alternatives = [(t1, s1)] if better == 2 else [(t2, s2)]
        else:
            ln.status = "verschilt"
            if s2 > s1:
                ln.text, ln.score, ln.alternatives = t2, s2, [(t1, s1)]
            else:
                ln.text, ln.score, ln.alternatives = t1, s1, [(t2, s2)]
            ln.score = min(ln.score, SURE - 0.01)
        out.append(ln)
    out.sort(key=lambda r: (-round(r.r_mm * 2) / 2, r.a0))
    return out


def finish(folder: Path, scans: list[Analysis], progress=None) -> Result:
    """Voegt de scans samen (één of twee) en schrijft binnenring.txt."""
    progress = progress or (lambda msg, frac: None)
    warnings = [w for a in scans for w in a.warnings]
    shift = None
    if len(scans) == 1:
        lines = [_as_line(r, 1) for r in scans[0].readings]
    else:
        progress("Scan 2 uitlijnen op scan 1", 0.98)
        shift, quality = ring.rotation_between(scans[0].thumb, scans[1].thumb)
        lines = combine(scans[0], scans[1], shift)
        matched = sum(1 for ln in lines if ln.status.startswith(("bevestigd", "verschilt")))
        if quality < 3.5 and not matched:
            warnings.append("Scan 1 en 2 lijken niet op elkaar en hebben geen regel gemeen. Is het wel "
                            "dezelfde cd, met dezelfde kant naar beneden?")
        cv2.imwrite(str(folder / "ring-gelezen.png"), ring.annotate(*scans[0].thumb, lines))
    text = report(lines, scans=scans, shift=shift, when=_dt.datetime.now(), warnings=warnings)
    txt = folder / "binnenring.txt"
    txt.write_text(text, encoding="utf-8-sig")  # met BOM: Kladblok toont é en – goed
    progress("Klaar", 1.0)
    return Result(folder, txt, lines, text, warnings, scans, shift)


def process(image: Path, out_dir: Path, *, dpi: float | None = None, name: str = "",
            source: str = "", copy_scan: bool = True, progress=None, reader: Reader | None = None) -> Result:
    """Eén scan van begin tot eind (map maken, lezen, binnenring.txt)."""
    folder = make_folder(out_dir, name)
    a = analyse(image, folder, 1, dpi=dpi, source=source, copy_scan=copy_scan, progress=progress, reader=reader)
    return finish(folder, [a], progress)


def add_scan(first: Result, image: Path, *, dpi: float | None = None, source: str = "",
             progress=None, reader: Reader | None = None) -> Result:
    """Een tweede scan van dezelfde cd erbij: lezen, uitlijnen op scan 1, samenvoegen en
    binnenring.txt opnieuw schrijven (in dezelfde map)."""
    a = analyse(image, first.folder, 2, dpi=dpi, source=source, progress=progress, reader=reader)
    return finish(first.folder, [first.scans[0], a], progress)


def report(lines: list[Line], *, scans: list[Analysis], shift: float | None, when: _dt.datetime,
           warnings: list[str]) -> str:
    sure = [r for r in lines if r.score >= SURE]
    unsure = [r for r in lines if r.score < SURE]
    two = len(scans) > 1
    L = []
    L.append("CD-binnenring")
    L.append("=" * 13)
    L.append(f"Datum:  {when:%d-%m-%Y %H:%M}")
    for a in scans:
        lab = f"Scan {a.n}:" if two else "Scan:  "
        L.append(f"{lab} {a.image.name} ({a.dpi:.0f} dpi{', ' + a.source if a.source else ''}), "
                 f"midden x {a.center[0]:.0f}, y {a.center[1]:.0f} px")
    if two and shift is not None:
        d = ((shift + 180) % 360) - 180
        L.append(f"De cd lag op scan 2 {abs(d):.1f}° {'tegen de klok in' if d > 0 else 'met de klok mee'} "
                 "gedraaid; hoeken hieronder zijn die van scan 1.")
    L.append("")
    if not lines:
        L.append("Er is geen tekst gevonden op de binnenring.")
        L.append("Kijk in ring-ontrold.png of de tekst zichtbaar is.")
    else:
        L.append("Tekst op de ring (van buiten naar binnen):")
        L.append("")
        for r in sure:
            L.append(f"  {r.text}" + (f"   [{r.status}]" if two and r.status else ""))
        if unsure:
            L.append("")
            L.append("Onzeker gelezen:")
            L.append("")
            for r in unsure:
                L.append(f"  {r.text}" + (f"   [{r.status}]" if two and r.status else ""))
        L.append("")
        L.append("Details (nummer = nummer in ring-gelezen.png; hoek met de klok mee vanaf 12 uur):")
        L.append("")
        for i, r in enumerate(lines, 1):
            L.append(f"  {i}. {r.text}")
            L.append(f"     straal {r.r_mm:.1f} mm, {r.a0:.0f}°–{(r.a0 + r.span) % 360:.0f}°, "
                     f"regelhoogte {r.height_mm:.1f} mm, zekerheid {r.score * 100:.0f}%, "
                     f"{r.orientation}, {r.polarity}")
            if two:
                per = "; ".join(f"scan {n}: {t} ({s * 100:.0f}%)" for n, t, s in r.sources)
                L.append(f"     {r.status}: {per}")
            others = [t for t, s in r.alternatives if t != r.text and _norm(t) != _norm(r.text)][:3]
            if others and not two:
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
