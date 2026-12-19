"""Het venster: één knop om te scannen (of een bestaande scan te openen), daarna de gelezen
tekst en de map met binnenring.txt en de beelden."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from . import __version__, naps2, pipeline

DPI_CHOICES = ["1200", "2400", "3200", "4800"]


def _settings_file() -> Path:
    base = Path(os.environ.get("APPDATA") or Path.home() / ".config")
    return base / "ringscan" / "settings.json"


def load_settings() -> dict:
    s = {"dpi": "2400", "out_dir": str(Path.home() / "Documents" / "CD-binnenring"),
         "naps2": "", "profile": naps2.PROFILE}
    try:
        s.update(json.loads(_settings_file().read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass
    return s


def save_settings(s: dict) -> None:
    f = _settings_file()
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(s, indent=2), encoding="utf-8")


def open_path(p: Path) -> None:
    if sys.platform == "win32":
        os.startfile(p)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p)])


PROFILE_HELP = (
    "Eenmalig in NAPS2 een profiel maken:\n\n"
    "1. Open NAPS2 en kies Profielen (Profiles) → Nieuw.\n"
    "2. Naam: CD binnenring\n"
    "3. Kies je scanner. Bij een Epson V800/V850: driver TWAIN (via WIA gaat het niet boven 1200 dpi).\n"
    "4. Zet onderaan bij Beeldkwaliteit (Image quality) een vinkje bij\n"
    "   'Maximale kwaliteit (grote bestanden)'. Dit is belangrijk: anders slaat\n"
    "   NAPS2 de scan op als JPEG en verdwijnen de fijne gravures.\n"
    "5. OK. Resolutie, maat en grijswaarden stelt deze app zelf in."
)


class App:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.s = load_settings()
        self.q: queue.Queue = queue.Queue()
        self.busy = False
        self.reader = None
        self.last = None
        root.title(f"CD-binnenring lezen {__version__}")
        root.geometry("820x640")
        root.minsize(640, 480)

        top = ttk.Frame(root, padding=10)
        top.pack(fill="x")
        ttk.Label(top, text="Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, "
                            "tegen beide randen. Deksel dicht.", wraplength=780).grid(row=0, column=0, columnspan=4, sticky="w")

        ttk.Label(top, text="Naam (map):").grid(row=1, column=0, sticky="w", pady=(8, 0))
        self.name = tk.StringVar()
        ttk.Entry(top, textvariable=self.name, width=40).grid(row=1, column=1, sticky="we", pady=(8, 0))
        ttk.Label(top, text="Resolutie (dpi):").grid(row=1, column=2, sticky="e", padx=(12, 4), pady=(8, 0))
        self.dpi = tk.StringVar(value=self.s["dpi"])
        ttk.Combobox(top, textvariable=self.dpi, values=DPI_CHOICES, width=6, state="readonly").grid(row=1, column=3, sticky="w", pady=(8, 0))

        ttk.Label(top, text="Opslaan in:").grid(row=2, column=0, sticky="w", pady=(6, 0))
        self.out_dir = tk.StringVar(value=self.s["out_dir"])
        ttk.Entry(top, textvariable=self.out_dir).grid(row=2, column=1, columnspan=2, sticky="we", pady=(6, 0))
        ttk.Button(top, text="Kiezen…", command=self.pick_out).grid(row=2, column=3, sticky="w", pady=(6, 0))
        top.columnconfigure(1, weight=1)

        bar = ttk.Frame(root, padding=(10, 0))
        bar.pack(fill="x")
        self.btn_scan = ttk.Button(bar, text="Scan binnenring", command=self.do_scan)
        self.btn_scan.pack(side="left")
        self.btn_open = ttk.Button(bar, text="Bestaande scan lezen…", command=self.do_open)
        self.btn_open.pack(side="left", padx=6)
        self.btn_folder = ttk.Button(bar, text="Map openen", command=lambda: self.last and open_path(self.last.folder), state="disabled")
        self.btn_folder.pack(side="right")
        self.btn_img = ttk.Button(bar, text="Gelezen ring bekijken", command=lambda: self.last and open_path(self.last.folder / "ring-gelezen.png"), state="disabled")
        self.btn_img.pack(side="right", padx=6)

        st = ttk.Frame(root, padding=(10, 8))
        st.pack(fill="x")
        self.status = tk.StringVar()
        ttk.Label(st, textvariable=self.status).pack(anchor="w")
        self.pb = ttk.Progressbar(st, maximum=1.0)
        self.pb.pack(fill="x", pady=(4, 0))

        self.text = tk.Text(root, wrap="word", font=("Consolas", 10))
        self.text.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        self.check_naps2()
        root.after(100, self.poll)

    # ---------------------------------------------------------------- hulp
    def show(self, s: str) -> None:
        self.text.delete("1.0", "end")
        self.text.insert("1.0", s)

    def pick_out(self):
        d = filedialog.askdirectory(initialdir=self.out_dir.get() or str(Path.home()))
        if d:
            self.out_dir.set(d)

    def check_naps2(self) -> bool:
        exe = naps2.find_console(self.s.get("naps2", ""))
        if exe is None:
            self.status.set("NAPS2 niet gevonden. Installeer NAPS2 (naps2.com) om te scannen; "
                            "een bestaande scan lezen kan wel.")
            return False
        pc = naps2.check_profile(self.s.get("profile", naps2.PROFILE))
        self.status.set(f"NAPS2: {exe}. {pc.note}")
        return True

    def remember(self):
        self.s.update(dpi=self.dpi.get(), out_dir=self.out_dir.get())
        try:
            save_settings(self.s)
        except OSError:
            pass

    def set_busy(self, b: bool):
        self.busy = b
        for w in (self.btn_scan, self.btn_open):
            w.config(state="disabled" if b else "normal")

    # ---------------------------------------------------------------- acties
    def do_scan(self):
        exe = naps2.find_console(self.s.get("naps2", ""))
        if exe is None:
            if messagebox.askyesno("NAPS2 niet gevonden",
                                   "NAPS2.Console.exe is niet gevonden. Zelf aanwijzen?"):
                f = filedialog.askopenfilename(filetypes=[("NAPS2.Console.exe", "NAPS2.Console.exe")])
                if f:
                    self.s["naps2"] = f
                    self.remember()
                    self.check_naps2()
            return
        prof = self.s.get("profile", naps2.PROFILE)
        pc = naps2.check_profile(prof)
        if not pc.found or pc.max_quality is False:
            messagebox.showwarning("NAPS2-profiel", pc.note + "\n\n" + PROFILE_HELP)
            return
        self.remember()
        dpi = int(self.dpi.get())
        self.start(self._scan_job, exe, prof, dpi)

    def do_open(self):
        f = filedialog.askopenfilename(filetypes=[("Scans", "*.png *.tif *.tiff *.bmp *.jpg *.jpeg"), ("Alle bestanden", "*.*")])
        if not f:
            return
        self.remember()
        self.start(self._file_job, Path(f))

    def start(self, fn, *args):
        self.set_busy(True)
        self.show("")
        threading.Thread(target=self._wrap, args=(fn, *args), daemon=True).start()

    def _wrap(self, fn, *args):
        try:
            fn(*args)
        except Exception as e:  # noqa: BLE001 - alles naar het venster
            self.q.put(("error", str(e)))
        finally:
            self.q.put(("done", None))

    def _progress(self, msg, frac):
        self.q.put(("progress", (msg, frac)))

    def _get_reader(self):
        if self.reader is None:
            self._progress("Leesmodel laden", 0.0)
            from .ocr import Reader
            self.reader = Reader()
        return self.reader

    def _scan_job(self, exe, prof, dpi):
        out_dir = Path(self.out_dir.get())
        tmp = out_dir / "_scan.png"
        self._progress(f"Scannen op {dpi} dpi (dit kan een paar minuten duren)…", 0.0)
        naps2.scan(exe, tmp, dpi, profile=prof)
        real = pipeline.dpi_from_size(tmp, naps2.SCAN_MM)
        src = f"NAPS2, profiel '{prof}', gevraagd {dpi} dpi"
        res = pipeline.process(tmp, out_dir, dpi=real, name=self.name.get(), source=src,
                               progress=self._progress, reader=self._get_reader())
        tmp.unlink(missing_ok=True)
        self.q.put(("result", res))

    def _file_job(self, path: Path):
        dpi = None
        try:
            from PIL import Image
            with Image.open(path) as im:
                if not im.info.get("dpi"):
                    dpi = -1
        except OSError:
            pass
        if dpi == -1:
            ans: queue.Queue = queue.Queue()
            self.q.put(("ask_dpi", ans))
            dpi = ans.get()
            if not dpi:
                raise RuntimeError("Geen resolutie opgegeven.")
        res = pipeline.process(path, Path(self.out_dir.get()), dpi=dpi, name=self.name.get() or path.stem,
                               progress=self._progress, reader=self._get_reader())
        self.q.put(("result", res))

    def poll(self):
        try:
            while True:
                kind, val = self.q.get_nowait()
                if kind == "progress":
                    self.status.set(val[0])
                    self.pb["value"] = val[1]
                elif kind == "result":
                    self.last = val
                    self.show(val.text.replace("\r\n", "\n"))
                    self.status.set(f"Klaar: {val.txt}")
                    self.btn_folder.config(state="normal")
                    self.btn_img.config(state="normal")
                elif kind == "error":
                    self.status.set("Mislukt.")
                    messagebox.showerror("Mislukt", val)
                elif kind == "ask_dpi":
                    from tkinter import simpledialog
                    v = simpledialog.askinteger("Resolutie", "Met hoeveel dpi is deze scan gemaakt?",
                                                initialvalue=2400, minvalue=300, maxvalue=12800)
                    val.put(v)
                elif kind == "done":
                    self.set_busy(False)
        except queue.Empty:
            pass
        self.root.after(100, self.poll)


def main():
    root = tk.Tk()
    try:
        ttk.Style().theme_use("vista")
    except tk.TclError:
        pass
    App(root)
    root.mainloop()
