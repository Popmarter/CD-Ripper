"""Van scan tot tekstbestand: midden vinden, ring ontrollen en lezen, resultaat wegschrijven."""

from __future__ import annotations

import datetime as _dt
import json
import os
import time
import re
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
    n: int  # 1 = eerste scan, 2 = tweede scan van dezelfde cd
    image: Path
    source: str
    dpi: float
    center: tuple[float, float]  # in pixels van de originele scan
    thumb: tuple[ring.Scan, float, float]
    readings: list[Reading]
    warnings: list[str]
    num: int = 1  # doorlopend nummer van de scan in de map (scan-<num>.png)
    seconds: float = 0.0  # hoe lang het lezen duurde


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
    image: Path | None = None  # ring-gelezen-<nummer>.png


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


_NUM = re.compile(r"^scan(?:-(\d+))?\.[A-Za-z0-9]+$")


def next_number(folder: Path) -> int:
    """Het volgende vrije scannummer in de map: scans worden nooit overschreven, de nummering
    loopt door (scan-1, scan-2, …; een oud 'scan.png' telt als 1)."""
    used = [0]
    for f in folder.iterdir() if folder.is_dir() else []:
        m = _NUM.match(f.name)
        if m:
            used.append(int(m.group(1) or 1))
    return max(used) + 1


def analyse(image: Path, folder: Path, n: int = 1, *, dpi: float | None = None, source: str = "",
            copy_scan: bool = True, move_scan: bool = False, progress=None,
            reader: Reader | None = None, ocr: bool = True) -> Analysis:
    """Leest één scan (met ocr=False alleen ontrollen, niet lezen) en bewaart scan-<nr>, ring-ontrold-<nr>.png, ring-strook-<nr>.png en ring-gelezen-<nr>.png, met
    het eerstvolgende vrije nummer in de map."""
    progress = progress or (lambda msg, frac: None)
    num = next_number(folder)
    t0 = time.monotonic()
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
        shown = folder / (f"scan-{num}" + image.suffix.lower())
        if move_scan and image.resolve() != shown.resolve():
            # Verplaatsen in plaats van kopiëren: een scan van 4800 dpi opnieuw wegschrijven
            # kost seconden. De resolutie staat in binnenring-<nr>.txt.
            os.replace(image, shown)
        elif image.resolve() != shown.resolve():
            # Altijd deze scan wegschrijven (tot 0.1.4 bleef een oude scan.png staan als die er
            # al was; met de doorlopende nummering bestaat scan-<nr> nooit vooraf).
            saved = False
            with Image.open(image) as im:
                has_dpi = bool(im.info.get("dpi"))
                if not has_dpi and shown.suffix in (".png", ".tif", ".tiff"):
                    # Resolutie erin zetten, zodat de scan later opnieuw te lezen is.
                    im.save(shown, dpi=(scan.dpi, scan.dpi), compress_level=1)
                    saved = True
            if not saved:
                shutil.copy2(image, shown)

    progress(f"Scan {n}: ring ontrollen", 0.05)
    ov = ring.overview(scan, cx, cy)
    cv2.imwrite(str(folder / f"ring-ontrold-{num}.png"), ov)
    # Dezelfde vier kwarten naast elkaar: één strook van 0° tot 360°, vanaf 12 uur.
    from .review import strip_from_overview
    strip, _ = strip_from_overview(Image.fromarray(ov), wrap_deg=0)
    strip.save(folder / f"ring-strook-{num}.png")

    thumb = ring.thumbnail(scan, cx, cy)
    if not ocr:
        progress(f"Scan {n}: klaar", 1.0)
        return Analysis(n, shown, source, scan.dpi, (ox + cx, oy + cy), thumb, [], warnings, num,
                        time.monotonic() - t0)
    reader = reader or Reader()
    reader.progress = lambda msg, frac: progress(f"Scan {n}: {msg[0].lower()}{msg[1:]}", 0.08 + 0.9 * frac)
    readings = reader.read_ring(scan, cx, cy, min_score=0.5)
    cv2.imwrite(str(folder / f"ring-gelezen-{num}.png"), ring.annotate(*thumb, readings))
    return Analysis(n, shown, source, scan.dpi, (ox + cx, oy + cy), thumb, readings, warnings, num,
                    time.monotonic() - t0)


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
    """Voegt de scans samen (één of twee) en schrijft binnenring-<nr>.txt (bij twee scans
    binnenring-<nr1>+<nr2>.txt, met ring-gelezen-<nr1>+<nr2>.png)."""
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
    tag = "+".join(str(a.num) for a in scans)
    img = folder / f"ring-gelezen-{tag}.png"
    if len(scans) > 1:
        cv2.imwrite(str(img), ring.annotate(*scans[0].thumb, lines))
    text = report(lines, scans=scans, shift=shift, when=_dt.datetime.now(), warnings=warnings,
                  image_name=img.name)
    txt = folder / f"binnenring-{tag}.txt"
    txt.write_text(text, encoding="utf-8-sig")  # met BOM: Kladblok toont é en – goed
    write_json(folder / f"binnenring-{tag}.json", lines, scans, shift, warnings)
    progress("Klaar", 1.0)
    return Result(folder, txt, lines, text, warnings, scans, shift, img)


