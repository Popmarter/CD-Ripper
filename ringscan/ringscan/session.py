"""Sessies: elke cd krijgt een eigen map in de uitvoermap, met een duidelijk begin (Nieuwe sessie)
en einde (Sessie afsluiten). Een eerdere sessie kan weer geopend worden om te verbeteren.

In de map staat sessie.json:

    {
      "versie": 1,
      "naam": "Joan Baez - Diamonds",
      "begin": "2026-12-20T10:15:00",
      "einde": "2026-12-20T10:31:00",     # null zolang de sessie open is
      "status": "afgesloten",            # of "open"
      "heropend": ["2026-12-21T09:00:00"]
    }

De andere bestanden heten zoals altijd (scan-N.png, binnenring-N.txt/.json,
binnenring-N-gecontroleerd.txt/.json); scans worden nooit verplaatst, overschreven of verwijderd."""

from __future__ import annotations

import datetime as _dt
import json
import re
from pathlib import Path

FILE = "sessie.json"


def _now() -> str:
    return _dt.datetime.now().isoformat(timespec="seconds")


def safe(name: str) -> str:
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return name[:80]


def read(folder: Path) -> dict:
    try:
        return json.loads((Path(folder) / FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write(folder: Path, data: dict) -> None:
    (Path(folder) / FILE).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def new(out_dir: Path, name: str) -> Path:
    """Maakt een nieuwe sessiemap: '<jjjj-mm-dd uumm> <naam>'. Bestaat die al, dan komt er
    een volgnummer achter; een bestaande map wordt nooit hergebruikt."""
    out_dir = Path(out_dir)
    stamp = _dt.datetime.now().strftime("%Y-%m-%d %H%M")
    base = f"{stamp} {safe(name)}".strip() if safe(name) else stamp
    folder, k = out_dir / base, 2
    while folder.exists():
        folder, k = out_dir / f"{base} ({k})", k + 1
    folder.mkdir(parents=True)
    _write(folder, {"versie": 1, "naam": name.strip(), "begin": _now(), "einde": None,
                    "status": "open", "heropend": []})
    return folder


def close(folder: Path) -> None:
    d = read(folder) or {"versie": 1, "naam": Path(folder).name, "begin": None, "heropend": []}
    d.update(einde=_now(), status="afgesloten")
    _write(folder, d)


def reopen(folder: Path) -> dict:
    """Een eerdere sessie weer openen. Een map zonder sessie.json (van voor de sessies) krijgt er
    een; verder verandert er niets in de map."""
    folder = Path(folder)
    d = read(folder)
    if not d:
        times = [p.stat().st_mtime for p in folder.iterdir() if p.is_file()]
        begin = _dt.datetime.fromtimestamp(min(times)).isoformat(timespec="seconds") if times else _now()
        d = {"versie": 1, "naam": folder.name, "begin": begin, "einde": None, "heropend": []}
    else:
        d.setdefault("heropend", []).append(_now())
    d.update(status="open", einde=None)
    _write(folder, d)
    return d


def label(folder: Path) -> str:
    d = read(folder)
    return d.get("naam") or Path(folder).name


MARKS = ("[geen discogs]", "[meerdere discogs]")


def set_mark(folder: Path, mark: str | None) -> Path:
    """Zet ' [geen discogs]' of ' [meerdere discogs]' achter de mapnaam (of haalt het weg met None).
    Alleen de map krijgt een andere naam; alle bestanden blijven erin. Bestaat de nieuwe naam al,
    dan blijft alles zoals het was. Geeft de (nieuwe) map terug."""
    folder = Path(folder)
    base = folder.name
    for m in MARKS:
        if base.endswith(" " + m):
            base = base[: -len(m) - 1]
    new = folder.with_name(f"{base} {mark}" if mark else base)
    if new == folder or new.exists():
        return folder
    folder.rename(new)
    return new


def set_discogs(folder: Path, url: str) -> None:
    """Bewaart de Discogs-release (URL met id) in sessie.json en in discogs-release.txt.
    Blijft staan bij afsluiten en heropenen."""
    folder = Path(folder)
    d = read(folder) or {"versie": 1, "naam": folder.name, "heropend": []}
    d["discogs_release"] = url
    d["discogs_release_id"] = int(url.rstrip("/").rsplit("/", 1)[-1])
    _write(folder, d)
    (folder / "discogs-release.txt").write_text(url + "\n", encoding="utf-8")


def discogs_url(folder: Path) -> str:
    return (read(folder) or {}).get("discogs_release") or ""
