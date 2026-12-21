"""Nakijken (de gegevens; het scherm staat in gui.py): de ring als één strook, de velden met
wat de OCR las, en opslaan van de gecontroleerde tekst. Opslaan geeft binnenring-<nr>-gecontroleerd.txt en .json.

Opgeslagen formaat (.json, UTF-8), bedoeld als invoer voor het zoeken op Discogs:

    {
      "versie": 1,
      "datum": "2026-12-20T09:30:00",
      "bron": "binnenring-1.json",          # de OCR-uitslag waar dit op gebaseerd is
      "scans": [{"bestand": "scan-1.png", "dpi": 4800, "nummer": 1}],
      "velden": [
        {
          "soort": "Matrix / Runout",        # of Mastering SID Code, Mould SID Code, Other
          "tekst": "827 709-2 01 >",         # na controle (dit is de feitelijke tekst)
          "ocr_tekst": "827 705-2 01 2",     # wat de OCR las ("" bij een toegevoegd veld)
          "ocr_zekerheid": 0.89,
          "gewijzigd": true,                 # tekst wijkt af van de OCR
          "toegevoegd": false,               # met 'Veld toevoegen' erbij gezet
          "straal_mm": 19.4, "hoek_begin": 47.0, "hoek_lengte": 60.0   # plek op de ring
        }
      ]
    }

De soorten zijn de namen van de identifiers op Discogs."""

from __future__ import annotations

import datetime as _dt
import json
import math
import re
from pathlib import Path

from PIL import Image

from . import ring

KINDS = ["Matrix / Runout", "Mastering SID Code", "Mould SID Code", "Pressing Plant ID", "Other"]
# Wat er in de keuzelijst staat: de soort met een voorbeeld, en een korte uitleg onder het veld.
KIND_LABELS = {
    "Matrix / Runout": "Matrix / Runout – nummer in de spiegelende rand, bijv. 827 709-2 01",
    "Mastering SID Code": "Mastering SID Code – IFPI L…, in de spiegelende rand bij de matrix",
    "Mould SID Code": "Mould SID Code – IFPI zonder L, in het doorzichtige plastic",
    "Pressing Plant ID": "Pressing Plant ID – code van de perserij",
    "Other": "Other – overige tekst",
}
KIND_HELP = {
    "Matrix / Runout": "Het matrixnummer en andere tekst in de spiegelende rand, zoals 'MADE IN GERMANY BY PMDC'.",
    "Mastering SID Code": "IFPI, een L en 3-4 tekens (bijv. IFPI L134). Staat meestal in de spiegelende rand, "
                          "vlak bij het matrixnummer. Alleen 'L134' tikken mag.",
    "Mould SID Code": "IFPI en 4-5 tekens zonder L (bijv. IFPI 0164). Staat in het doorzichtige plastic rond "
                      "het gat, vaak heel vaag. Alleen '0164' tikken mag.",
    "Pressing Plant ID": "Code van de perserij, los van de matrix (staat niet op elke cd).",
    "Other": "Tekst die nergens anders bij hoort.",
}
LABEL_KIND = {v: k for k, v in KIND_LABELS.items()}
STRIP_WRAP = 20  # graden die na 360° nog eens getoond worden, zodat tekst over 12 uur heel blijft
SURE = 0.80
GREEN, ORANGE, WHITE = "#cfeccf", "#ffd9a8", "#ffffff"


def guess_kind(text: str) -> str:
    t = text.upper().replace(" ", "")
    if t.startswith("IFPIL"):
        return "Mastering SID Code"
    if t.startswith("IFPI"):
        return "Mould SID Code"
    return "Matrix / Runout"


def normalize(kind: str, text: str) -> str:
    """SID-codes in de vorm van Discogs: 'IFPI L134' / 'IFPI 0164'. IFPI hoeft niet getikt te
    worden; 'ifpi', 'ipfi' of 'IFPI0164' worden rechtgezet."""
    t = " ".join(text.split())
    if kind not in ("Mastering SID Code", "Mould SID Code") or not t:
        return t
    t = t.upper()
    t = re.sub(r"^(?:IFPI|IPFI|IFIP|IFP|IPF)\s*", "", t)
    if kind == "Mastering SID Code":
        t = re.sub(r"^L\s*", "", t)
        return f"IFPI L{t}"
    return f"IFPI {t}"


def load_fields(data: dict) -> list[dict]:
    return [{
        "soort": guess_kind(r["tekst"]), "tekst": r["tekst"], "ocr_tekst": r["tekst"],
        "ocr_zekerheid": r.get("zekerheid", 0.0), "status": r.get("status", ""),
        "straal_mm": r.get("straal_mm"), "hoek_begin": r.get("hoek_begin"), "hoek_lengte": r.get("hoek_lengte"),
        "regelhoogte_mm": r.get("regelhoogte_mm", 1.5), "toegevoegd": False,
        "stand": r.get("stand", "rechtop"),
    } for r in data.get("regels", [])]


