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

# Banden van 5 mm, elke 2 mm een nieuwe: een tekstregel tot 3 mm hoog (de grote
# dot-matrixletters van sommige persingen zijn ~2,5 mm) staat zo altijd helemaal in een band.
BAND_H = 5.0
BAND_STEP = 2.0
OUT_PPM = 40.0  # pixels per mm in de ontrolde band (letters ~0,8 mm → ~32 px hoog)
CHUNK_MM = 60.0  # breedte van een stuk voor de detectie, in mm booglengte
OVERLAP_MM = 25.0  # een hele matrixcode (tot ~25 mm) staat zo in minstens één stuk heel
SEAM_DEG = 20.0  # de band loopt 20° voorbij 360°, zodat niets op de naad wordt doorgeknipt

# Standen: hoe de tekst gegraveerd kan zijn, gezien zoals hij op de scan ligt.
ORIENTATIONS = {
    "rechtop": lambda a: a,  # met de klok mee, bovenkant naar buiten
    "op zijn kop": lambda a: a[::-1, ::-1],  # tegen de klok in, bovenkant naar binnen
    "gespiegeld": lambda a: a[:, ::-1],  # van de andere kant te lezen
    "gespiegeld, op zijn kop": lambda a: a[::-1, :],
}

_DEBUG = bool(__import__("os").environ.get("RINGSCAN_DEBUG"))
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
    # Beste lezing per stand (tekst, zekerheid, polariteit): om achteraf een andere stand te
    # kunnen kiezen als de rest van de ring daar duidelijk voor pleit.
    by_orient: dict = field(default_factory=dict)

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
            "Det.limit_side_len": 2600,
            "Global.max_side_len": 2600,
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
        r = self.engine(bgr, use_det=False, use_cls=False, use_rec=True, return_word_box=True)
        if not r.txts:
            return "", 0.0
        text = str(r.txts[0]).strip()
        try:
            text = gap_spaces(r.word_results[0]) or text
        except (AttributeError, IndexError, TypeError):
            pass
        return text, float(r.scores[0])

    def deghost_read(self, img: np.ndarray, text: str) -> tuple[str, float] | None:
        """Leest `img` (tekst licht) opnieuw met de schaduw van dubbel geslagen tekst weggerekend.
        Geeft de langste lezing die de oude bevat en zeker genoeg is, of None."""
        n1 = text.replace(" ", "")
        found = None
        for dx, dy in ghost_offsets(img):
            # Een schaduw van dubbel slaan staat ook iets hoger of lager. Een zuiver zijwaartse
            # verschuiving is meestal de tekenafstand: die zou letters aan de rand verdubbelen.
            if abs(dy) < 3:
                continue
            t, sc = self.recognize(deghost(img, dx, dy))
            t = clean(t)
            if _DEBUG:
                print("  ghost", dx, dy, t, round(sc, 3), flush=True)
            n2 = t.replace(" ", "")
            new_ifpi = "IFPI" in n2 and "IFPI" not in n1
            if len(n2) > len(n1) and n1 in n2 and not echoes(n1, n2) and sc >= (0.6 if new_ifpi else 0.7):
                key = (new_ifpi, len(n2), sc)
                if found is None or key > found[2]:
                    found = (t, sc, key)
        if found is not None:
            found = found[:2]
        return found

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
        return merge(prefer_common_orientation(found))

    def _read_band(self, scan, cx, cy, b0, b1, min_score) -> list[Reading]:
        ppm = min(OUT_PPM, scan.ppm)
        rc = (b0 + b1) / 2
        raw = ring.unwrap(scan, cx, cy, b0, b1, ppm, 0.0, 360.0 + SEAM_DEG, r_ref=rc)
        band = ring.enhance(raw, ppm)
        H, W = band.shape
        deg_per_px = (360.0 + SEAM_DEG) / W
        chunk = int(CHUNK_MM * ppm)
        step = int((CHUNK_MM - OVERLAP_MM) * ppm)
        out = []
        # Reliëftekst (in het doorzichtige plastic geperst, zoals veel mould-SID-codes) geeft
        # nauwelijks contrast: alleen een dun randje licht. Een tophat ter breedte van een
        # lettersteel haalt die randjes eruit; dat beeld wordt apart gezocht en gelezen.
        rel = relief(raw, ppm)
        sources = [("licht op donker", band, band), ("donker op licht", 255 - band, band),
                   ("reliëf", rel, rel)]
        for polarity, img, src in sources:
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
                    cy0, cy1 = by0, by1
                    crop = src[cy0:cy1, x0 + bx0:x0 + bx1]
                    pols = {"licht op donker": suppress_blocks(crop),
                            "donker op licht": suppress_blocks(255 - crop)}
                    best = None
                    per: dict = {}
                    for oname, f in ORIENTATIONS.items():
                        for pname, c in pols.items():
                            text, score = self.recognize(np.ascontiguousarray(f(c)))
                            text = clean(text)
                            if not text:
                                continue
                            if oname not in per or rank(text, score) > rank(*per[oname][:2]):
                                per[oname] = (text, score, pname)
                            if best is None or rank(text, score) > rank(best[0], best[1]):
                                best = (text, score, oname, pname)
                    # Zwakke tekens naast de gevonden regel (de dot-matrix 'IFPI' voor '0404')
                    # vallen soms buiten het kader: de regel nog eens lezen met 3 letterhoogtes
                    # extra aan beide kanten, in dezelfde stand. Langer en met de oude lezing
                    # erin, en niet veel minder zeker: dan geldt de langere.
                    ex0, ex1 = bx0, bx1
                    if best is not None:
                        ext = 3 * bh
                        gx0, gx1 = max(0, x0 + bx0 - ext), min(W, x0 + bx1 + ext)
                        wide = src[cy0:cy1, gx0:gx1]
                        f = ORIENTATIONS[best[2]]
                        c = wide if best[3] == "licht op donker" else 255 - wide
                        wimg = np.ascontiguousarray(f(suppress_blocks(c)))
                        t2, s2 = self.recognize(wimg)
                        t2 = clean(t2)
                        n1, n2 = best[0].replace(" ", ""), t2.replace(" ", "")
                        # 'IFPI' is een vast woord: komt het er bij het ruimer lezen bij, dan
                        # mag de lezing wat minder zeker zijn (zwakke reliëf- of puntletters).
                        new_ifpi = "IFPI" in n2 and "IFPI" not in n1
                        if (len(n2) > len(n1) and n1 in n2 and not echoes(n1, n2)
                                and s2 >= (0.55 if new_ifpi else max(0.7, best[1] - 0.15))):
                            best = (t2, s2, best[2], best[3])
                            ex0, ex1 = gx0 - x0, gx1 - x0
                        # Dubbel geslagen tekst (een schaduwkopie, iets verschoven): de
                        # schaduw wegrekenen en opnieuw lezen. Alleen bij korte of twijfelachtige
                        # lezingen, en alleen als er dan meer (met de oude lezing erin) staat.
                        if sum(ch.isalnum() for ch in best[0]) < 8 or best[1] < 0.9:
                            g = self.deghost_read(wimg, best[0])
                            if g is not None:
                                best = (g[0], g[1], best[2], best[3])
                                ex0, ex1 = gx0 - x0, gx1 - x0
                        per[best[2]] = (best[0], best[1], best[3])
                    if _DEBUG and best is not None:
                        print("DBG", polarity, round(b0, 1), x0 + bx0, best, "wide:", (t2, round(s2, 3)), flush=True)
                    # Korte lezingen (2-3 tekens) zijn vaak krassen of streepjes: strenger.
                    short = best is not None and sum(c.isalnum() for c in best[0]) < 4
                    # De blokjes van de streepjesring lezen als rijtjes rechte letters
                    # (DLIL, TLIE): zulke lezingen tellen alleen als ze heel zeker zijn.
                    bars = best is not None and all(ch in "TLIDJEN1 " for ch in best[0])
                    if best is None or best[1] < (max(min_score, 0.8) if short or bars else min_score):
                        continue
                    yc = (by0 + by1) / 2
                    out.append(Reading(
                        text=best[0], score=best[1],
                        r_mm=b1 - yc / ppm,
                        a0=((x0 + ex0) * deg_per_px) % 360,
                        a1=((x0 + ex1) * deg_per_px) % 360,
                        orientation=best[2],
                        polarity=best[3] if src is band else f"reliëf, {best[3]}",
                        height_mm=bh / ppm, by_orient=per,
                    ))
        return out


