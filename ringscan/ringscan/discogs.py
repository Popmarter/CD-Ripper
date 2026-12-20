"""Zoekindex op de lokale Discogs-dump, alleen voor wat op een binnenring staat.

De dump-map (bijvoorbeeld ``D:\\discogs``) bevat ``cd_releases.jsonl``: één cd-uitgave per regel
(gemaakt door de CD-Ripper-import uit ``discogs_JJJJMMDD_releases.xml.gz``). Staat dat bestand
er niet, dan maakt deze module het zelf uit de XML-dump.

Daarnaast schrijft deze module ``binnenring-index.sqlite``: per sleutel de uitgaven waarin die
voorkomt. Sleutels komen uit alles wat op een ring kan staan: Matrix / Runout, Mastering en
Mould SID Code, Other, het catalogusnummer en codes in de notes. Een sleutel is een stukje tekst
met minstens één cijfer, zonder spaties en leestekens, in hoofdletters, en met tekens die de
OCR (of een Discogs-invoerder) vaak verwisselt samengevoegd (O/0, I/1, B/8, S/5, ...). Zo vindt
een ring met ``DTM-1240-2`` ook een uitgave waar ``DTM 124O-2`` is ingevuld; het precieze
vergelijken gebeurt daarna in :mod:`ringscan.match`.
"""

from __future__ import annotations

import gzip
import json
import os
import re
import sqlite3
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path

RELEASES = "cd_releases.jsonl"
INDEX = "binnenring-index.sqlite"
INDEX_VERSION = 1

# Identifiers die op de binnenring kunnen staan (de rest: barcode, rights society, ... niet).
RING_TYPES = ("Matrix / Runout", "Mastering SID Code", "Mould SID Code", "Other", "Pressing Plant ID")

CD_FORMATS = {"CD", "CDr", "SACD", "Hybrid", "CDV", "Minimax CD", "DualDisc"}

# Tekens die er op een gegraveerde ring (en voor de OCR) hetzelfde uitzien.
_CONFUSE = str.maketrans({"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "B": "8", "S": "5",
                          "Z": "2", "G": "6"})
_SPECIAL = str.maketrans({"Ø": "0", "ø": "0", "Ö": "0", "ö": "0"})


_NOT_ALNUM = re.compile(r"[^A-Z0-9]+")
_DIGIT = re.compile(r"[0-9]")


def norm(s: str) -> str:
    """Alleen letters en cijfers, hoofdletters, zonder accenten (Ø telt als 0)."""
    if s.isascii():
        return _NOT_ALNUM.sub("", s.upper())
    s = unicodedata.normalize("NFKD", s.translate(_SPECIAL))
    return "".join(c for c in s.upper() if ("A" <= c <= "Z") or ("0" <= c <= "9"))


def skeleton(n: str) -> str:
    """Genormaliseerde tekst met verwisselbare tekens samengevoegd (voor de index)."""
    return n.translate(_CONFUSE)


_SPLIT = re.compile(r"[\s/,;:|()\[\]{}\"'=+*~]+")
_SUB = re.compile(r"[-._]+")


def keys_for(value: str, *, min_len: int = 4, max_len: int = 40) -> set[str]:
    """Indexsleutels voor één waarde: elk woord, elk deel tussen streepjes, elk paar opvolgende
    woorden en de hele waarde (als die kort genoeg is). Alleen stukken met een cijfer."""
    if not _DIGIT.search(value):
        return set()
    words = [w for w in _SPLIT.split(value) if w]
    nw = [norm(w) for w in words]
    dig = [bool(_DIGIT.search(w)) for w in nw]
    pieces: list[str] = []
    n = len(nw)
    for i in range(n):
        if not dig[i] and not (i > 0 and dig[i - 1]) and not (i + 1 < n and dig[i + 1]):
            continue
        if dig[i]:
            pieces.append(nw[i])
            if _SUB.search(words[i]):
                parts = [norm(p) for p in _SUB.split(words[i])]
                pieces += parts
        if i + 1 < n and (dig[i] or dig[i + 1]):
            pieces.append(nw[i] + nw[i + 1])
    if len(value) <= 2 * max_len:
        whole = "".join(nw)
        if len(whole) <= max_len:
            pieces.append(whole)
    return {p.translate(_CONFUSE) for p in pieces if min_len <= len(p) <= max_len and _DIGIT.search(p)}


def ring_values(rel: dict) -> list[tuple[str, str, str]]:
    """(soort, beschrijving, waarde) van alles in een uitgave dat op een ring kan staan."""
    out = []
    for i in rel.get("identifiers") or []:
        if i.get("type") in RING_TYPES and i.get("value"):
            out.append((i["type"], i.get("description") or "", i["value"]))
    return out


def release_keys(rel: dict) -> set[str]:
    keys: set[str] = set()
    for _t, _d, v in ring_values(rel):
        keys |= keys_for(v)
    for lab in rel.get("labels") or []:
        c = lab.get("catno") or ""
        if c and c.lower() != "none":
            keys |= keys_for(c)
    notes = rel.get("notes") or ""
    if notes and _NOTES_RING.search(notes):
        # Alleen notes-regels die over de ring gaan, en daarin alleen langere codes.
        for line in notes.splitlines():
            if _NOTES_RING.search(line):
                keys |= keys_for(line, min_len=5)
    return keys