def save(json_path: Path, data: dict, fields: list[dict]) -> tuple[Path, Path]:
    """Schrijft binnenring-<nr>-gecontroleerd.json en .txt naast de OCR-uitslag."""
    stem = json_path.stem + "-gecontroleerd"
    out = []
    for f in fields:
        if not f["tekst"].strip():
            continue
        out.append({
            "soort": f["soort"], "tekst": normalize(f["soort"], f["tekst"]), "ocr_tekst": f["ocr_tekst"],
            "ocr_zekerheid": f["ocr_zekerheid"],
            "gewijzigd": normalize(f["soort"], f["tekst"]) != f["ocr_tekst"], "toegevoegd": f["toegevoegd"],
            "straal_mm": f["straal_mm"], "hoek_begin": f["hoek_begin"], "hoek_lengte": f["hoek_lengte"],
            "regelhoogte_mm": f.get("regelhoogte_mm"), "stand": f.get("stand", "rechtop"),
            "gecontroleerd": bool(f.get("gecontroleerd")),
        })
    doc = {"versie": 1, "datum": _dt.datetime.now().isoformat(timespec="seconds"),
           "bron": json_path.name, "scans": data.get("scans", []), "velden": out}
    jp = json_path.with_name(stem + ".json")
    jp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    L = ["CD-Matrix Scanner (gecontroleerd)", "=" * 32,
         f"Datum: {_dt.datetime.now():%d-%m-%Y %H:%M}",
         "Scans: " + ", ".join(s["bestand"] for s in data.get("scans", [])), ""]
    # Dezelfde lijst als op Discogs, in vaste volgorde; een soort zonder waarde blijft leeg.
    w = max(len(k) for k in KINDS) + 1
    for k in KINDS:
        vals = [f["tekst"] + ("" if f["gecontroleerd"] else "   (niet gecontroleerd)")
                for f in out if (f["soort"] if f["soort"] in KINDS else "Other") == k]
        for v in vals or [""]:
            L.append(f"{(k + ':').ljust(w)} {v}".rstrip())
    tp = json_path.with_name(stem + ".txt")
    tp.write_text("\r\n".join(L) + "\r\n", encoding="utf-8-sig")
    return jp, tp


def strip_from_overview(img: Image.Image, wrap_deg: float = STRIP_WRAP) -> tuple[Image.Image, int]:
    """De vier kwarten van ring-ontrold-N.png (elk 100°: 5° overlap aan beide kanten) naast
    elkaar als één strook van 0° tot 360° + STRIP_WRAP°. Geeft de strook en de hoogte van een
    kwart (= de hoogte van de strook)."""
    H = (img.height - 3 * ring.OV_GAP) // 4
    Wq = img.width
    x0, x1 = round(Wq * 5 / 100), round(Wq * 95 / 100)
    parts = [img.crop((x0, k * (H + ring.OV_GAP), x1, k * (H + ring.OV_GAP) + H)) for k in range(4)]
    w90 = x1 - x0
    wrap = round(w90 * wrap_deg / 90)
    out = Image.new(img.mode, (4 * w90 + wrap, H))
    for k, p in enumerate(parts):
        out.paste(p, (k * w90, 0))
    if wrap:
        out.paste(parts[0].crop((0, 0, wrap, H)), (4 * w90, 0))
    return out, H


def strip_rects(width: int, height: int, quarter_width: int, r_mm: float, height_mm: float,
                a0: float, span: float) -> list[tuple[float, float, float, float]]:
    """Waar een regel in de strook staat (pixels), ook nog eens in het herhaalde stuk na 360°."""
    ppm = quarter_width / (math.radians(100) * ring.OV_REF)
    y0 = max(0.0, (ring.RING_MAX - r_mm - height_mm * 0.6) * ppm)
    y1 = min(float(height), (ring.RING_MAX - r_mm + height_mm * 0.6) * ppm)
    per_deg = (width) / (360 + STRIP_WRAP)
    out = []
    for sh in (-360, 0, 360):
        s0, s1 = a0 + sh, a0 + sh + span
        lo, hi = max(s0, 0.0), min(s1, 360.0 + STRIP_WRAP)
        if hi > lo:
            out.append((lo * per_deg, y0, hi * per_deg, y1))
    return out


def latest_json(folder: Path) -> Path | None:
    """De nieuwste OCR-uitslag in een map (niet de gecontroleerde)."""
    c = [p for p in folder.glob("binnenring-*.json") if not p.stem.endswith("gecontroleerd")]

    def key(p):
        nums = [int(x) for x in re.findall(r"\d+", p.stem)]
        return (max(nums) if nums else 0, len(nums), p.stat().st_mtime)

    return max(c, key=key) if c else None