def echoes(n1: str, n2: str) -> bool:
    """Is wat er bij n2 bijkomt (voor of na n1) een herhaling van het begin of eind van n1
    ('CDD' + 'CDEPC…')? Dan is het een spookbeeld van de regel zelf, geen nieuwe tekst."""
    i = n2.find(n1)
    before, after = n2[:i], n2[i + len(n1):]
    if len(n1) >= 2 and before and (before.endswith(n1[:2]) or n1[:2] in before[-3:]):
        return True
    if len(n1) >= 2 and after and (after.startswith(n1[-2:]) or n1[-2:] in after[:3]):
        return True
    return False


def relief(raw: np.ndarray, ppm: float) -> np.ndarray:
    """Dunne lichte randjes (reliëf in het plastic) uit de ruwe band, als uint8."""
    k = max(3, int(round(0.18 * ppm)) | 1)
    a = raw.astype(np.float32)
    th = cv2.morphologyEx(a, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    th = cv2.GaussianBlur(th, (0, 0), 1.0)
    hi = float(np.percentile(th, 99.7)) or 1.0
    n = np.clip(th / hi * 255, 0, 255).astype(np.uint8)
    # Lokaal contrast in vakken van ~4 mm langs de ring (zoals een korte uitsnede).
    tiles = (max(1, n.shape[1] // max(8, int(4 * ppm))), 1)
    return cv2.createCLAHE(2.0, tiles).apply(n)


def suppress_blocks(p: np.ndarray) -> np.ndarray:
    """`p` met de tekst licht. Vlakke, gevulde rechthoeken (de blokjes van de streepjesring rond
    de tekst) worden weggepoetst: half in beeld leest het model ze als een '1' of 'I'. Letters
    (ook een '1' of 'I') zijn smaller dan een kwart van de regelhoogte of niet zo gevuld; alleen
    aan de rand van het kader mag een smal vlak blok weg."""
    H, W = p.shape
    if H < 6 or W < 6:
        return p
    _, b = cv2.threshold(p, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    n, lab, st, _ = cv2.connectedComponentsWithStats(b, connectivity=8)
    out = None
    for i in range(1, n):
        x, y, w, h, a = st[i]
        if h < 0.45 * H or a < 0.8 * w * h:
            continue
        if w >= 0.25 * H or x <= 1 or x + w >= W - 1:
            if out is None:
                out = p.copy()
                bg = np.uint8(np.percentile(p, 30))
            out[lab == i] = bg
    return p if out is None else out


def ghost_offsets(img: np.ndarray, k: int = 6) -> list[tuple[int, int]]:
    """De sterkste verschuivingen (dx, dy) waarbij het beeld op zichzelf lijkt (autocorrelatie),
    beide richtingen. Bij dubbel geslagen tekst zit de schaduw daar tussen."""
    a = img.astype(np.float32)
    a -= cv2.GaussianBlur(a, (0, 0), max(2.0, img.shape[0] / 4))
    F = np.fft.fft2(a)
    ac = np.fft.fftshift(np.real(np.fft.ifft2(F * np.conj(F))))
    h, w = ac.shape
    cy, cx = h // 2, w // 2
    yy, xx = np.mgrid[:h, :w]
    d = np.hypot(yy - cy, xx - cx)
    ac[(d < 4) | (d > max(8.0, img.shape[0] * 0.8))] = -np.inf
    ac[:, :cx] = -np.inf
    ac[:cy, cx] = -np.inf
    out = []
    for _ in range(k):
        y, x = np.unravel_index(int(np.argmax(ac)), ac.shape)
        if not np.isfinite(ac[y, x]):
            break
        out += [(x - cx, y - cy), (cx - x, cy - y)]
        ac[max(0, y - 3):y + 4, max(0, x - 3):x + 4] = -np.inf
    return out


def deghost(img: np.ndarray, dx: int, dy: int) -> np.ndarray:
    """min(beeld, beeld verschoven over (dx, dy)): wat alleen in de schaduw licht is, valt weg."""
    M = np.float32([[1, 0, -dx], [0, 1, -dy]])
    s = cv2.warpAffine(img, M, (img.shape[1], img.shape[0]), borderMode=cv2.BORDER_REPLICATE)
    return np.ascontiguousarray(np.minimum(img, s))


def prefer_common_orientation(found: list[Reading], margin: float = 0.2) -> list[Reading]:
    """Ondersteboven gelezen cijfers lijken vaak ook op cijfers (827 709-2 01 ↔ 10 2-602 228).
    De stand waarin de ring zeker en lang gelezen wordt, geldt als de stand van de cd; een lezing
    in een andere stand wordt omgezet als die stand voor hetzelfde stuk bijna even zeker was.
    Echt anders staande tekst (veel zekerder in zijn eigen stand) blijft zoals hij is."""
    weight: dict[str, float] = {}
    for r in found:
        n = sum(c.isalnum() for c in r.text)
        if r.score >= 0.9 and n >= 6:
            weight[r.orientation] = weight.get(r.orientation, 0.0) + n * r.score
    if not weight:
        return found
    main = max(weight, key=weight.get)
    if weight[main] < 2 * sum(v for k, v in weight.items() if k != main):
        return found  # geen duidelijke stand
    for r in found:
        alt = r.by_orient.get(main)
        if r.orientation == main or alt is None:
            continue
        n_alt, n = sum(c.isalnum() for c in alt[0]), sum(c.isalnum() for c in r.text)
        if alt[1] >= r.score - margin and n_alt >= 0.6 * n:
            r.text, r.score, r.orientation, r.polarity = alt[0], alt[1], main, alt[2]
    return found


def gap_spaces(info) -> str | None:
    """Spaties uit de witruimte. Het leesmodel laat een spatie tussen ver uit elkaar staande
    groepen (DTM-1240-2   063005-10) soms weg. Waar het gat tussen twee tekens minstens 2,3×
    de gewone tekenafstand is, hoort een spatie (niet lager: brede letters als M in een
    dot-matrixregel gaven 'GERM ANY'); spaties van het model zelf blijven staan."""
    words, cols = info.words, info.word_cols
    chars = [(c, x, wi) for wi, (w, cs) in enumerate(zip(words, cols)) for c, x in zip(w, cs)]
    if len(chars) < 6:
        return None
    d = sorted(b[1] - a[1] for a, b in zip(chars, chars[1:]) if b[2] == a[2])
    if not d:
        return None
    med = d[len(d) // 2]
    if med <= 0:
        return None
    out = chars[0][0]
    for a, b in zip(chars, chars[1:]):
        if b[2] != a[2] or b[1] - a[1] >= 2.3 * med:
            out += " "
        out += b[0]
    return out


def clean(text: str) -> str:
    """Alleen tekens die op een ring voorkomen; minstens twee letters/cijfers (losse streepjes
    van de streepjesring rond het midden worden anders als '1' of 'I' gelezen)."""
    text = _ALLOWED.sub("", text)
    text = re.sub(r"\s+", " ", text).strip(" .,:;-")
    # SID-codes staan als "IFPI L134" / "IFPI 0172" (zo ook op Discogs); de spatie na IFPI
    # valt bij het lezen vaak weg.
    # Bekende misleesvormen van het woord IFPI vlak voor een code (zwakke letters).
    text = re.sub(r"(?<![A-Z0-9])(?:[ILT1|][FE][PFR][I1|]?|[FE][PFR][I1|]|HPI)(?=\s?(?:L\s?)?[0-9])", "IFPI", text)
    text = re.sub(r"\bIFPI(?=[A-Z0-9])", "IFPI ", text)
    alnum = [c for c in text if c.isalnum()]
    if all(c in "1Il|!iJ0O" for c in alnum):
        return ""  # streepjes van de streepjesring
    # Ringtekst is (bijna) altijd hoofdletters en cijfers; vooral kleine letters (mmmom, nn)
    # zijn de streepjesring of krassen.
    if sum(c.islower() for c in alnum) > sum(not c.islower() for c in alnum):
        return ""
    if len(alnum) < 2 or len(set(c.upper() for c in alnum)) < 2 and len(alnum) < 4:
        return ""
    return text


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


_FORWARD = {"rechtop": True, "gespiegeld, op zijn kop": True, "op zijn kop": False, "gespiegeld": False}


def _stitch(left: str, right: str, min_overlap: int = 3) -> str | None:
    """Plakt twee lezingen van een doorgeknipte regel aan elkaar op hun gemeenschappelijke stuk
    (spaties tellen niet mee). None als ze niet op elkaar aansluiten."""
    L, R = left.replace(" ", ""), right.replace(" ", "")
    for n in range(min(len(L), len(R)), min_overlap - 1, -1):
        if L[-n:] == R[:n]:
            # Het stuk van `right` na de overlap, met zijn eigen spaties.
            cnt, j = 0, 0
            while j < len(right) and cnt < n:
                if right[j] != " ":
                    cnt += 1
                j += 1
            return left + right[j:]
    return None


def _ends(r: Reading) -> tuple[float, float]:
    return r.a0, r.a0 + r.span


def merge(readings: list[Reading]) -> list[Reading]:
    """Dezelfde regel wordt in meerdere banden, stukken en polariteiten gevonden: per plek
    (overlap langs de ring en ongeveer dezelfde straal) blijft de beste lezing over. Stukken van
    een regel die over twee detectiestukken liep, worden aan elkaar geplakt."""
    readings = sorted(readings, key=lambda r: -rank(r.text, r.score))
    kept: list[Reading] = []
    for r in readings:
        dup = False
        for k in kept:
            if abs(k.r_mm - r.r_mm) >= max(k.height_mm, r.height_mm) * 0.8:
                continue
            ov = _overlap_deg(k, r)
            if ov <= 0:
                continue
            same_way = r.orientation == k.orientation
            Rn, Kn = r.text.replace(" ", ""), k.text.replace(" ", "")
            # Steekt r buiten k uit en sluit de tekst aan? Dan is het het vervolg van de regel.
            if same_way and Rn not in Kn and ov < 0.85 * r.span:
                ka0, _ = _ends(k)
                # Ligt r (in leesrichting) achter k, of ervoor?
                d = ((r.a0 - ka0 + 180) % 360) - 180
                after = (d > 0) == _FORWARD.get(k.orientation, True)
                # Een kort stukje aan de rand dat het begin (of eind) van k herhaalt ('CDD' vóór
                # 'CDEPC …'), is een afgeknipte lezing van k zelf: weglaten, niet ervoor plakken.
                if len(Rn) <= 4 and len(Kn) > len(Rn) and (
                        (not after and Rn[:2] == Kn[:2]) or (after and Rn[-2:] == Kn[-2:])):
                    dup = True
                    break
                joined = _stitch(k.text, r.text) if after else _stitch(r.text, k.text)
                if joined is not None:
                    a0 = k.a0 if d > 0 else r.a0
                    a1 = max(k.a0 + k.span, a0 + ((r.a0 + r.span - a0) % 360)) if d > 0 else k.a0 + k.span
                    k.text, k.score = joined, min(k.score, r.score)
                    k.a0, k.a1 = a0 % 360, a1 % 360
                    dup = True
                    break
            if ov <= 0.4 * min(k.span, r.span):
                continue
            dup = True
            if not same_way or Rn in Kn:
                break
            # r is dezelfde regel maar langer (k was afgekapt: AUSTR → AUSTRIA): r nemen.
            if Kn in Rn and r.score >= 0.8:
                k.alternatives.append((k.text, k.score))
                k.text, k.score, k.a0, k.a1 = r.text, r.score, r.a0, r.a1
                break
            # Zelfde tekens, maar met spaties waar de andere lezing ze miste: die nemen.
            if Rn == Kn:
                if r.text.count(" ") > k.text.count(" ") and r.score >= k.score - 0.05:
                    k.text = r.text
                break
            if r.text not in [t for t, _ in k.alternatives]:
                k.alternatives.append((r.text, r.score))
            break
        if not dup:
            kept.append(r)
    kept = _join_line(kept)
    # Van buiten naar binnen, en per straal met de klok mee.
    kept.sort(key=lambda r: (-round(r.r_mm * 2) / 2, r.a0))
    return kept


JOIN_GAP_MM = 10.0  # stukken van één regel met hooguit zoveel ruimte ertussen horen bij elkaar


def _joinable(a: Reading, b: Reading) -> bool:
    """Horen twee stukken bij één regel? Zelfde stand, ongeveer dezelfde straal en letterhoogte,
    en ze overlappen een beetje of er zit hooguit een gewone spatie tussen (tot JOIN_GAP_MM,
    en niet meer dan 2,5× de letterhoogte). Een groter gat scheidt aparte velden, ook als het
    lettertype gelijk is (GRACD208 … en MADE IN U.K. BY PDO aan de overkant)."""
    if a.orientation != b.orientation:
        return False
    h = max(a.height_mm, b.height_mm)
    lo = min(a.height_mm, b.height_mm)
    if abs(a.r_mm - b.r_mm) > 0.5 * h or h > 1.3 * lo:
        return False
    r = (a.r_mm + b.r_mm) / 2
    deg = min(JOIN_GAP_MM, 2.5 * lo) / r * 180 / math.pi
    max_ov = 0.4 * min(a.span, b.span)
    return any(-max_ov <= g <= deg for g in (_gap(a, b), _gap(b, a)))


def _gap(a: Reading, b: Reading) -> float:
    """Graden van het eind van a tot het begin van b, met de klok mee; negatief als b al
    begint voordat a ophoudt (overlap)."""
    g = (b.a0 - (a.a0 + a.span)) % 360
    return g - 360 if g > 360 - 0.6 * min(a.span, b.span) else g


def _join_line(kept: list[Reading]) -> list[Reading]:
    """Een matrixcode staat vaak in losse groepen met ruime spaties ("CDEPC-463390   12   B9"),
    of een tekst loopt de hele ring rond en is in stukken gelezen. Stukken op dezelfde straal, in
    dezelfde stand en in hetzelfde letterformaat zijn één regel. De stukken komen in leesvolgorde
    achter elkaar, beginnend na het grootste gat; waar twee stukken overlappen, staat het dubbel
    gelezen deel er maar één keer in ("... - AN" + "AN AMERICAN ...")."""
    n = len(kept)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(n):
        for j in range(i + 1, n):
            if _joinable(kept[i], kept[j]):
                parent[find(i)] = find(j)
    groups: dict[int, list[Reading]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(kept[i])
    out = []
    for g in groups.values():
        if len(g) == 1:
            out.append(g[0])
            continue
        g.sort(key=lambda r: r.a0)
        # Grootste gat (van het eind van een stuk tot het begin van het volgende, met de klok mee).
        gaps = [(_gap(g[k], g[(k + 1) % len(g)]), k) for k in range(len(g))]
        _, k = max(gaps)
        cw = g[k + 1:] + g[:k + 1]  # met de klok mee, beginnend na het grootste gat
        order = cw if _FORWARD.get(g[0].orientation, True) else cw[::-1]
        text = order[0].text
        for prev, cur in zip(order, order[1:]):
            # Overlappen ze (langs de ring)? Dan het gemeenschappelijke stuk één keer.
            first_cw, second_cw = (prev, cur) if _FORWARD.get(prev.orientation, True) else (cur, prev)
            gap = _gap(first_cw, second_cw)
            joined = _stitch(text, cur.text, min_overlap=1) if gap < 0 else None
            text = joined if joined is not None else f"{text} {cur.text}"
        a = cw[0]
        start = a.a0
        end = cw[-1].a0 + cw[-1].span
        span = (end - start) % 360 or 360.0
        out.append(Reading(text, min(r.score for r in g), sum(r.r_mm for r in g) / len(g), start % 360,
                           (start + span) % 360, a.orientation, a.polarity,
                           max(r.height_mm for r in g),
                           [t for r in g for t in r.alternatives]))
    return out
