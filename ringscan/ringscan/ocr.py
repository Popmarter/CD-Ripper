"""De ring lezen: ontrollen in smalle banden, tekst zoeken (PaddleOCR-detectie via RapidOCR),
elke gevonden regel lezen in alle standen (rechtop, op zijn kop, gespiegeld) en in beide
polariteiten (licht op donker en andersom), en de beste lezing per plek houden."""

from __future__ import annotations

import logging
import math
import re
from dataclasses import dataclass, field

import cv2
import numpy as np

from . import ring

log = logging.getLogger("ringscan")

# Banden van 3 mm, elke 1,5 mm een nieuwe: een tekstregel tot ~1,4 mm hoog staat zo altijd
# helemaal in minstens één band.
BAND_H = 3.0
BAND_STEP = 1.5
OUT_PPM = 40.0  # pixels per mm in de ontrolde band (letters ~0,8 mm → ~32 px hoog)
CHUNK_MM = 32.0  # breedte van een stuk voor de detectie, in mm booglengte
OVERLAP_MM = 8.0
SEAM_DEG = 20.0  # de band loopt 20° voorbij 360°, zodat niets op de naad wordt doorgeknipt

# Standen: hoe de tekst gegraveerd kan zijn, gezien zoals hij op de scan ligt.
ORIENTATIONS = {
    "rechtop": lambda a: a,  # met de klok mee, bovenkant naar buiten
    "op zijn kop": lambda a: a[::-1, ::-1],  # tegen de klok in, bovenkant naar binnen
    "gespiegeld": lambda a: a[:, ::-1],  # van de andere kant te lezen
    "gespiegeld, op zijn kop": lambda a: a[::-1, :],
}

_ALLOWED = re.compile(r"[^A-Za-z0-9 .,:;/\\\-+&#()'*@=_]")


@dataclass
class Reading:
    text: str
    score: float
    r_mm: float  # straal van het midden van de regel
    a0: float  # begin- en eindhoek (graden, met de klok mee vanaf 12 uur)
    a1: float
    orientation: str
    polarity: str
    height_mm: float
    alternatives: list[tuple[str, float]] = field(default_factory=list)

    @property
    def span(self) -> float:
        return (self.a1 - self.a0) % 360 or 360.0


