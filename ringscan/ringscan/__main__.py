"""Starten: zonder argumenten het venster; met argumenten vanaf de opdrachtregel.

    ringscan                         venster
    ringscan scan [--dpi 2400] [--naam X] [--map DIR]
    ringscan lees SCAN.png [--dpi 2400] [--naam X] [--map DIR]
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
            s.add_argument("bestand", type=Path)
        s.add_argument("--dpi", type=float, default=None)
        s.add_argument("--naam", default="")
        s.add_argument("--map", type=Path, default=Path.home() / "Documents" / "CD-binnenring")
        if name == "scan":
            s.add_argument("--naps2", default="")
            s.add_argument("--profiel", default=naps2.PROFILE)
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
        dpi = int(a.dpi or 2400)
        tmp = a.map / "_scan.png"
        prog(f"Scannen op {dpi} dpi", 0)
        naps2.scan(exe, tmp, dpi, profile=a.profiel)
        res = pipeline.process(tmp, a.map, dpi=pipeline.dpi_from_size(tmp, naps2.SCAN_MM), name=a.naam,
                               source=f"NAPS2, profiel '{a.profiel}', gevraagd {dpi} dpi", progress=prog)
        tmp.unlink(missing_ok=True)
    else:
        res = pipeline.process(a.bestand, a.map, dpi=a.dpi, name=a.naam or a.bestand.stem, progress=prog)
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
    from .gui import main as gui_main

    gui_main()


if __name__ == "__main__":
    main()
