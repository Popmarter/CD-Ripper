"""Beeldbewerking voor de binnenring: beeld laden, het middelpunt van de cd vinden en de ring
'ontrollen' tot rechte stroken (straal verticaal, hoek horizontaal).

Hoeken lopen met de klok mee vanaf 12 uur, zoals je naar de scan kijkt. In een ontrolde strook
is de bovenkant de buitenrand: tekst die met de klok mee loopt met de bovenkant naar buiten
(de gewone manier) staat dan rechtop."""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

# Maten van een cd in mm (Red Book): gat Ø15, data vanaf Ø46. De gegraveerde tekst staat
# tussen de rand van het gat en het datagebied.
HOLE_R = 7.5
RING_MIN = 7.9
RING_MAX = 24.5

Image.MAX_IMAGE_PIXELS = None  # scans op 3200 dpi zijn groot


@dataclass
class Scan:
    gray: np.ndarray  # float32, 0..255
    dpi: float

    @property
    def ppm(self) -> float:
        return self.dpi / 25.4


def load(path: str | Path, dpi: float | None = None) -> Scan:
    """Laadt een scan als grijswaarden. De resolutie komt uit het bestand (PNG pHYs, TIFF,
    JPEG JFIF) of uit `dpi`."""
    with Image.open(path) as im:
        file_dpi = im.info.get("dpi")
        if dpi is None and file_dpi:
            dpi = float(file_dpi[0])
        a = _gray(im)
    if not dpi or dpi < 50:
        raise ValueError("De resolutie van de scan is onbekend; geef de dpi op.")
    return Scan(a, float(dpi))


def _gray(im: Image.Image) -> np.ndarray:
    if im.mode in ("I;16", "I;16B", "I;16L", "I"):
        a = np.asarray(im, np.float32)
        return a * (255.0 / max(1.0, float(a.max())))
    return np.asarray(im.convert("L"), np.float32)


def load_hub(path: str | Path, dpi: float | None = None, half_mm: float = RING_MAX + 3.0) -> tuple[Scan, tuple[int, int]]:
    """Voor grote scans (de hele hoek van de glasplaat op 2400+ dpi): zoekt het midden van de
    cd op een verkleinde kopie en laadt alleen het vierkant daaromheen. Geeft de uitsnede en
    waar die in de scan begint (x, y in pixels)."""
    with Image.open(path) as im:
        file_dpi = im.info.get("dpi")
        if dpi is None and file_dpi:
            dpi = float(file_dpi[0])
        if not dpi or dpi < 50:
            raise ValueError("De resolutie van de scan is onbekend; geef de dpi op.")
        ppm = dpi / 25.4
        W, H = im.size
        half = int(half_mm * ppm)
        if W <= 2 * half + 4 and H <= 2 * half + 4:
            return Scan(_gray(im), float(dpi)), (0, 0)
        f = max(1, int(ppm / 4))
        small = im.convert("L").reduce(f) if im.mode not in ("I;16", "I;16B", "I;16L", "I") else im.reduce(f)
        cs = find_center(Scan(_gray(small), dpi / f), coarse_only=True)
        cx, cy = cs[0] * f, cs[1] * f
        x0, y0 = int(max(0, cx - half)), int(max(0, cy - half))
        box = (x0, y0, int(min(W, cx + half)), int(min(H, cy + half)))
        return Scan(_gray(im.crop(box)), float(dpi)), (x0, y0)


# ---------------------------------------------------------------- middelpunt

def _resize(gray: np.ndarray, k: float) -> np.ndarray:
    if abs(k - 1) < 1e-6:
        return gray
    h, w = gray.shape
    return cv2.resize(gray, (max(1, round(w * k)), max(1, round(h * k))), interpolation=cv2.INTER_AREA)


def _radial_votes(g: np.ndarray, d_min: int, d_max: int, edge_frac: float = 0.08) -> np.ndarray:
    """Elke sterke rand stemt langs zijn gradiëntlijn op afstand d_min..d_max. Alle
    concentrische cirkels van een cd (gat, stapelring, spiegelband) stemmen op hetzelfde punt."""
    g = cv2.GaussianBlur(g, (0, 0), 1.0)
    gx = cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3)
    mag = np.hypot(gx, gy)
    thr = np.quantile(mag, 1 - edge_frac)
    ys, xs = np.nonzero(mag > max(thr, 1e-3))
    ux, uy = gx[ys, xs] / mag[ys, xs], gy[ys, xs] / mag[ys, xs]
    h, w = g.shape
    acc = np.zeros(h * w, np.float32)
    for s in (-1, 1):
        for d in range(d_min, d_max + 1):
            vx = np.rint(xs + s * ux * d).astype(np.int64)
            vy = np.rint(ys + s * uy * d).astype(np.int64)
            ok = (vx >= 0) & (vy >= 0) & (vx < w) & (vy < h)
            np.add.at(acc, vy[ok] * w + vx[ok], 1)
    return cv2.GaussianBlur(acc.reshape(h, w), (0, 0), 2.0)