_NOTES_RING = re.compile(r"matri|run-?out|ifpi|\bsid\b|mou?ld|master|etch|stamp|inner|ring|hub|mirror|engrav|scratch",
                         re.IGNORECASE)


# ------------------------------------------------------------------------------------------ index

@dataclass
class IndexInfo:
    releases: int
    keys: int
    built: str
    source: str


def _source_stamp(p: Path) -> str:
    st = p.stat()
    return f"{st.st_size}:{int(st.st_mtime)}"


def index_status(dump: Path) -> tuple[str, IndexInfo | None]:
    """('ok' | 'geen' | 'verouderd' | 'geen-dump', info)."""
    rel = dump / RELEASES
    idx = dump / INDEX
    if not rel.exists():
        return ("geen-dump" if not find_xml(dump) else "geen"), None
    if not idx.exists():
        return "geen", None
    try:
        # Expliciet sluiten: 'with' op een sqlite3-verbinding sluit hem niet, en op Windows kan een
        # open bestand niet worden vervangen (nieuwe index maken).
        db = sqlite3.connect(f"file:{idx}?mode=ro", uri=True)
        try:
            meta = dict(db.execute("SELECT k, v FROM meta"))
        finally:
            db.close()
    except sqlite3.Error:
        return "geen", None
    info = IndexInfo(int(meta.get("releases", 0)), int(meta.get("keys", 0)), meta.get("built", ""),
                     meta.get("source", ""))
    if meta.get("version") != str(INDEX_VERSION) or meta.get("stamp") != _source_stamp(rel) or meta.get("done") != "1":
        return "verouderd", info
    return "ok", info


def find_xml(dump: Path) -> Path | None:
    xs = sorted(dump.glob("discogs_*_releases.xml*"))
    return xs[-1] if xs else None


def build_index(dump: Path, progress=None, cancel=None, out: Path | None = None) -> IndexInfo:
    """Maakt binnenring-index.sqlite (en zo nodig eerst cd_releases.jsonl uit de XML-dump).
    `out`: andere map voor de index (standaard de dump-map zelf)."""
    progress = progress or (lambda msg, frac: None)
    src = dump / RELEASES
    if not src.exists():
        xml = find_xml(dump)
        if xml is None:
            raise FileNotFoundError(f"Geen {RELEASES} en geen discogs_*_releases.xml.gz in {dump}")
        xml_to_jsonl(xml, src, progress, cancel)
    total = src.stat().st_size
    out = Path(out or dump)
    tmp = out / (INDEX + ".tmp")
    tmp.unlink(missing_ok=True)
    work = out / (INDEX + ".work")
    work.mkdir(parents=True, exist_ok=True)
    # Eerst alle (sleutel, positie) per beginteken in een los bestand; daarna per bestand
    # sorteren en op volgorde in de database zetten (snel, en klein: één B-boom).
    chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    buckets = {c: open(work / f"{c}.txt", "w", encoding="ascii", newline="\n", buffering=1 << 20) for c in chars}
    n = 0
    t0 = last = time.monotonic()
    try:
        with open(src, "rb") as f:
            off = 0
            for line in f:
                start = off
                off += len(line)
                try:
                    rel = json.loads(line)
                except ValueError:
                    continue
                n += 1
                for key in release_keys(rel):
                    buckets[key[0]].write(f"{key}\t{start}\n")
                now = time.monotonic()
                if now - last > 0.5:
                    last = now
                    frac = off / total
                    eta = (now - t0) / max(frac, 1e-6) * (1 - frac) * 1.15
                    progress(f"Discogs-index maken: {n:,} cd-uitgaven gelezen (nog \u00b1 {eta / 60:.0f} min)".replace(",", "."),
                             0.85 * frac)
                    if cancel is not None and cancel.is_set():
                        raise RuntimeError("Index maken gestopt.")
    finally:
        for b in buckets.values():
            b.close()
    db = sqlite3.connect(tmp)
    db.executescript("""
        PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-200000;
        CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE k(key TEXT NOT NULL, off INTEGER NOT NULL, PRIMARY KEY(key, off)) WITHOUT ROWID;
    """)
    nkeys = 0
    for i, c in enumerate(chars):
        progress(f"Discogs-index sorteren ({i + 1}/{len(chars)})\u2026", 0.85 + 0.15 * i / len(chars))
        if cancel is not None and cancel.is_set():
            db.close()
            raise RuntimeError("Index maken gestopt.")
        bf = work / f"{c}.txt"
        with open(bf, "r", encoding="ascii") as fh:
            rows = sorted(set(fh))  # "sleutel\tpositie": de tab sorteert v\u00f3\u00f3r elk teken
        db.executemany("INSERT OR IGNORE INTO k VALUES (?, ?)",
                       ((k, int(o)) for k, o in (r.rstrip("\n").split("\t") for r in rows)))
        nkeys += len(rows)
        del rows
        bf.unlink()
    db.commit()
    try:
        work.rmdir()
    except OSError:
        pass
    built = time.strftime("%d-%m-%Y %H:%M")
    meta = {"version": str(INDEX_VERSION), "stamp": _source_stamp(src), "releases": str(n), "keys": str(nkeys),
            "built": built, "source": _dump_name(dump), "done": "1"}
    db.executemany("INSERT INTO meta VALUES (?, ?)", meta.items())
    db.commit()
    db.close()
    os.replace(tmp, out / INDEX)
    progress("Discogs-index klaar", 1.0)
    return IndexInfo(n, nkeys, built, meta["source"])


