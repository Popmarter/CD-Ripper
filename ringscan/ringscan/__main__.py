"""Starten: zonder argumenten het venster; met argumenten vanaf de opdrachtregel.

    ringscan                         venster
    ringscan scan [--dpi 4800] [--naam X] [--map DIR]
    ringscan lees SCAN.png [SCAN2.png] [--dpi 4800] [--naam X] [--map DIR]
    (met twee bestanden: twee scans van dezelfde cd, samen gelezen)
    ringscan index [--dump D:\\discogs]       zoekindex op de Discogs-dump maken (eenmalig per dump)
    ringscan zoek PAD... [--dump D:\\discogs] uitslag (of een map met scans) zoeken op Discogs; per map
                                            de nagekeken uitslag als die er is; schrijft discogs-N.txt ernaast
    ringscan zoek --tekst "REGEL / REGEL"   losse ringtekst zoeken
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import naps2, pipeline


def cli(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="ringscan", description="Binnenring van een cd scannen en lezen naar een .txt")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("scan", "lees"):
        s = sub.add_parser(name)
        if name == "lees":
            s.add_argument("bestand", type=Path, nargs="+")
        s.add_argument("--dpi", type=float, default=None)
        s.add_argument("--naam", default="")
        s.add_argument("--map", type=Path, default=Path.home() / "Documents" / "CD-binnenring")
        if name == "scan":
            s.add_argument("--naps2", default="")
            s.add_argument("--profiel", default=naps2.PROFILE)
            s.add_argument("--tweede", action="store_true", help="daarna een tweede scan van dezelfde cd")
    s = sub.add_parser("index")
    s.add_argument("--dump", type=Path, default=DEFAULT_DUMP)
    s = sub.add_parser("zoek")
    s.add_argument("pad", type=Path, nargs="*")
    s.add_argument("--tekst", default="")
    s.add_argument("--dump", type=Path, default=DEFAULT_DUMP)
    a = p.parse_args(argv)

    def prog(msg, frac):
        print(f"[{frac * 100:3.0f}%] {msg}", file=sys.stderr)

    if a.cmd in ("index", "zoek"):
        return discogs_cli(a, prog)
    if a.cmd == "scan":
        exe = naps2.find_console(a.naps2)
        if exe is None:
            print("NAPS2.Console.exe niet gevonden (gebruik --naps2).", file=sys.stderr)
            return 2
        pc = naps2.check_profile(a.profiel)
        print(pc.note, file=sys.stderr)
        if pc.max_quality is False:
            return 2
        dpi = int(a.dpi or 4800)
        tmp = a.map / "_scan.png"
        prog(f"Scannen op {dpi} dpi", 0)
        naps2.scan(exe, tmp, dpi, profile=a.profiel)
        src = f"NAPS2, profiel '{a.profiel}', gevraagd {dpi} dpi"
        res = pipeline.process(tmp, a.map, dpi=pipeline.dpi_from_size(tmp, naps2.SCAN_MM), name=a.naam,
                               source=src, move_scan=True, progress=prog)
        if a.tweede:
            input("Draai de cd een kwartslag (zelfde kant naar beneden), leg hem in de hoek en druk op Enter… ")
            naps2.scan(exe, tmp, dpi, profile=a.profiel)
            res = pipeline.add_scan(res, tmp, dpi=pipeline.dpi_from_size(tmp, naps2.SCAN_MM), source=src,
                                    move_scan=True, progress=prog)
        tmp.unlink(missing_ok=True)
    else:
        if len(a.bestand) > 2:
            print("Hooguit twee scans tegelijk.", file=sys.stderr)
            return 2
        first = a.bestand[0]
        res = pipeline.process(first, a.map, dpi=a.dpi, name=a.naam or first.stem, progress=prog)
        if len(a.bestand) == 2:
            res = pipeline.add_scan(res, a.bestand[1], dpi=a.dpi, progress=prog)
    sys.stdout.write(res.text.replace("\r\n", "\n"))
    print(f"\nOpgeslagen: {res.txt}", file=sys.stderr)
    return 0


DEFAULT_DUMP = Path("D:/discogs")


def discogs_cli(a, prog) -> int:
    from . import discogs, match

    if a.cmd == "index":
        info = discogs.build_index(a.dump, prog)
        print(f"Index klaar: {info.releases} cd-uitgaven, {info.keys} sleutels.", file=sys.stderr)
        return 0
    idx = discogs.Index(a.dump)
    try:
        if a.tekst:
            s = match.search(idx, match.parse_ring(a.tekst))
            sys.stdout.write(match.report(s, source="(tekst)").replace("\r\n", "\n"))
            return 0
        files: list[Path] = []
        for p in a.pad:
            if p.is_dir():
                dirs = sorted({f.parent for f in p.rglob("binnenring*") if f.suffix in (".txt", ".json")})
                files += [b for b in (match.best_source(d) for d in dirs) if b is not None]
            else:
                files.append(p)
        if not files:
            print("Geen binnenring.txt gevonden.", file=sys.stderr)
            return 2
        for f in files:
            s, out = match.search_file(a.dump, f, idx=idx)
            print(f"{f}: {s.verdict} -> {out}", file=sys.stderr)
            if len(files) == 1:
                sys.stdout.write(out.read_text(encoding="utf-8-sig").replace("\r\n", "\n"))
    finally:
        idx.close()
    return 0


def main() -> None:
    # In de exe zonder console zijn stdout/stderr er niet.
    import os

    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")
    if len(sys.argv) > 1:
        sys.exit(cli(sys.argv[1:]))
    from .gui import main as gui_main

    gui_main()


if __name__ == "__main__":
    main()