def _profile_sharpness(g: np.ndarray, ppm: float, cx: float, cy: float) -> float:
    """Hoe scherp is het over de hele ronde gemiddelde straalprofiel? Alleen als (cx, cy) het
    echte middelpunt is, vallen de cirkelranden van alle hoeken op dezelfde straal."""
    radii = np.arange(5.0, RING_MAX + 1.0, 1.0 / ppm * 0.5)
    angs = np.linspace(0, 2 * math.pi, 360, endpoint=False)
    rr = radii[:, None] * ppm
    mx = (cx + rr * np.sin(angs)[None, :]).astype(np.float32)
    my = (cy - rr * np.cos(angs)[None, :]).astype(np.float32)
    pol = cv2.remap(g, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    prof = pol.mean(axis=1)
    return float(np.sum(np.diff(prof) ** 2))


def find_center(scan: Scan, hint: tuple[float, float] | None = None, coarse_only: bool = False) -> tuple[float, float]:
    """Middelpunt van de cd in pixels van de scan. Eerst grof (stemmen op ~4 px/mm), dan fijn
    door het straalprofiel zo scherp mogelijk te maken (tot op een paar honderdste mm)."""
    ppm = scan.ppm
    k = min(1.0, 4.0 / ppm)
    g = _resize(scan.gray, k)
    p = ppm * k
    if hint is None:
        acc = _radial_votes(g, int(6 * p), int(25 * p))
        # Niet te dicht bij de rand: daar kan geen middelpunt van een cd liggen.
        m = int(8 * p)
        acc[:m, :] = 0
        acc[-m:, :] = 0
        acc[:, :m] = 0
        acc[:, -m:] = 0
        y, x = np.unravel_index(int(np.argmax(acc)), acc.shape)
        cx, cy = x / k, y / k
        if coarse_only:
            return cx, cy
    else:
        cx, cy = hint

    # Fijn: op hooguit 12 px/mm, patroonzoektocht met steeds kleinere stappen.
    k2 = min(1.0, 12.0 / ppm)
    half = (RING_MAX + 2) * ppm
    x0, y0 = int(max(0, cx - half)), int(max(0, cy - half))
    crop = scan.gray[y0:int(cy + half), x0:int(cx + half)]
    g2 = cv2.GaussianBlur(_resize(crop, k2), (0, 0), 0.7)
    p2 = ppm * k2
    bx, by = (cx - x0) * k2, (cy - y0) * k2
    best = _profile_sharpness(g2, p2, bx, by)
    step = 1.0 * p2  # 1 mm
    while step > 0.01 * p2:
        moved = False
        for dx, dy in ((step, 0), (-step, 0), (0, step), (0, -step)):
            s = _profile_sharpness(g2, p2, bx + dx, by + dy)
            if s > best:
                best, bx, by, moved = s, bx + dx, by + dy, True
                break
        if not moved:
            step /= 2
    return x0 + bx / k2, y0 + by / k2


# ---------------------------------------------------------------- ontrollen

def unwrap(scan: Scan, cx: float, cy: float, r0: float, r1: float, out_ppm: float,
           a0_deg: float = 0.0, a1_deg: float = 360.0, r_ref: float | None = None) -> np.ndarray:
    """Ontrolt de ring r0..r1 mm (r1 > r0) van hoek a0 tot a1 (graden, met de klok mee vanaf
    12 uur). Rij 0 = r1 (buiten). De breedte is de booglengte op straal `r_ref` (standaard het
    midden), zodat letters daar hun echte verhouding houden."""
    if r_ref is None:
        r_ref = (r0 + r1) / 2
    ppm = scan.ppm
    H = max(2, round((r1 - r0) * out_ppm))
    W = max(2, round(math.radians(a1_deg - a0_deg) * r_ref * out_ppm))
    radii = r1 - (np.arange(H, dtype=np.float64) + 0.5) / out_ppm
    angs = np.radians(a0_deg + (np.arange(W, dtype=np.float64) + 0.5) / W * (a1_deg - a0_deg))
    rr = radii[:, None] * ppm
    mx = (cx + rr * np.sin(angs)[None, :]).astype(np.float32)
    my = (cy - rr * np.cos(angs)[None, :]).astype(np.float32)
    src = scan.gray
    # Bij sterk verkleinen eerst vervagen, anders ontstaat er ruis (aliasing).
    if out_ppm < ppm * 0.7:
        src = cv2.GaussianBlur(src, (0, 0), 0.4 * ppm / out_ppm)
    return cv2.remap(src, mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def enhance(strip: np.ndarray, ppm: float = 40.0) -> np.ndarray:
    """Maakt zwak gegraveerde tekst zichtbaar: het langzaam verlopende licht (spiegelband,
    regenboog, lichtval van de scanner) eraf, dan lokaal contrast (CLAHE). Geeft uint8."""
    h = strip.shape[0]
    # Vaste maat in mm (niet de hoogte van de strook): fijne letters naast een felle rand
    # (begin van het datagebied) mogen niet wegvallen in het verloop van die rand.
    bg = cv2.GaussianBlur(strip, (0, 0), sigmaX=max(3.0, 1.8 * ppm), sigmaY=max(2.0, 1.05 * ppm))
    d = strip - bg
    lo, hi = np.percentile(d, (0.5, 99.5))
    a = np.clip((d - lo) / max(1e-3, hi - lo) * 255, 0, 255).astype(np.uint8)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(1, max(1, strip.shape[1] // max(8, h * 2))))
    return clahe.apply(a)


# Indeling van ring-ontrold-N.png: vier kwarten onder elkaar, elk van 90k−5° tot 90k+95°
# (5° overlap aan beide kanten), buitenrand boven, breedte = booglengte op OV_REF mm.
OV_PPM = 60.0
OV_REF = RING_MAX * 0.8
OV_GAP = 6


def overview(scan: Scan, cx: float, cy: float, out_ppm: float = OV_PPM) -> np.ndarray:
    """De hele ring ontrold in vier kwarten onder elkaar (voor het nakijken met het oog)."""
    out_ppm = min(out_ppm, scan.ppm)
    rows = []
    for k in range(4):
        s = unwrap(scan, cx, cy, RING_MIN, RING_MAX, out_ppm, k * 90 - 5, k * 90 + 95, r_ref=OV_REF)
        rows.append(enhance(s, out_ppm))
        rows.append(np.full((OV_GAP, rows[-1].shape[1]), 255, np.uint8))
    return np.vstack(rows[:-1])


def overview_rects(width: int, r_mm: float, height_mm: float, a0: float, span: float):
    """Waar een regel (straal, hoogte, hoek, lengte) in ring-ontrold-N.png staat: rechthoeken
    (x0, y0, x1, y1) in pixels, één per kwart waar hij in valt. De schaal volgt uit de breedte
    van het plaatje, dus het werkt ook voor oudere plaatjes op 30 px/mm."""
    ppm = width / (math.radians(100) * OV_REF)
    H = round((RING_MAX - RING_MIN) * ppm)
    y0 = max(0.0, (RING_MAX - r_mm - height_mm * 0.6) * ppm)
    y1 = min(float(H), (RING_MAX - r_mm + height_mm * 0.6) * ppm)
    out = []
    for k in range(4):
        q0 = k * 90 - 5
        for sh in (-360, 0, 360):
            s0, s1 = a0 + sh, a0 + sh + span
            lo, hi = max(s0, q0), min(s1, q0 + 100)
            if hi > lo:
                x0, x1 = (lo - q0) / 100 * width, (hi - q0) / 100 * width
                off = k * (H + OV_GAP)
                out.append((x0, y0 + off, x1, y1 + off))
    return out


def jpeg_blockiness(gray: np.ndarray) -> float:
    """Verhouding tussen de sprongen op de 8×8-blokgrenzen van JPEG en die ernaast. Rond 1 bij
    een verliesvrije scan; duidelijk boven 1 als de scan ergens als JPEG is opgeslagen (dan
    vallen fijne gravures weg)."""
    g = gray[: gray.shape[0] // 8 * 8, : gray.shape[1] // 8 * 8].astype(np.float32)
    if g.shape[1] < 64:
        return 1.0
    d = np.abs(np.diff(g, axis=1)).mean(axis=0)  # per kolomgrens
    idx = np.arange(d.size)
    at = d[(idx % 8) == 7].mean()
    off = d[(idx % 8) != 7].mean()
    return float(at / max(off, 1e-6))


def annotate(scan: Scan, cx: float, cy: float, readings, size_px: int = 1600) -> np.ndarray:
    """Het midden van de cd (verbeterd contrast) met een gekleurde boog langs elke gelezen
    regel en een nummer, om met het oog na te lopen wat er gelezen is."""
    half = (RING_MAX + 1.5) * scan.ppm
    k = size_px / (2 * half)
    M = np.float32([[k, 0, -(cx - half) * k], [0, k, -(cy - half) * k]])
    g = cv2.warpAffine(scan.gray, M, (size_px, size_px), flags=cv2.INTER_AREA,
                       borderMode=cv2.BORDER_REPLICATE)
    g = np.clip(g, 0, 255).astype(np.uint8)
    g = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(16, 16)).apply(g)
    img = cv2.cvtColor(g, cv2.COLOR_GRAY2BGR)
    c = size_px / 2
    ppm = scan.ppm * k
    colors = [(0, 200, 255), (0, 255, 0), (255, 120, 0), (255, 0, 255), (0, 0, 255), (255, 255, 0)]
    for i, r in enumerate(readings):
        col = colors[i % len(colors)]
        rad = (r.r_mm + r.height_mm * 0.7) * ppm
        angs = np.radians(np.linspace(r.a0, r.a0 + r.span, 60))
        pts = np.stack([c + rad * np.sin(angs), c - rad * np.cos(angs)], axis=1).astype(np.int32)
        cv2.polylines(img, [pts], False, col, 3, cv2.LINE_AA)
        mid = math.radians(r.a0 + r.span / 2)
        tx, ty = c + (rad + 18) * math.sin(mid), c - (rad + 18) * math.cos(mid)
        cv2.putText(img, str(i + 1), (int(tx) - 10, int(ty) + 10), cv2.FONT_HERSHEY_SIMPLEX, 1.0, col, 2, cv2.LINE_AA)
    return img


def thumbnail(scan: Scan, cx: float, cy: float, out_ppm: float = 30.0) -> tuple[Scan, float, float]:
    """Een kleine kopie van het midden (±27 mm) op `out_ppm` px/mm, om te bewaren voor de
    vergelijking met een tweede scan en voor de plaatjes; de volle scan kan dan weg."""
    half = RING_MAX + 2.5
    n = int(round(2 * half * out_ppm))
    k = out_ppm / scan.ppm
    M = np.float32([[k, 0, -(cx - half * scan.ppm) * k], [0, k, -(cy - half * scan.ppm) * k]])
    src = scan.gray
    if k < 0.7:
        src = cv2.GaussianBlur(src, (0, 0), 0.4 / k)
    g = cv2.warpAffine(src, M, (n, n), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return Scan(g, out_ppm * 25.4), n / 2, n / 2


def rotation_between(a: tuple[Scan, float, float], b: tuple[Scan, float, float]) -> tuple[float, float]:
    """Hoeveel graden de cd op scan b verdraaid ligt ten opzichte van scan a. Geeft (hoek, maat
    van zekerheid): een hoek h betekent dat iets op hoek x in scan b op hoek x + h in scan a ligt.
    Gemeten door de ontrolde ringen (alleen de randen, dus los van de belichting) langs de ronde
    tegen elkaar te schuiven."""
    W = 1440  # 0,25° per kolom

    def prof(t):
        s, cx, cy = t
        r_ref = W / (2 * math.pi * 8.0)
        u = unwrap(s, cx, cy, RING_MIN, RING_MAX, 8.0, 0.0, 360.0, r_ref=r_ref)
        u = cv2.GaussianBlur(u, (0, 0), 1.0)
        e = np.abs(np.diff(u, axis=1, append=u[:, :1])) + np.abs(np.diff(u, axis=0, append=u[-1:, :]))
        e = e - e.mean(axis=1, keepdims=True)
        e /= e.std(axis=1, keepdims=True) + 1e-6
        return e

    pa, pb = prof(a), prof(b)
    corr = np.fft.ifft(np.fft.fft(pa, axis=1) * np.conj(np.fft.fft(pb, axis=1)), axis=1).real.sum(axis=0)
    i = int(np.argmax(corr))
    # Fijner dan één kolom met een parabool door de top.
    y0, y1, y2 = corr[i - 1], corr[i], corr[(i + 1) % W]
    den = y0 - 2 * y1 + y2
    frac = 0.5 * (y0 - y2) / den if den else 0.0
    shift = ((i + frac) / W * 360.0) % 360.0
    others = np.delete(corr, [(i + d) % W for d in range(-20, 21)])
    quality = float((y1 - np.median(others)) / (others.std() + 1e-6))
    return shift, quality