def _dump_name(dump: Path) -> str:
    try:
        m = json.loads((dump / "meta.json").read_text(encoding="utf-8"))
        return str(m.get("source", ""))
    except (OSError, ValueError):
        x = find_xml(dump)
        return x.name if x else ""


def xml_to_jsonl(xml: Path, out: Path, progress=None, cancel=None) -> int:
    """Haalt de cd-uitgaven uit de maandelijkse XML-dump (zelfde regels als de CD-Ripper-import)."""
    import xml.etree.ElementTree as ET

    progress = progress or (lambda msg, frac: None)
    total = xml.stat().st_size
    raw = open(xml, "rb")
    fh = gzip.GzipFile(fileobj=raw) if xml.suffix.lower() == ".gz" else raw
    tmp = out.with_suffix(".tmp")
    n = 0
    last = time.monotonic()
    with open(tmp, "w", encoding="utf-8", newline="\n") as w:
        ctx = ET.iterparse(fh, events=("start", "end"))
        depth = 0
        for ev, el in ctx:
            if ev == "start":
                depth += 1
                continue
            depth -= 1
            if el.tag != "release" or depth != 1:
                continue
            formats = [{"name": f.get("name", ""), "qty": f.get("qty", ""), "text": f.get("text", ""),
                        "descriptions": [d.text or "" for d in f.findall("descriptions/description")]}
                       for f in el.findall("formats/format")]
            if any(f["name"] in CD_FORMATS for f in formats):
                rel = {
                    "id": int(el.get("id", "0") or 0),
                    "master_id": int((el.findtext("master_id") or "0").strip() or 0),
                    "title": (el.findtext("title") or "").strip(),
                    "artists": [(a.findtext("name") or "").strip() for a in el.findall("artists/artist")],
                    "labels": [{"name": l.get("name", ""), "catno": l.get("catno", "")} for l in el.findall("labels/label")],
                    "formats": formats,
                    "country": (el.findtext("country") or "").strip(),
                    "released": (el.findtext("released") or "").strip(),
                    "notes": (el.findtext("notes") or "").strip(),
                    "tracklist": [[(t.findtext("position") or "").strip(), (t.findtext("title") or "").strip(),
                                   (t.findtext("duration") or "").strip()] for t in el.findall("tracklist/track")],
                    "identifiers": [{"type": i.get("type", ""), "value": i.get("value", ""),
                                     "description": i.get("description", "")} for i in el.findall("identifiers/identifier")],
                    "companies": [{"name": (c.findtext("name") or "").strip(),
                                   "entity_type_name": (c.findtext("entity_type_name") or "").strip()}
                                  for c in el.findall("companies/company")],
                }
                w.write(json.dumps(rel, ensure_ascii=False) + "\n")
                n += 1
            el.clear()
            now = time.monotonic()
            if now - last > 0.5:
                last = now
                progress(f"Discogs-dump uitpakken: {n:,} cd-uitgaven".replace(",", "."), 0.5 * raw.tell() / total)
                if cancel is not None and cancel.is_set():
                    raise RuntimeError("Gestopt.")
    raw.close()
    os.replace(tmp, out)
    return n


class Index:
    """Opzoeken in de index en de uitgaven zelf lezen."""

    def __init__(self, dump: Path):
        self.dump = Path(dump)
        st, info = index_status(self.dump)
        if st != "ok":
            msg = {"geen-dump": f"Geen Discogs-dump gevonden in {dump}.",
                   "geen": "Er is nog geen Discogs-index. Maak die eerst (eenmalig, ± 15 minuten).",
                   "verouderd": "De Discogs-index hoort bij een oudere dump. Maak de index opnieuw."}[st]
            raise RuntimeError(msg)
        self.info = info
        self.db = sqlite3.connect(f"file:{self.dump / INDEX}?mode=ro", uri=True, check_same_thread=False)
        self.f = open(self.dump / RELEASES, "rb")
        self._df: dict[str, int] = {}

    def close(self):
        self.db.close()
        self.f.close()

    def df(self, key: str) -> int:
        if key not in self._df:
            self._df[key] = self.db.execute("SELECT COUNT(*) FROM k WHERE key=?", (key,)).fetchone()[0]
        return self._df[key]

    def postings(self, key: str, limit: int) -> list[int]:
        return [r[0] for r in self.db.execute("SELECT off FROM k WHERE key=? LIMIT ?", (key, limit))]

    def release(self, off: int) -> dict:
        self.f.seek(off)
        return json.loads(self.f.readline())