class Reader:
    def __init__(self, progress=None):
        from rapidocr import RapidOCR  # laat het laden pas gebeuren als het nodig is

        self.engine = RapidOCR(params={
            "Global.log_level": "error",
            # De banden zijn laag en breed: niet opblazen tot 736 px hoog, maar op ware grootte.
            "Det.limit_type": "max",
            "Det.limit_side_len": 1600,
        })
        self.progress = progress or (lambda msg, frac: None)

    # -- losse stappen
    def detect(self, img: np.ndarray) -> list[tuple[np.ndarray, float]]:
        bgr = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
        r = self.engine(bgr, use_det=True, use_cls=False, use_rec=False)
        if r.boxes is None:
            return []
        return [(np.asarray(b, np.float32), float(s)) for b, s in zip(r.boxes, r.scores)]

    def recognize(self, img: np.ndarray) -> tuple[str, float]:
        h, w = img.shape
        pad = max(4, h // 6)
        img = cv2.copyMakeBorder(img, pad, pad, pad, pad, cv2.BORDER_REPLICATE)
        bgr = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
        r = self.engine(bgr, use_det=False, use_cls=False, use_rec=True)
        if not r.txts:
            return "", 0.0
        return str(r.txts[0]).strip(), float(r.scores[0])

    # -- de hele ring
    def read_ring(self, scan: ring.Scan, cx: float, cy: float, min_score: float = 0.6) -> list[Reading]:
        bands = []
        r1 = ring.RING_MAX
        while r1 - BAND_H >= ring.RING_MIN - 0.01:
            bands.append((r1 - BAND_H, r1))
            r1 -= BAND_STEP
        found: list[Reading] = []
        for i, (b0, b1) in enumerate(bands):
            self.progress(f"Band {i + 1} van {len(bands)} ({b0:.1f}–{b1:.1f} mm) lezen", i / len(bands))
            found += self._read_band(scan, cx, cy, b0, b1, min_score)
        self.progress("Lezingen samenvoegen", 1.0)
        return merge(found)

    def _read_band(self, scan, cx, cy, b0, b1, min_score) -> list[Reading]:
        ppm = min(OUT_PPM, scan.ppm)
        rc = (b0 + b1) / 2
        raw = ring.unwrap(scan, cx, cy, b0, b1, ppm, 0.0, 360.0 + SEAM_DEG, r_ref=rc)
        band = ring.enhance(raw)
        H, W = band.shape
        deg_per_px = (360.0 + SEAM_DEG) / W
        chunk = int(CHUNK_MM * ppm)
        step = int((CHUNK_MM - OVERLAP_MM) * ppm)
        out = []
        for polarity, img in (("licht op donker", band), ("donker op licht", 255 - band)):
            for x0 in range(0, max(1, W - int(OVERLAP_MM * ppm)), step):
                piece = img[:, x0:x0 + chunk]
                for box, dscore in self.detect(piece):
                    xs, ys = box[:, 0], box[:, 1]
                    bx0, bx1 = max(0, int(xs.min())), min(piece.shape[1], int(math.ceil(xs.max())))
                    by0, by1 = max(0, int(ys.min())), min(H, int(math.ceil(ys.max())))
                    bw, bh = bx1 - bx0, by1 - by0
                    if bw < bh * 1.2 or bh < 6:
                        continue  # staand of te klein: geen leesbare regel langs de ring
                    # Een regel die tegen de rand van de band ligt, staat in een andere band
                    # beter in beeld.
                    if (by0 <= 1 or by1 >= H - 1) and bh < H * 0.8:
                        continue
                    crop = band[by0:by1, x0 + bx0:x0 + bx1]
                    best = None
                    for oname, f in ORIENTATIONS.items():
                        for pname, c in (("licht op donker", crop), ("donker op licht", 255 - crop)):
                            text, score = self.recognize(np.ascontiguousarray(f(c)))
                            text = clean(text)
                            if not text:
                                continue
                            if best is None or rank(text, score) > rank(best[0], best[1]):
                                best = (text, score, oname, pname)
                    if best is None or best[1] < min_score:
                        continue
                    yc = (by0 + by1) / 2
                    out.append(Reading(
                        text=best[0], score=best[1],
                        r_mm=b1 - yc / ppm,
                        a0=((x0 + bx0) * deg_per_px) % 360,
                        a1=((x0 + bx1) * deg_per_px) % 360,
                        orientation=best[2], polarity=best[3],
                        height_mm=bh / ppm,
                    ))
        return out


def clean(text: str) -> str:
    text = _ALLOWED.sub("", text)
    text = re.sub(r"\s+", " ", text).strip(" .,:;")
    return text if any(c.isalnum() for c in text) else ""


def rank(text: str, score: float) -> float:
    """Zekerheid, met een klein voordeel voor langere lezingen (één teken is snel 'zeker')."""
    n = sum(c.isalnum() for c in text)
    return score * (1 - 0.5 / (n + 1))


def _overlap_deg(a: Reading, b: Reading) -> float:
    """Hoeveel graden de twee regels langs de ring overlappen."""
    def iv(r):
        return r.a0, r.a0 + r.span

    a0, a1 = iv(a)
    best = 0.0
    for shift in (-360.0, 0.0, 360.0):
        b0, b1 = iv(b)
        best = max(best, min(a1, b1 + shift) - max(a0, b0 + shift))
    return best


def merge(readings: list[Reading]) -> list[Reading]:
    """Dezelfde regel wordt in meerdere banden, stukken en polariteiten gevonden: per plek
    (overlap langs de ring en ongeveer dezelfde straal) blijft de beste lezing over."""
    readings = sorted(readings, key=lambda r: -rank(r.text, r.score))
    kept: list[Reading] = []
    for r in readings:
        dup = False
        for k in kept:
            if abs(k.r_mm - r.r_mm) < max(k.height_mm, r.height_mm) * 0.8 and \
                    _overlap_deg(k, r) > 0.4 * min(k.span, r.span):
                dup = True
                if r.orientation != k.orientation or r.text.replace(" ", "") in k.text.replace(" ", ""):
                    break
                # Zelfde tekens, maar met spaties waar de andere lezing ze miste: die nemen.
                if r.text.replace(" ", "") == k.text.replace(" ", ""):
                    if r.text.count(" ") > k.text.count(" ") and r.score >= k.score - 0.05:
                        k.text = r.text
                    break
                if r.text not in [t for t, _ in k.alternatives]:
                    k.alternatives.append((r.text, r.score))
                break
        if not dup:
            kept.append(r)
    # Van buiten naar binnen, en per straal met de klok mee.
    kept.sort(key=lambda r: (-round(r.r_mm * 2) / 2, r.a0))
    return kept
