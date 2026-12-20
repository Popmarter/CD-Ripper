"""Het venster: één knop om te scannen (of een bestaande scan te openen), daarna de gelezen
tekst en de map met binnenring.txt en de beelden."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from . import __version__, naps2, pipeline, session

DPI_CHOICES = ["1200", "2400", "3200", "4800"]


def _settings_file() -> Path:
    base = Path(os.environ.get("APPDATA") or Path.home() / ".config")
    return base / "ringscan" / "settings.json"


def load_settings() -> dict:
    s = {"dpi": "4800", "out_dir": str(Path.home() / "Documents" / "CD-binnenring"),
         "naps2": "", "profile": naps2.PROFILE}
    try:
        s.update(json.loads(_settings_file().read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass
    # Vanaf 0.1.4 is 4800 dpi de standaard (perfectie gaat voor snelheid); een oude, bewaarde
    # standaard van 2400 gaat één keer mee omhoog.
    if not s.get("dpi_4800"):
        s["dpi"], s["dpi_4800"] = "4800", True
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
        self.session: Path | None = None  # de map van de open sessie (één cd)
        root.title(f"CD-binnenring lezen {__version__}")
        root.geometry("1060x660")
        root.minsize(640, 480)

        # Instellingen (map, resolutie) staan in het venster Instellingen; hier alleen de kern:
        # sessie, scannen, nakijken.
        self.dpi = tk.StringVar(value=self.s["dpi"])
        self.out_dir = tk.StringVar(value=self.s["out_dir"])

        top = ttk.Frame(root, padding=10)
        top.pack(fill="x")
        ttk.Label(top, text="Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, "
                            "tegen beide randen. Deksel dicht.").pack(side="left")
        ttk.Button(top, text="Instellingen…", command=self.do_settings).pack(side="right")

        sf = ttk.Frame(root, padding=(10, 0))
        sf.pack(fill="x")
        ttk.Label(sf, text="Cd:").pack(side="left")
        self.sess_text = tk.StringVar()
        ttk.Label(sf, textvariable=self.sess_text, font=("Segoe UI", 11, "bold")).pack(side="left", padx=6)
        self.btn_close = ttk.Button(sf, text="Sessie afsluiten", command=self.do_close, state="disabled")
        self.btn_close.pack(side="right")
        ttk.Button(sf, text="Sessie openen…", command=self.do_reopen).pack(side="right", padx=4)
        ttk.Button(sf, text="Nieuwe cd…", command=self.do_new).pack(side="right")

        bar = ttk.Frame(root, padding=(10, 10, 10, 0))
        bar.pack(fill="x")
        self.btn_scan = ttk.Button(bar, text="Scan binnenring", command=self.do_scan, style="Accent.TButton")
        self.btn_scan.pack(side="left")
        self.btn_scan2 = ttk.Button(bar, text="Tweede scan (zelfde cd)", command=self.do_scan2, state="disabled")
        self.btn_scan2.pack(side="left", padx=6)
        self.btn_folder = ttk.Button(bar, text="Map openen", command=lambda: self.session and open_path(self.session), state="disabled")
        self.btn_folder.pack(side="right")
        self.btn_review = ttk.Button(bar, text="Nakijken…", command=self.do_review)
        self.btn_review.pack(side="right", padx=6)

        st = ttk.Frame(root, padding=(10, 8))
        st.pack(fill="x")
        self.status = tk.StringVar()
        ttk.Label(st, textvariable=self.status).pack(anchor="w")
        self.pb = ttk.Progressbar(st, maximum=1.0)
        self.pb.pack(fill="x", pady=(4, 0))

        self.text = tk.Text(root, wrap="word", font=("Consolas", 10))
        self.text.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        self.show_session()
        self.check_naps2()
        root.after(100, self.poll)

    # ---------------------------------------------------------------- sessies
    def show_session(self):
        if self.session is None:
            self.sess_text.set("geen open sessie")
        else:
            self.sess_text.set(session.label(self.session))
        on = "normal" if self.session is not None else "disabled"
        self.btn_close.config(state=on)
        self.btn_folder.config(state=on)

    def do_new(self, initial: str = "") -> bool:
        """Nieuwe sessie: vraagt de naam van de cd. Een open sessie wordt eerst afgesloten."""
        from tkinter import simpledialog
        if self.busy:
            return False
        name = simpledialog.askstring("Nieuwe sessie", "Naam van de cd (bijv. artiest – titel):",
                                      initialvalue=initial, parent=self.root)
        if name is None:
            return False
        if self.session is not None:
            session.close(self.session)
        out = Path(self.out_dir.get())
        try:
            self.session = session.new(out, name)
        except OSError as e:
            messagebox.showerror("Nieuwe sessie", f"Kan de map niet maken in {out}: {e}")
            self.session = None
            return False
        self.remember()
        self.last = None
        self.set_busy(False)
        self.show("")
        self.show_session()
        self.status.set(f"Sessie gestart: {self.session.name}. Leg de cd op de scanner en kies Scan binnenring.")
        return True

    def do_close(self):
        if self.session is None or self.busy:
            return
        session.close(self.session)
        self.status.set(f"Sessie afgesloten: {self.session.name}")
        self.session, self.last = None, None
        self.set_busy(False)
        self.show("")
        self.show_session()

    def do_reopen(self):
        """Een eerdere sessie weer openen, om fouten te verbeteren of een scan toe te voegen."""
        if self.busy:
            return
        d = filedialog.askdirectory(title="Welke sessie (map van een cd) openen?",
                                    initialdir=self.out_dir.get() or str(Path.home()), mustexist=True)
        if not d:
            return
        folder = Path(d)
        if self.session is not None and self.session != folder:
            session.close(self.session)
        session.reopen(folder)
        self.session, self.last = folder, None
        self.set_busy(False)
        self.show_session()
        from . import review
        j = review.latest_json(folder)
        if j is None:
            self.show("")
            self.status.set(f"Sessie geopend: {folder.name} (nog geen uitslag; scan de cd).")
            return
        txt = j.with_suffix(".txt")
        self.show(txt.read_text(encoding="utf-8-sig") if txt.is_file() else "")
        self.status.set(f"Sessie geopend: {folder.name}. Uitslag {j.name} staat klaar om na te kijken.")
        self.do_review(j)

    def _ensure_session(self, initial: str = "") -> bool:
        return self.session is not None or self.do_new(initial)

    def do_settings(self):
        """Instellingen: waar de sessies komen, de resolutie en NAPS2."""
        w = tk.Toplevel(self.root)
        w.title("Instellingen")
        w.transient(self.root)
        w.resizable(False, False)
        f = ttk.Frame(w, padding=12)
        f.pack(fill="both", expand=True)
        out = tk.StringVar(value=self.out_dir.get())
        dpi = tk.StringVar(value=self.dpi.get())
        exe = tk.StringVar(value=self.s.get("naps2", ""))
        prof = tk.StringVar(value=self.s.get("profile", naps2.PROFILE))

        def pick(var, folder=True):
            d = (filedialog.askdirectory(initialdir=var.get() or str(Path.home()), parent=w) if folder else
                 filedialog.askopenfilename(filetypes=[("NAPS2.Console.exe", "NAPS2.Console.exe")], parent=w))
            if d:
                var.set(d)

        ttk.Label(f, text="Opslaan in (elke cd krijgt hier een eigen map):").grid(row=0, column=0, columnspan=2, sticky="w")
        ttk.Entry(f, textvariable=out, width=60).grid(row=1, column=0, sticky="we")
        ttk.Button(f, text="Kiezen…", command=lambda: pick(out)).grid(row=1, column=1, padx=(6, 0))
        ttk.Label(f, text="Resolutie (dpi, 4800 leest het best):").grid(row=2, column=0, sticky="w", pady=(12, 0))
        ttk.Combobox(f, textvariable=dpi, values=DPI_CHOICES, width=8, state="readonly").grid(row=3, column=0, sticky="w")
        ttk.Label(f, text="NAPS2.Console.exe (leeg = zelf zoeken):").grid(row=4, column=0, sticky="w", pady=(12, 0))
        ttk.Entry(f, textvariable=exe, width=60).grid(row=5, column=0, sticky="we")
        ttk.Button(f, text="Kiezen…", command=lambda: pick(exe, False)).grid(row=5, column=1, padx=(6, 0))
        ttk.Label(f, text="NAPS2-profiel:").grid(row=6, column=0, sticky="w", pady=(12, 0))
        ttk.Entry(f, textvariable=prof, width=30).grid(row=7, column=0, sticky="w")
        ttk.Button(f, text="Hoe maak ik het profiel?",
                   command=lambda: messagebox.showinfo("NAPS2-profiel", PROFILE_HELP, parent=w)).grid(row=7, column=1, padx=(6, 0))

        def ok():
            self.out_dir.set(out.get())
            self.dpi.set(dpi.get())
            self.s.update(naps2=exe.get().strip(), profile=prof.get().strip() or naps2.PROFILE)
            self.remember()
            self.check_naps2()
            w.destroy()

        bb = ttk.Frame(f)
        bb.grid(row=8, column=0, columnspan=2, sticky="e", pady=(16, 0))
        ttk.Button(bb, text="Annuleren", command=w.destroy).pack(side="right")
        ttk.Button(bb, text="OK", command=ok, style="Accent.TButton").pack(side="right", padx=6)
        return w

    # ---------------------------------------------------------------- hulp
    def show(self, s: str) -> None:
        self.text.delete("1.0", "end")
        self.text.insert("1.0", s)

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
        self.btn_scan.config(state="disabled" if b else "normal")
        self.btn_scan2.config(state="disabled" if b or self.last is None else "normal")

    # ---------------------------------------------------------------- acties
    def _naps2_ready(self):
        """(exe, profiel) als scannen kan, anders None (en de gebruiker weet waarom)."""
        exe = naps2.find_console(self.s.get("naps2", ""))
        if exe is None:
            if messagebox.askyesno("NAPS2 niet gevonden",
                                   "NAPS2.Console.exe is niet gevonden. Zelf aanwijzen?"):
                f = filedialog.askopenfilename(filetypes=[("NAPS2.Console.exe", "NAPS2.Console.exe")])
                if f:
                    self.s["naps2"] = f
                    self.remember()
                    self.check_naps2()
            return None
        prof = self.s.get("profile", naps2.PROFILE)
        pc = naps2.check_profile(prof)
        if not pc.found or pc.max_quality is False:
            messagebox.showwarning("NAPS2-profiel", pc.note + "\n\n" + PROFILE_HELP)
            return None
        return exe, prof

    def do_scan2(self):
        if self.session is None:
            return
        ready = self._naps2_ready()
        if not ready or self.last is None:
            return
        if not messagebox.askokcancel(
                "Tweede scan",
                "Draai de cd een kwartslag, met dezelfde kant naar beneden, en leg hem weer in de hoek "
                "van de glasplaat. Zo valt het licht anders op de gravures.\n\nKlaar om te scannen?"):
            return
        self.remember()
        self.start(self._scan_job, *ready, int(self.dpi.get()), True)

    def do_scan(self):
        ready = self._naps2_ready()
        if not ready or not self._ensure_session():
            return
        self.remember()
        self.start(self._scan_job, *ready, int(self.dpi.get()))

    def do_review(self, json_path: Path | None = None):
        """Het nakijkscherm: de laatste uitslag, of een eerdere die je kiest."""
        from . import review

        if json_path is None and self.last is not None:
            json_path = self.last.txt.with_suffix(".json")
        if json_path is None and self.session is not None:
            json_path = review.latest_json(self.session)
        if json_path is None:
            f = filedialog.askopenfilename(title="Welke uitslag nakijken?",
                                           initialdir=str(self.session or self.out_dir.get()),
                                           filetypes=[("Uitslag", "binnenring-*.json")])
            if not f:
                return
            json_path = Path(f)
        try:
            review.open_review(self.root, json_path)
        except (OSError, ValueError, KeyError) as e:
            messagebox.showerror("Nakijken", f"Kan deze uitslag niet openen: {e}")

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

    def _scan_job(self, exe, prof, dpi, second=False):
        out_dir = Path(self.out_dir.get())
        tmp = self.session / "_scan.png"
        n = 2 if second else 1
        self.q.put(("waiting", f"Scan {n}: de scanner werkt op {dpi} dpi (dit kan een paar minuten duren)"))
        t0 = time.monotonic()
        try:
            naps2.scan(exe, tmp, dpi, profile=prof)
        finally:
            self.q.put(("waiting", None))
        secs = time.monotonic() - t0
        real = pipeline.dpi_from_size(tmp, naps2.SCAN_MM)
        src = f"NAPS2, profiel '{prof}', gevraagd {dpi} dpi, scannen {secs:.0f} s"
        if second:
            res = pipeline.add_scan(self.last, tmp, dpi=real, source=src, move_scan=True,
                                    progress=self._progress, reader=self._get_reader())
        else:
            res = pipeline.process(tmp, out_dir, dpi=real, source=src, folder=self.session,
                                   move_scan=True, progress=self._progress, reader=self._get_reader())
        tmp.unlink(missing_ok=True)
        self.q.put(("result", res))

    def set_waiting(self, msg):
        """Tijdens het wachten op de scanner: een bewegende balk en de verstreken tijd, zodat
        te zien is dat er iets gebeurt."""
        if msg:
            self.wait_msg, self.wait_t0 = msg, time.monotonic()
            self.pb.config(mode="indeterminate")
            self.pb.start(20)
            self._tick()
        else:
            self.wait_msg = None
            self.pb.stop()
            self.pb.config(mode="determinate")
            self.pb["value"] = 0

    def _tick(self):
        if getattr(self, "wait_msg", None):
            s = int(time.monotonic() - self.wait_t0)
            self.status.set(f"{self.wait_msg}… {s // 60}:{s % 60:02d}")
            self.root.after(1000, self._tick)

    def poll(self):
        try:
            while True:
                kind, val = self.q.get_nowait()
                if kind == "waiting":
                    self.set_waiting(val)
                elif kind == "progress":
                    self.status.set(val[0])
                    self.pb["value"] = val[1]
                elif kind == "result":
                    self.last = val
                    self.show(val.text.replace("\r\n", "\n"))
                    self.status.set(f"Klaar: {val.txt}")
                    if len(val.scans) > 1:
                        self.status.set(f"Klaar (2 scans samengevoegd): {val.txt}")
                    # Meteen nakijken: scan links, gelezen tekst rechts.
                    self.do_review(val.txt.with_suffix(".json"))
                elif kind == "error":
                    self.status.set("Mislukt.")
                    messagebox.showerror("Mislukt", val)
                elif kind == "done":
                    self.set_busy(False)
        except queue.Empty:
            pass
        self.root.after(100, self.poll)


def main():
    root = tk.Tk()
    # Windows 11-uiterlijk (Fluent): het Sun Valley-thema; zonder dat pakket het gewone thema.
    try:
        import sv_ttk
        sv_ttk.set_theme("light")
    except Exception:  # noqa: BLE001
        try:
            ttk.Style().theme_use("vista")
        except tk.TclError:
            pass
    App(root)
    root.mainloop()
