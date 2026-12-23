"""Starten: zonder argumenten het venster; met argumenten vanaf de opdrachtregel.

    ringscan                         venster
    ringscan scan [--dpi 4800] [--naam X] [--map DIR]
    ringscan lees SCAN.png [SCAN2.png] [--dpi 4800] [--naam X] [--map DIR]
    (met twee bestanden: twee scans van dezelfde cd, samen gelezen)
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
    a = p.parse_args(argv)

    def prog(msg, frac):
        print(f"[{frac * 100:3.0f}%] {msg}", file=sys.stderr)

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


def main() -> None:
    # In de exe zonder console zijn stdout/stderr er niet.
    import os

    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")
    if len(sys.argv) > 1:
        sys.exit(cli(sys.argv[1:]))
    from .qtapp import main as gui_main

    sys.exit(gui_main())


if __name__ == "__main__":
    main()
