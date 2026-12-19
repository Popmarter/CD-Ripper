"""Maakt een nagebootste scan van het midden van een cd, om de leesketen zonder scanner te
testen: gat, doorzichtige naaf, stapelring, spiegelband met zwak gegraveerde tekst op een
paar stralen, ruis en een iets verschoven middelpunt."""

from __future__ import annotations

import math
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

FONTS = ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "DejaVuSans.ttf", "arial.ttf"]


def _font(size: int):
    for f in FONTS:
        try:
            return ImageFont.truetype(f, size)
        except OSError:
            continue
    return ImageFont.load_default(size)


@dataclass
class RingText:
    text: str
    r_mm: float  # straal van het midden van de letters
    start_deg: float  # begin, met de klok mee vanaf 12 uur
    height_mm: float = 0.9
    inward: bool = False  # bovenkant van de letters naar het midden (tegen de klok in)
    mirrored: bool = False  # gespiegeld gegraveerd (van de andere kant te lezen)
    contrast: float = 22.0  # grijswaarde-verschil met de achtergrond


def _text_strip(t: RingText, ppm: float) -> np.ndarray:
    """Tekst als grijswaardenbeeld (1 = inkt), hoogte = letterhoogte."""
    size = max(8, int(round(t.height_mm * ppm * 1.35)))
    font = _font(size)
    x0, y0, x1, y1 = font.getbbox(t.text)
    img = Image.new("L", (x1 - x0 + 4, y1 - y0 + 4), 0)
    ImageDraw.Draw(img).text((2 - x0, 2 - y0), t.text, fill=255, font=font)
    a = np.asarray(img, np.float32) / 255.0
    if t.mirrored:
        a = a[:, ::-1]
    return a


def make_scan(texts: list[RingText], dpi: int = 1200, size_mm: float = 60.0,
              center_off_mm: tuple[float, float] = (0.7, -0.4), noise: float = 4.0,
              seed: int = 1) -> np.ndarray:
    ppm = dpi / 25.4
    n = int(round(size_mm * ppm))
    cx = n / 2 + center_off_mm[0] * ppm
    cy = n / 2 + center_off_mm[1] * ppm
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    dx, dy = xx - cx, yy - cy
    r = np.hypot(dx, dy) / ppm
    theta = np.degrees(np.arctan2(dx, -dy)) % 360.0  # met de klok mee vanaf 12 uur

    img = np.full((n, n), 228.0, np.float32)  # deksel
    img[r < 59] = 196.0  # doorzichtig plastic
    img[(r > 7.45) & (r < 7.65)] = 120.0  # rand van het gat
    img[(r > 16.4) & (r < 16.9)] = 150.0  # stapelring
    band = (r >= 17.0) & (r < 23.0)
    img[band] = 70.0  # spiegelband
    img[r >= 23.0] = 55.0  # datagebied
    img[(r > 22.9) & (r < 23.05)] = 90.0

    for t in texts:
        strip = _text_strip(t, ppm)
        h, w = strip.shape
        arc_deg = math.degrees((w / ppm) / t.r_mm)
        # Stralen en hoeken in de tekst-uitsnede: kolom loopt mee met de hoek, rij met de straal.
        rel = (theta - t.start_deg) % 360.0
        inside = (rel < arc_deg) & (np.abs(r - t.r_mm) < (h / ppm) / 2)
        col = rel / arc_deg * w
        row = ((t.r_mm - r) / (h / ppm) + 0.5) * h  # bovenkant (rij 0) = buiten
        if t.inward:
            col = w - col
            row = h - row
        mx = np.where(inside, col, -1).astype(np.float32)
        my = np.where(inside, row, -1).astype(np.float32)
        ink = cv2.remap(strip, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        img += ink * t.contrast

    img = cv2.GaussianBlur(img, (0, 0), 0.6 * ppm / 47.2)
    rng = np.random.default_rng(seed)
    img += rng.normal(0, noise, img.shape).astype(np.float32)
    return np.clip(img, 0, 255).astype(np.uint8)


DEFAULT_TEXTS = [
    RingText("CDEPC 463390 2 B9", 20.6, 15),
    RingText("MASTERED BY DADC AUSTRIA", 18.4, 160, height_mm=0.7),
    RingText("IFPI L041", 21.8, 250, height_mm=0.8, contrast=16),
    RingText("IFPI 9452", 12.5, 40, height_mm=0.8, mirrored=True, contrast=-30),
    RingText("01 SONOPRESS", 19.5, 300, height_mm=0.8, inward=True),
]


if __name__ == "__main__":
    import sys

    out = sys.argv[1] if len(sys.argv) > 1 else "synth.png"
    dpi = int(sys.argv[2]) if len(sys.argv) > 2 else 1200
    a = make_scan(DEFAULT_TEXTS, dpi=dpi)
    Image.fromarray(a).save(out, dpi=(dpi, dpi))
    print(out, a.shape)