def write_json(path: Path, lines: list[Line], scans: list[Analysis], shift: float | None,
               warnings: list[str]) -> None:
    """Wat de OCR las, voor het nakijkscherm (en later om in te zoeken). Hoeken zijn die van de
    eerste scan; ring-ontrold is het plaatje waarin de regels liggen."""
    data = {
        "versie": 1,
        "datum": _dt.datetime.now().isoformat(timespec="seconds"),
        "scans": [{"bestand": a.image.name, "dpi": round(float(a.dpi)), "nummer": a.num} for a in scans],
        "ring_ontrold": f"ring-ontrold-{scans[0].num}.png",
        "draaiing_scan_2": None if shift is None else round(float(shift), 2),
        "waarschuwingen": warnings,
        "regels": [{
            "tekst": ln.text, "zekerheid": round(float(ln.score), 3), "status": ln.status,
            "straal_mm": round(float(ln.r_mm), 2), "hoek_begin": round(float(ln.a0), 1), "hoek_lengte": round(float(ln.span), 1),
            "regelhoogte_mm": round(float(ln.height_mm), 2), "stand": ln.orientation,
            "per_scan": [{"scan": n, "tekst": t, "zekerheid": round(float(sc), 3)} for n, t, sc in ln.sources],
            "andere_lezingen": [t for t, _ in ln.alternatives][:5],
        } for ln in lines],
    }
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def process(image: Path, out_dir: Path, *, dpi: float | None = None, name: str = "",
            source: str = "", copy_scan: bool = True, move_scan: bool = False, progress=None,
            reader: Reader | None = None, folder: Path | None = None) -> Result:
    """Eén scan van begin tot eind (map maken, lezen, binnenring.txt). Met `folder` (een
    sessiemap) komt alles direct in die map."""
    folder = Path(folder) if folder else make_folder(out_dir, name)
    folder.mkdir(parents=True, exist_ok=True)
    a = analyse(image, folder, 1, dpi=dpi, source=source, copy_scan=copy_scan, move_scan=move_scan,
                progress=progress, reader=reader)
    return finish(folder, [a], progress)


def add_scan(first: Result, image: Path, *, dpi: float | None = None, source: str = "",
             move_scan: bool = False, progress=None, reader: Reader | None = None) -> Result:
    """Een tweede scan van dezelfde cd erbij: lezen, uitlijnen op scan 1, samenvoegen en
    binnenring.txt opnieuw schrijven (in dezelfde map)."""
    a = analyse(image, first.folder, 2, dpi=dpi, source=source, move_scan=move_scan, progress=progress,
                reader=reader)
    return finish(first.folder, [first.scans[0], a], progress)


def report(lines: list[Line], *, scans: list[Analysis], shift: float | None, when: _dt.datetime,
           warnings: list[str], image_name: str = "ring-gelezen.png") -> str:
    sure = [r for r in lines if r.score >= SURE]
    unsure = [r for r in lines if r.score < SURE]
    two = len(scans) > 1
    L = []
    L.append("CD-Matrix Scanner")
    L.append("=" * 13)
    L.append(f"Datum:  {when:%d-%m-%Y %H:%M}")
    for a in scans:
        lab = f"Scan {a.n}:" if two else "Scan:  "
        L.append(f"{lab} {a.image.name} ({a.dpi:.0f} dpi{', ' + a.source if a.source else ''}), "
                 f"midden x {a.center[0]:.0f}, y {a.center[1]:.0f} px, lezen {a.seconds:.0f} s")
    if two and shift is not None:
        d = ((shift + 180) % 360) - 180
        L.append(f"De cd lag op scan 2 {abs(d):.1f}° {'tegen de klok in' if d > 0 else 'met de klok mee'} "
                 "gedraaid; hoeken hieronder zijn die van scan 1.")
    L.append("")
    if not lines:
        L.append("Er is geen tekst gevonden op de binnenring.")
        L.append(f"Kijk in ring-ontrold-{scans[0].num}.png of de tekst zichtbaar is.")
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
        L.append(f"Details (nummer = nummer in {image_name}; hoek met de klok mee vanaf 12 uur):")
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


def unroll(image: Path, folder: Path, *, dpi: float | None = None, source: str = "",
           move_scan: bool = False, progress=None) -> Analysis:
    """Alleen bewaren en ontrollen (zonder OCR): scan-N, ring-ontrold-N.png en ring-strook-N.png."""
    folder = Path(folder)
    n = next_number(folder)
    return analyse(image, folder, n, dpi=dpi, source=source, move_scan=move_scan, progress=progress, ocr=False)
