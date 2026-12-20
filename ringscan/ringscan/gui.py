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

from . import __version__, discogs, match, naps2, pipeline, session

DPI_CHOICES = ["1200", "2400", "3200", "4800"]


def _settings_file() -> Path:
    base = Path(os.environ.get("APPDATA") or Path.home() / ".config")
    return base / "ringscan" / "settings.json"


def load_settings() -> dict:
    s = {"dpi": "4800", "out_dir": str(Path.home() / "Documents" / "CD-binnenring"),
         "naps2": "", "profile": naps2.PROFILE,
         "dump": "D:\\discogs" if Path("D:/discogs").is_dir() else ""}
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


VERDICT = {"gevonden": "gevonden", "waarschijnlijk": "waarschijnlijk gevonden (mould-code wijkt af)", "gelijk": "gevonden, meerdere uitgaven met dezelfde ring",
           "kandidaten": "mogelijke kandidaten", "geen": "geen match", "leeg": "niets om te zoeken"}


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

        top = ttk.Frame(root, padding=10)
        top.pack(fill="x")
        ttk.Label(top, text="Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, "
                            "tegen beide randen. Deksel dicht.", wraplength=780).grid(row=0, column=0, columnspan=4, sticky="w")

        ttk.Label(top, text="Sessie (cd):").grid(row=1, column=0, sticky="w", pady=(8, 0))
        sf = ttk.Frame(top)
        sf.grid(row=1, column=1, sticky="we", pady=(8, 0))
        self.sess_text = tk.StringVar()
        ttk.Label(sf, textvariable=self.sess_text, font=("Segoe UI", 10, "bold")).pack(side="left")
        self.btn_close = ttk.Button(sf, text="Sessie afsluiten", command=self.do_close, state="disabled")
        self.btn_close.pack(side="right")
        ttk.Button(sf, text="Sessie openen…", command=self.do_reopen).pack(side="right", padx=4)
        ttk.Button(sf, text="Nieuwe sessie…", command=self.do_new).pack(side="right")
        ttk.Label(top, text="Resolutie (dpi):").grid(row=1, column=2, sticky="e", padx=(12, 4), pady=(8, 0))
        self.dpi = tk.StringVar(value=self.s["dpi"])
        ttk.Combobox(top, textvariable=self.dpi, values=DPI_CHOICES, width=6, state="readonly").grid(row=1, column=3, sticky="w", pady=(8, 0))

        ttk.Label(top, text="Uitvoermap:").grid(row=2, column=0, sticky="w", pady=(6, 0))
        self.out_dir = tk.StringVar(value=self.s["out_dir"])
        ttk.Entry(top, textvariable=self.out_dir).grid(row=2, column=1, columnspan=2, sticky="we", pady=(6, 0))
        ttk.Button(top, text="Kiezen…", command=self.pick_out).grid(row=2, column=3, sticky="w", pady=(6, 0))
        ttk.Label(top, text="Discogs-dump:").grid(row=3, column=0, sticky="w", pady=(6, 0))
        self.dump = tk.StringVar(value=self.s.get("dump", ""))
        ttk.Entry(top, textvariable=self.dump).grid(row=3, column=1, columnspan=2, sticky="we", pady=(6, 0))
        ttk.Button(top, text="Kiezen…", command=self.pick_dump).grid(row=3, column=3, sticky="w", pady=(6, 0))
        self.dump_note = tk.StringVar()
        ttk.Label(top, textvariable=self.dump_note, foreground="#555").grid(row=4, column=1, columnspan=2, sticky="w")
        self.btn_index = ttk.Button(top, text="Index maken", command=self.do_index)
        self.btn_index.grid(row=4, column=3, sticky="w", pady=(2, 0))
        top.columnconfigure(1, weight=1)

        bar = ttk.Frame(root, padding=(10, 0))
        bar.pack(fill="x")
        self.btn_scan = ttk.Button(bar, text="Scan binnenring", command=self.do_scan)
        self.btn_scan.pack(side="left")
        self.btn_open = ttk.Button(bar, text="Bestaande scan lezen…", command=self.do_open)
        self.btn_open.pack(side="left", padx=6)
        ttk.Separator(bar, orient="vertical").pack(side="left", fill="y", padx=6)
        self.btn_scan2 = ttk.Button(bar, text="Tweede scan (zelfde cd)", command=self.do_scan2, state="disabled")
        self.btn_scan2.pack(side="left")
        self.btn_open2 = ttk.Button(bar, text="Tweede bestaande scan…", command=self.do_open2, state="disabled")
        self.btn_open2.pack(side="left", padx=6)
        ttk.Separator(bar, orient="vertical").pack(side="left", fill="y", padx=6)
        self.btn_zoek = ttk.Button(bar, text="Zoek op Discogs", command=self.do_zoek, state="disabled")
        self.btn_zoek.pack(side="left")
        self.btn_zoek_txt = ttk.Button(bar, text="Uitslag zoeken…", command=self.do_zoek_txt)
        self.btn_zoek_txt.pack(side="left", padx=6)
        self.btn_folder = ttk.Button(bar, text="Map openen", command=lambda: self.session and open_path(self.session), state="disabled")
        self.btn_folder.pack(side="right")
        self.btn_review = ttk.Button(bar, text="Nakijken…", command=self.do_review)
        self.btn_review.pack(side="right", padx=(6, 0))
        self.btn_img = ttk.Button(bar, text="Gelezen ring bekijken", command=lambda: self.last and self.last.image and open_path(self.last.image), state="disabled")
        self.btn_img.pack(side="right", padx=6)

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
        self.check_dump()
        self.dump.trace_add("write", lambda *_: self.check_dump())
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
        for w in (self.btn_img,):
            w.config(state="disabled")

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

    # ---------------------------------------------------------------- hulp
    def show(self, s: str) -> None:
        self.text.delete("1.0", "end")
        self.text.insert("1.0", s)

    def pick_out(self):
        d = filedialog.askdirectory(initialdir=self.out_dir.get() or str(Path.home()))
        if d:
            self.out_dir.set(d)

    def pick_dump(self):
        d = filedialog.askdirectory(initialdir=self.dump.get() or str(Path.home()),
                                    title="Map met de Discogs-dump (cd_releases.jsonl of discogs_…_releases.xml.gz)")
        if d:
            self.dump.set(d)
            self.remember()

    def dump_state(self) -> str:
        d = self.dump.get().strip()
        if not d or not Path(d).is_dir():
            return "geen-dump"
        return discogs.index_status(Path(d))[0]

    def check_dump(self) -> str:
        st = self.dump_state()
        info = discogs.index_status(Path(self.dump.get().strip()))[1] if st in ("ok", "verouderd") else None
        self.dump_note.set({
            "geen-dump": "Geen Discogs-dump in deze map: zoeken op Discogs kan niet.",
            "geen": "Nog geen zoekindex. Klik 'Index maken' (eenmalig per dump, ± een uur).",
            "verouderd": "De zoekindex hoort bij een oudere dump. Klik 'Index maken'.",
            "ok": (f"Zoekindex klaar ({info.releases:_} cd-uitgaven, {info.built}). ".replace("_", ".") +
                   "Na elke scan wordt automatisch gezocht." if info else ""),
        }[st])
        if not self.busy:
            self.btn_index.config(state="disabled" if st == "geen-dump" else "normal")
            has = self.session is not None or self.last is not None
            self.btn_zoek.config(state="normal" if st == "ok" and has else "disabled")
            self.btn_zoek_txt.config(state="normal" if st == "ok" else "disabled")
        return st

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
        self.s.update(dpi=self.dpi.get(), out_dir=self.out_dir.get(), dump=self.dump.get())
        try:
            save_settings(self.s)
        except OSError:
            pass

    def set_busy(self, b: bool):
        self.busy = b
        for w in (self.btn_scan, self.btn_open):
            w.config(state="disabled" if b else "normal")
        second = "disabled" if b or self.last is None else "normal"
        for w in (self.btn_scan2, self.btn_open2):
            w.config(state=second)
        if b:
            for w in (self.btn_index, self.btn_zoek, self.btn_zoek_txt):
                w.config(state="disabled")
        else:
            self.check_dump()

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

    def do_open2(self):
        if self.last is None:
            return
        f = filedialog.askopenfilename(filetypes=[("Scans", "*.png *.tif *.tiff *.bmp *.jpg *.jpeg"), ("Alle bestanden", "*.*")])
        if f:
            self.start(self._file_job, Path(f), True)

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
            review.open_review(self.root, json_path, on_save=self._after_review_save)
        except (OSError, ValueError, KeyError) as e:
            messagebox.showerror("Nakijken", f"Kan deze uitslag niet openen: {e}")

    def do_open(self):
        f = filedialog.askopenfilename(filetypes=[("Scans", "*.png *.tif *.tiff *.bmp *.jpg *.jpeg"), ("Alle bestanden", "*.*")])
        if not f or not self._ensure_session(Path(f).stem):
            return
        self.remember()
        self.start(self._file_job, Path(f))

    def do_index(self):
        d = Path(self.dump.get().strip())
        if not messagebox.askokcancel(
                "Discogs-index maken",
                f"De zoekindex wordt gemaakt in {d}.\n\nDat duurt ongeveer een uur en kost ± 1 GB "
                "schijfruimte. Daarna is zoeken een kwestie van seconden. Doorgaan?"):
            return
        self.remember()
        self.start(self._index_job, d)

    def _index_job(self, d: Path):
        info = discogs.build_index(d, self._progress)
        self.q.put(("info", f"Discogs-index klaar: {info.releases:_} cd-uitgaven.".replace("_", ".")))

    def do_zoek(self):
        """De sessiemap (opnieuw) zoeken: de nagekeken uitslag als die er is."""
        folder = self.session or (self.last.folder if self.last is not None else None)
        if folder is not None:
            self.start(self._zoek_job, folder, True)

    def do_zoek_txt(self):
        f = filedialog.askopenfilename(title="Welke uitslag zoeken op Discogs?", initialdir=str(self.session or self.out_dir.get()),
                                       filetypes=[("Uitslag", "binnenring*.json binnenring*.txt"),
                                                  ("Alle bestanden", "*.*")])
        if f:
            self.start(self._zoek_job, Path(f), True)

    def _after_review_save(self, json_path: Path):
        """Na Opslaan in het nakijkscherm: de nagekeken tekst opzoeken."""
        if self.dump_state() != "ok":
            return
        if self.busy:
            self.status.set("Nagekeken tekst opgeslagen; zoek straks met 'Zoek op Discogs'.")
            return
        self.start(self._zoek_job, json_path, True)

    def _zoek_job(self, txt: Path, alone: bool):
        s, out = match.search_file(Path(self.dump.get().strip()), txt, self._progress)
        self.q.put(("discogs", (s, out, alone)))

    def _after_read(self, res):
        """Na het lezen meteen op Discogs zoeken, als de index er is."""
        if self.dump_state() == "ok" and res.lines:
            js = res.txt.with_suffix(".json")
            self._zoek_job(js if js.exists() else res.txt, False)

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
        self._progress(f"Scan {n}: scannen op {dpi} dpi (dit kan een paar minuten duren)…", 0.0)
        t0 = time.monotonic()
        naps2.scan(exe, tmp, dpi, profile=prof)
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
        self._after_read(res)

    def _file_job(self, path: Path, second=False):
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
        if second:
            res = pipeline.add_scan(self.last, path, dpi=dpi, progress=self._progress, reader=self._get_reader())
        else:
            res = pipeline.process(path, Path(self.out_dir.get()), dpi=dpi, folder=self.session,
                                   progress=self._progress, reader=self._get_reader())
        self.q.put(("result", res))
        self._after_read(res)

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
                    if len(val.scans) > 1:
                        self.status.set(f"Klaar (2 scans samengevoegd): {val.txt}")
                    # Meteen nakijken: scan links, gelezen tekst rechts.
                    self.do_review(val.txt.with_suffix(".json"))
                    self.btn_img.config(state="normal")
                elif kind == "discogs":
                    srch, out, alone = val
                    rep = out.read_text(encoding="utf-8-sig").replace("\r\n", "\n")
                    if alone:
                        self.show(rep)
                    else:
                        self.text.insert("end", "\n" + rep)
                        self.text.see("end")
                    self.status.set(f"Discogs: {VERDICT.get(srch.verdict, srch.verdict)} ({out})")
                    self.pb["value"] = 1.0
                elif kind == "info":
                    self.status.set(val)
                    self.pb["value"] = 1.0
                elif kind == "error":
                    self.status.set("Mislukt.")
                    messagebox.showerror("Mislukt", val)
                elif kind == "ask_dpi":
                    from tkinter import simpledialog
                    v = simpledialog.askinteger("Resolutie", "Met hoeveel dpi is deze scan gemaakt?",
                                                initialvalue=4800, minvalue=300, maxvalue=12800)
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
