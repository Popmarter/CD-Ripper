"""Het venster, volgens ontwerp A (zie design/DESIGN.md): één cd tegelijk, in drie stappen.

  1. Cd en naam      – een nieuwe sessie (eigen map) voor deze cd
  2. Scannen         – NAPS2 scant de binnenring, de app leest de tekst
  3. Controleren     – de hele ring als strook, eronder de gevonden codes om te verbeteren;
                       "Opslaan en afsluiten" bewaart alles en sluit de cd af

De kern (scannen, lezen, opslaan) zit in naps2.py, pipeline.py, session.py en review.py."""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
import webbrowser
import tkinter as tk
import tkinter.font as tkfont
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from PIL import Image, ImageOps, ImageTk

from . import __version__, discogs, match, naps2, pipeline, review, session

DPI_CHOICES = ["1200", "2400", "3200", "4800"]

# Kleuren uit DESIGN.md (Fluent 2, licht)
BG = "#F3F3F3"
CARD = "#FFFFFF"
LINE = "#E5E5E5"
TEXT = "#1B1B1B"
TEXT2 = "#616161"
ACCENT = "#0F6CBD"
OK_FG, OK_BG = "#0E7A0D", "#F1FAF1"
CHK_FG, CHK_BG = "#BC4B09", "#FFF9F5"
ADD_FG, ADD_BG = "#616161", "#FAFAFA"
SEL_BG = "#EFF6FC"


# Soort per code: korte knop-tekst en één vaste regel uitleg (geen keuzelijst, geen wisselende hoogte).
KIND_SHORT = {
    "Matrix / Runout": ("Matrix", "Nummer in de spiegelende rand, bijv. 827 709-2 01 of MADE IN GERMANY BY PMDC"),
    "Mastering SID Code": ("Mastering", "IFPI L… in de spiegelende rand bij de matrix, bijv. IFPI L002"),
    "Mould SID Code": ("Mould", "IFPI zonder L, in het doorzichtige plastic rond het gat, bijv. IFPI 0164"),
    "Pressing Plant ID": ("Plant ID", "Code van de perserij, los van de matrix (staat niet op elke cd)"),
    "Other": ("Other", "Overige tekst op de binnenring"),
}


def _settings_file() -> Path:
    base = Path(os.environ.get("APPDATA") or Path.home() / ".config")
    return base / "ringscan" / "settings.json"


def load_settings() -> dict:
    s = {"dpi": "4800", "out_dir": str(Path.home() / "Documents" / "CD-binnenring"),
         "naps2": "", "profile": naps2.PROFILE, "dump": r"D:\discogs"}
    try:
        s.update(json.loads(_settings_file().read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass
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


def _pick_font(*names: str) -> str:
    have = set(tkfont.families())
    return next((n for n in names if n in have), names[-1])


class App:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.s = load_settings()
        self.q: queue.Queue = queue.Queue()
        self.busy = False
        self.reader = None
        self.session: Path | None = None
        self.last = None  # pipeline.Result van de laatste lezing (nodig voor een tweede scan)
        self.json_path: Path | None = None
        self.data: dict = {}
        self.fields: list[dict] = []
        self.dirty = False
        self.saved_at = ""
        self.step = 1
        self.wait_msg = None

        self.ui = _pick_font("Segoe UI Variable Text", "Segoe UI", "Inter", "DejaVu Sans", "TkDefaultFont")
        self.mono = _pick_font("Cascadia Mono", "Consolas", "DejaVu Sans Mono", "Courier New")
        st = ttk.Style()
        st.configure("Title.TLabel", font=(self.ui, 16, "bold"))
        st.configure("H.TLabel", font=(self.ui, 12, "bold"))
        st.configure("Cap.TLabel", foreground=TEXT2)
        st.configure("Big.Accent.TButton", font=(self.ui, 11, "bold"), padding=(18, 8))

        root.title(f"CD-binnenring {__version__}")
        root.geometry("1180x800")
        root.minsize(900, 620)
        root.bind("<Control-s>", lambda e: self.save(close=False))

        # ---- kopbalk: de cd
        head = ttk.Frame(root, padding=(20, 14, 20, 6))
        head.pack(fill="x")
        self.title = tk.StringVar()
        ttk.Label(head, textvariable=self.title, style="Title.TLabel").pack(side="left")
        self.chip = tk.Label(head, text="", font=(self.ui, 9), padx=8, pady=1)
        self.chip.pack(side="left", padx=10)
        menu = tk.Menu(root, tearoff=False)
        menu.add_command(label="Eerdere cd openen…", command=self.do_reopen)
        menu.add_command(label="Map van deze cd openen", command=lambda: self.session and open_path(self.session))
        menu.add_separator()
        menu.add_command(label="Instellingen…", command=self.do_settings)
        self.menu = menu
        mb = ttk.Button(head, text="⋯", width=3, command=lambda: menu.tk_popup(mb.winfo_rootx(), mb.winfo_rooty() + mb.winfo_height()))
        mb.pack(side="right")
        self.btn_new = ttk.Button(head, text="Nieuwe cd", command=self.do_new)
        self.btn_new.pack(side="right", padx=8)
        self.saved = tk.StringVar()
        ttk.Label(head, textvariable=self.saved, style="Cap.TLabel").pack(side="right", padx=8)

        # ---- de drie stappen
        steps = ttk.Frame(root, padding=(20, 4, 20, 12))
        steps.pack(fill="x")
        self.step_tiles = []
        for i, name in enumerate(("Cd en naam", "Scannen", "Controleren en opslaan", "Zoeken op Discogs")):
            t = tk.Frame(steps, background=CARD, highlightthickness=1, highlightbackground=LINE)
            t.pack(side="left", fill="x", expand=True, padx=(0 if i == 0 else 8, 0))
            dot = tk.Label(t, text=str(i + 1), width=2, font=(self.ui, 10, "bold"), background=LINE, foreground=TEXT2)
            dot.pack(side="left", padx=(12, 8), pady=10)
            lab = tk.Label(t, text=name, font=(self.ui, 11), background=CARD, foreground=TEXT2)
            lab.pack(side="left")
            extra = tk.Label(t, text="", font=(self.ui, 9), background=CARD, foreground=TEXT2)
            extra.pack(side="left", padx=6)
            self.step_tiles.append((t, dot, lab, extra))

        # ---- inhoud (wisselt per stap) en onderbalk
        self.body = ttk.Frame(root, padding=(20, 0, 20, 0))
        self.body.pack(fill="both", expand=True)
        self.foot = tk.Frame(root, background="#FAFAFA", highlightthickness=1, highlightbackground=LINE)
        self.foot.pack(fill="x", side="bottom")

        self.show_step1()
        root.protocol("WM_DELETE_WINDOW", self.on_quit)
        root.after(100, self.poll)

    # ================================================================ algemeen
    def clear(self):
        for w in (*self.body.winfo_children(), *self.foot.winfo_children()):
            w.destroy()

    def set_step(self, n: int, extra: dict | None = None):
        self.step = n
        for i, (t, dot, lab, ex) in enumerate(self.step_tiles, start=1):
            if i < n:
                t.config(highlightbackground=LINE, highlightthickness=1)
                dot.config(text="✓", background=OK_FG, foreground="white")
                lab.config(foreground=TEXT)
            elif i == n:
                t.config(highlightbackground=ACCENT, highlightthickness=2)
                dot.config(text=str(i), background=ACCENT, foreground="white")
                lab.config(foreground=TEXT)
            else:
                t.config(highlightbackground=LINE, highlightthickness=1)
                dot.config(text=str(i), background=LINE, foreground=TEXT2)
                lab.config(foreground=TEXT2)
            ex.config(text=(extra or {}).get(i, ""))
        self.update_head()

    def update_head(self):
        if self.session is None:
            self.title.set("Nieuwe cd")
            self.chip.config(text="")
        else:
            self.title.set(session.label(self.session))
            self.chip.config(text="Sessie open", background=OK_BG, foreground=OK_FG)
        self.saved.set(self.saved_at)

    def card(self, parent, **pack) -> tk.Frame:
        c = tk.Frame(parent, background=CARD, highlightthickness=1, highlightbackground=LINE)
        c.pack(**({"fill": "x"} | pack))
        return c

    def remember(self):
        try:
            save_settings(self.s)
        except OSError:
            pass

    def confirm_discard(self) -> bool:
        if not self.dirty:
            return True
        ans = messagebox.askyesnocancel("Niet opgeslagen", "De codes van deze cd zijn nog niet opgeslagen. Nu opslaan?")
        if ans is None:
            return False
        if ans:
            self.save(close=False, ask=False)
        return True

    def on_quit(self):
        if self.busy and not messagebox.askyesno("Bezig", "De app is nog bezig. Toch afsluiten?"):
            return
        if not self.confirm_discard():
            return
        self.root.destroy()

    # ================================================================ stap 1: cd en naam
    def show_step1(self, note: str = ""):
        self.clear()
        self.session, self.last, self.json_path, self.fields, self.dirty, self.saved_at = None, None, None, [], False, ""
        self.set_step(1)
        c = self.card(self.body, pady=(0, 0))
        inner = tk.Frame(c, background=CARD, padx=28, pady=24)
        inner.pack(fill="x")
        if note:
            tk.Label(inner, text=note, background=OK_BG, foreground=OK_FG, font=(self.ui, 10), padx=10, pady=6,
                     anchor="w", justify="left").pack(fill="x", pady=(0, 16))
        tk.Label(inner, text="Welke cd ga je scannen?", font=(self.ui, 14, "bold"), background=CARD,
                 foreground=TEXT).pack(anchor="w")
        tk.Label(inner, text="Geef de cd een naam, bijvoorbeeld artiest – titel. De app maakt er een eigen map voor in "
                             f"{self.s['out_dir']}.", font=(self.ui, 10), background=CARD, foreground=TEXT2,
                 wraplength=760, justify="left").pack(anchor="w", pady=(4, 14))
        row = tk.Frame(inner, background=CARD)
        row.pack(fill="x")
        self.name = tk.StringVar()
        e = ttk.Entry(row, textvariable=self.name, font=(self.ui, 12), width=48)
        e.pack(side="left")
        e.bind("<Return>", lambda ev: self.start_session())
        ttk.Button(row, text="Volgende", style="Big.Accent.TButton", command=self.start_session).pack(side="left", padx=10)
        e.focus_set()
        tk.Label(inner, text="Een eerdere cd verbeteren? Kies ⋯ → Eerdere cd openen.", font=(self.ui, 9),
                 background=CARD, foreground=TEXT2).pack(anchor="w", pady=(18, 0))

    def start_session(self):
        name = self.name.get().strip()
        if not name:
            messagebox.showinfo("Naam", "Geef de cd eerst een naam.")
            return
        out = Path(self.s["out_dir"])
        try:
            self.session = session.new(out, name)
        except OSError as e:
            messagebox.showerror("Nieuwe cd", f"Kan de map niet maken in {out}:\n{e}\n\nKies een andere map bij ⋯ → Instellingen.")
            self.session = None
            return
        self.show_step2()

    def do_new(self):
        if self.busy or not self.confirm_discard():
            return
        if self.session is not None:
            session.close(self.session)
        self.show_step1()

    def do_reopen(self):
        if self.busy or not self.confirm_discard():
            return
        d = filedialog.askdirectory(title="Welke cd (map) openen?", initialdir=self.s["out_dir"], mustexist=True)
        if not d:
            return
        if self.session is not None and self.session != Path(d):
            session.close(self.session)
        self.session = Path(d)
        session.reopen(self.session)
        self.last, self.dirty, self.saved_at = None, False, ""
        j = review.latest_json(self.session)
        if j is None:
            self.show_step2()
        else:
            self.show_step3(j)

    # ================================================================ stap 2: scannen
    def show_step2(self, second: bool = False):
        self.clear()
        self.set_step(2)
        c = self.card(self.body)
        inner = tk.Frame(c, background=CARD, padx=28, pady=24)
        inner.pack(fill="x")
        if second:
            msg = ("Tweede scan: draai de cd een kwartslag, met dezelfde kant naar beneden, en leg hem weer in de hoek "
                   "van de glasplaat. Zo valt het licht anders op de gravures.")
        else:
            msg = ("Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, tegen beide randen. "
                   "Deksel dicht.")
        tk.Label(inner, text="Scan de binnenring", font=(self.ui, 14, "bold"), background=CARD, foreground=TEXT).pack(anchor="w")
        tk.Label(inner, text=msg, font=(self.ui, 11), background=CARD, foreground=TEXT, wraplength=820,
                 justify="left").pack(anchor="w", pady=(6, 4))
        tk.Label(inner, text=f"{self.s['dpi']} dpi · dit duurt een paar minuten (scanner) en ± een halve minuut (lezen).",
                 font=(self.ui, 9), background=CARD, foreground=TEXT2).pack(anchor="w", pady=(0, 16))
        self.btn_scan = ttk.Button(inner, text="Scan binnenring", style="Big.Accent.TButton",
                                   command=lambda: self.do_scan(second))
        self.btn_scan.pack(anchor="w")
        self.status = tk.StringVar()
        self.pb = ttk.Progressbar(inner, maximum=1.0)
        tk.Label(inner, textvariable=self.status, font=(self.ui, 10), background=CARD, foreground=TEXT2).pack(anchor="w", pady=(16, 4))
        self.pb.pack(fill="x")
        if second or self.json_path is not None:
            fb = tk.Frame(self.foot, background="#FAFAFA", padx=20, pady=10)
            fb.pack(fill="x")
            ttk.Button(fb, text="Terug naar controleren", command=lambda: self.show_step3(self.json_path)).pack(side="left")

    def _naps2_ready(self):
        exe = naps2.find_console(self.s.get("naps2", ""))
        if exe is None:
            messagebox.showwarning("NAPS2 niet gevonden",
                                   "NAPS2.Console.exe is niet gevonden. Installeer NAPS2 (naps2.com) of wijs het "
                                   "programma aan bij ⋯ → Instellingen.")
            return None
        prof = self.s.get("profile", naps2.PROFILE)
        pc = naps2.check_profile(prof)
        if not pc.found or pc.max_quality is False:
            messagebox.showwarning("NAPS2-profiel", pc.note + "\n\n" + PROFILE_HELP)
            return None
        return exe, prof

    def do_scan(self, second=False):
        if self.busy or self.session is None:
            return
        ready = self._naps2_ready()
        if not ready:
            return
        self.busy = True
        self.btn_scan.config(state="disabled")
        self.btn_new.config(state="disabled")
        threading.Thread(target=self._wrap, args=(self._scan_job, *ready, int(self.s["dpi"]), second),
                         daemon=True).start()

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
        tmp = self.session / "_scan.png"
        self.q.put(("waiting", f"De scanner werkt op {dpi} dpi"))
        t0 = time.monotonic()
        try:
            naps2.scan(exe, tmp, dpi, profile=prof)
        finally:
            self.q.put(("waiting", None))
        secs = time.monotonic() - t0
        real = pipeline.dpi_from_size(tmp, naps2.SCAN_MM)
        src = f"NAPS2, profiel '{prof}', gevraagd {dpi} dpi, scannen {secs:.0f} s"
        if second and self.last is not None:
            res = pipeline.add_scan(self.last, tmp, dpi=real, source=src, move_scan=True,
                                    progress=self._progress, reader=self._get_reader())
        else:
            res = pipeline.process(tmp, self.session, dpi=real, source=src, folder=self.session,
                                   move_scan=True, progress=self._progress, reader=self._get_reader())
        tmp.unlink(missing_ok=True)
        self.q.put(("result", (res, secs)))

    def set_waiting(self, msg):
        if msg:
            self.wait_msg, self.wait_t0 = msg, time.monotonic()
            self.pb.config(mode="indeterminate")
            self.pb.start(20)
            self._tick()
        else:
            self.wait_msg = None
            try:
                self.pb.stop()
                self.pb.config(mode="determinate")
                self.pb["value"] = 0
            except tk.TclError:
                pass

    def _tick(self):
        if self.wait_msg:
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
                    try:
                        self.status.set(val[0])
                        self.pb["value"] = val[1]
                    except tk.TclError:
                        pass
                elif kind == "result":
                    res, secs = val
                    self.last = res
                    self.show_step3(res.txt.with_suffix(".json"), scan_note=f"{self.s['dpi']} dpi, {int(secs) // 60}:{int(secs) % 60:02d}")
                elif kind == "discogs":
                    self.show_discogs(val)
                elif kind == "error":
                    messagebox.showerror("Mislukt", val)
                    try:
                        self.status.set("Mislukt. Probeer het opnieuw.")
                    except tk.TclError:
                        pass
                elif kind == "done":
                    self.busy = False
                    self.btn_new.config(state="normal")
                    try:
                        self.btn_scan.config(state="normal")
                    except (tk.TclError, AttributeError):
                        pass
        except queue.Empty:
            pass
        self.root.after(100, self.poll)

    # ================================================================ stap 3: controleren
    def show_step3(self, json_path: Path | None, scan_note: str = ""):
        if json_path is None:
            return
        self.clear()
        self.set_step(3, {2: scan_note} if scan_note else None)
        self.json_path = Path(json_path)
        self.data = json.loads(self.json_path.read_text(encoding="utf-8"))
        self.fields = review.load_fields(self.data)
        checked = self.json_path.with_name(self.json_path.stem + "-gecontroleerd.json")
        if checked.is_file():
            prev = json.loads(checked.read_text(encoding="utf-8"))
            stand = {r["tekst"]: r.get("stand", "rechtop") for r in self.data.get("regels", [])}
            self.fields = [{**f, "status": "", "gecontroleerd": f.get("gecontroleerd", True), "regelhoogte_mm": f.get("regelhoogte_mm", 1.5),
                            "stand": f.get("stand", stand.get(f["ocr_tekst"], "rechtop"))}
                           for f in prev.get("velden", [])]
            self.saved_at = "Eerder opgeslagen"
        self.dirty = False
        self.update_head()
        img_path = self.json_path.with_name(self.data.get("ring_ontrold", "ring-ontrold-1.png"))
        with Image.open(img_path) as im:
            ov = im.convert("L")
        self.quarter_w = ov.width
        self.base, _ = review.strip_from_overview(ov)
        self.zoom, self.inverted, self.mirror, self.flip, self.selected = 1.0, False, False, False, None

        # ---- de ring
        rc = self.card(self.body)
        tb = tk.Frame(rc, background=CARD, padx=12, pady=8)
        tb.pack(fill="x")
        tk.Label(tb, text="Binnenring", font=(self.ui, 11, "bold"), background=CARD, foreground=TEXT).pack(side="left")
        tk.Label(tb, text="hele ring vanaf 12 uur · klik een code om hem te zien · Ctrl+scrollen = zoomen",
                 font=(self.ui, 9), background=CARD, foreground=TEXT2).pack(side="left", padx=8)
        self.flip_var, self.mirror_var = tk.BooleanVar(), tk.BooleanVar()
        ttk.Checkbutton(tb, text="Op zijn kop", variable=self.flip_var, command=self.set_view).pack(side="right")
        ttk.Checkbutton(tb, text="Spiegelen", variable=self.mirror_var, command=self.set_view).pack(side="right", padx=6)
        ttk.Button(tb, text="Contrast", command=self.toggle_invert).pack(side="right", padx=6)
        ttk.Button(tb, text="Hele ring", command=self.fit).pack(side="right")
        ttk.Button(tb, text="+", width=3, command=lambda: self.set_zoom(self.zoom * 1.25)).pack(side="right", padx=4)
        ttk.Button(tb, text="−", width=3, command=lambda: self.set_zoom(self.zoom / 1.25)).pack(side="right")
        cf = tk.Frame(rc, background=CARD, padx=12)
        cf.pack(fill="x", pady=(0, 10))
        self.canvas = tk.Canvas(cf, background="#2b2b2b", highlightthickness=0, height=200)
        xs = ttk.Scrollbar(cf, orient="horizontal", command=self.canvas.xview)
        self.canvas.configure(xscrollcommand=xs.set)
        self.canvas.pack(fill="x")
        xs.pack(fill="x")
        c = self.canvas
        c.bind("<MouseWheel>", lambda e: c.xview_scroll(-3 if e.delta > 0 else 3, "units"))
        c.bind("<Button-4>", lambda e: c.xview_scroll(-3, "units"))
        c.bind("<Button-5>", lambda e: c.xview_scroll(3, "units"))
        c.bind("<Control-MouseWheel>", lambda e: self.set_zoom(self.zoom * (1.25 if e.delta > 0 else 0.8)))
        c.bind("<ButtonPress-1>", lambda e: c.scan_mark(e.x, e.y))
        c.bind("<B1-Motion>", lambda e: c.scan_dragto(e.x, e.y, gain=1))
        self._fitted = False
        c.bind("<Configure>", self._first_fit, add="+")

        # ---- de codes
        hd = ttk.Frame(self.body, padding=(0, 14, 0, 6))
        hd.pack(fill="x")
        ttk.Label(hd, text="Gevonden codes", style="H.TLabel").pack(side="left")
        self.count_ok = tk.Label(hd, font=(self.ui, 9), padx=8, background=OK_BG, foreground=OK_FG)
        self.count_ok.pack(side="left", padx=(10, 4))
        self.count_chk = tk.Label(hd, font=(self.ui, 9), padx=8, background=CHK_BG, foreground=CHK_FG)
        self.count_chk.pack(side="left")
        holder = ttk.Frame(self.body)
        holder.pack(fill="both", expand=True)
        self.list_canvas = tk.Canvas(holder, highlightthickness=0, background=BG)
        lsb = ttk.Scrollbar(holder, orient="vertical", command=self.list_canvas.yview)
        self.list_canvas.configure(yscrollcommand=lsb.set)
        self.list_canvas.pack(side="left", fill="both", expand=True)
        lsb.pack(side="right", fill="y")
        self.list_frame = tk.Frame(self.list_canvas, background=BG)
        win = self.list_canvas.create_window((0, 0), window=self.list_frame, anchor="nw")
        self.list_frame.bind("<Configure>", lambda e: self.list_canvas.configure(scrollregion=self.list_canvas.bbox("all")))
        self.list_canvas.bind("<Configure>", lambda e: self.list_canvas.itemconfigure(win, width=e.width))

        # ---- onderbalk
        fb = tk.Frame(self.foot, background="#FAFAFA", padx=20, pady=10)
        fb.pack(fill="x")
        self.btn_scan2 = ttk.Button(fb, text="Tweede scan voor meer zekerheid", command=lambda: self.show_step2(second=True),
                                    state="normal" if self.last is not None and len(self.last.scans) < 2 else "disabled")
        self.btn_scan2.pack(side="left")
        ttk.Button(fb, text="Map openen", command=lambda: self.session and open_path(self.session)).pack(side="left", padx=8)
        ttk.Button(fb, text="Zoeken op Discogs →", command=self.show_step4).pack(side="right", padx=(8, 0))
        ttk.Button(fb, text="Opslaan en afsluiten", style="Big.Accent.TButton", command=lambda: self.save(close=True)).pack(side="right")
        ttk.Button(fb, text="Opslaan", command=lambda: self.save(close=False)).pack(side="right", padx=8)

        self.build_rows()

    # ---- ring
    def _first_fit(self, event):
        if not self._fitted and event.width > 300:
            self._fitted = True
            self.root.after_idle(self.fit)

    def render(self):
        img = ImageOps.invert(self.base) if self.inverted else self.base
        if self.mirror and self.flip:
            img = ImageOps.flip(img)
        elif self.mirror:
            img = ImageOps.mirror(img)
        elif self.flip:
            img = img.rotate(180)
        w, h = max(1, int(img.width * self.zoom)), max(1, int(img.height * self.zoom))
        self.photo = ImageTk.PhotoImage(img.resize((w, h), Image.LANCZOS if self.zoom < 1 else Image.BICUBIC))
        self.canvas.delete("all")
        self.canvas.create_image(0, 0, image=self.photo, anchor="nw")
        self.canvas.configure(scrollregion=(0, 0, w, h), height=min(h, 260))
        self.draw_rects()

    def rects(self, f):
        W, H = self.base.width, self.base.height
        out = []
        for x0, y0, x1, y1 in review.strip_rects(W, H, self.quarter_w, f["straal_mm"], f.get("regelhoogte_mm") or 1.5,
                                                 f["hoek_begin"], f["hoek_lengte"]):
            if self.mirror != self.flip:
                x0, x1 = W - x1, W - x0
            if self.flip:
                y0, y1 = H - y1, H - y0
            out.append((x0, y0, x1, y1))
        return sorted(out, key=lambda r: -(r[2] - r[0]))

    def draw_rects(self):
        self.canvas.delete("rect")
        z = self.zoom
        for i, f in enumerate(self.fields):
            if f.get("straal_mm") is None:
                continue
            sel = i == self.selected
            col = ACCENT if sel else (OK_FG if self.sure(f) else CHK_FG)
            for x0, y0, x1, y1 in self.rects(f):
                self.canvas.create_rectangle(x0 * z, y0 * z, x1 * z, y1 * z, outline=col, width=3 if sel else 2, tags="rect")
                self.canvas.create_rectangle(x0 * z, y0 * z - 16, x0 * z + 16, y0 * z, fill=col, outline=col, tags="rect")
                self.canvas.create_text(x0 * z + 8, y0 * z - 8, text=str(i + 1), fill="white",
                                        font=(self.ui, 8, "bold"), tags="rect")

    def set_view(self):
        self.mirror, self.flip = self.mirror_var.get(), self.flip_var.get()
        self.render()

    def set_zoom(self, z):
        self.zoom = max(0.05, min(6.0, z))
        self.render()

    def fit(self):
        self.set_zoom(max(200, self.canvas.winfo_width()) / self.base.width)
        self.canvas.xview_moveto(0)

    def toggle_invert(self):
        self.inverted = not self.inverted
        self.render()

    def jump(self, i):
        if self.selected == i:
            return
        self.selected = i
        for k, row in self.rows.items():
            row["frame"].config(highlightbackground=ACCENT if k == i else LINE)
        f = self.fields[i]
        if f.get("straal_mm") is None:
            self.draw_rects()
            return
        stand = f.get("stand", "rechtop")
        m, fl = "gespiegeld" in stand, "op zijn kop" in stand
        changed = (m, fl) != (self.mirror, self.flip)
        self.mirror, self.flip = m, fl
        self.mirror_var.set(m)
        self.flip_var.set(fl)
        r = self.rects(f)
        if not r:
            self.render()
            return
        x0, y0, x1, y1 = r[0]
        cw = max(200, self.canvas.winfo_width())
        want = max(0.05, min(4.0, 150 / max(10, y1 - y0), 0.9 * cw / max(40, x1 - x0)))
        if changed or abs(want - self.zoom) > 0.05:
            self.zoom = want
            self.render()
        else:
            self.draw_rects()
        W, H = self.base.width * self.zoom, self.base.height * self.zoom
        cx, cy = (x0 + x1) / 2 * self.zoom, (y0 + y1) / 2 * self.zoom
        self.canvas.xview_moveto(max(0.0, (cx - cw / 2) / W))
        self.canvas.yview_moveto(max(0.0, (cy - self.canvas.winfo_height() / 2) / H))

    # ---- codes
    def sure(self, f) -> bool:
        if f.get("gecontroleerd"):
            return True
        return (not f["toegevoegd"] and f["ocr_zekerheid"] >= review.SURE
                and not str(f.get("status", "")).startswith("verschilt"))

    def counts(self):
        ok = sum(1 for f in self.fields if self.sure(f))
        chk = sum(1 for f in self.fields if not self.sure(f))
        self.count_ok.config(text=f"{ok} in orde")
        self.count_chk.config(text=f"{chk} controleren")

    def build_rows(self):
        for w in self.list_frame.winfo_children():
            w.destroy()
        self.rows = {}
        self.selected = None
        self._rebuild_pending = False

        def group(f):
            return f["soort"] if f["soort"] in review.KINDS else "Other"
        order = [(k, i, f) for k in review.KINDS for i, f in enumerate(self.fields) if group(f) == k]
        for _k, i, f in order:
            self._card(i, f)
        # Kop per soort, in vaste volgorde, met de kaarten eronder.
        for k in review.KINDS:
            hd = tk.Frame(self.list_frame, background=BG)
            hd.pack(fill="x", pady=(10, 2))
            tk.Label(hd, text=k, font=(self.ui, 11, "bold"), background=BG, foreground=TEXT).pack(side="left")
            ttk.Button(hd, text="+ Toevoegen", command=lambda k=k: self.add_field(k)).pack(side="right")
            idx = [i for (kk, i, _f) in order if kk == k]
            if not idx:
                tk.Label(self.list_frame, text="Nog niets ingevuld", font=(self.ui, 9), background=BG,
                         foreground=TEXT2).pack(anchor="w", padx=4)
            for i in idx:
                self.rows[i]["frame"].pack(fill="x", pady=3)
        self.counts()
        if hasattr(self, "photo"):
            self.draw_rects()

    def _card(self, i, f):
        """Eén code als kaart (nog niet geplaatst: build_rows zet hem onder zijn soort)."""
        color = OK_FG if self.sure(f) else CHK_FG
        fr = tk.Frame(self.list_frame, background=CARD, highlightthickness=2, highlightbackground=LINE)
        bar = tk.Frame(fr, background=color, width=4)
        bar.pack(side="left", fill="y")
        g = tk.Frame(fr, background=CARD, padx=12, pady=8)
        g.pack(side="left", fill="x", expand=True)
        g.columnconfigure(2, weight=1)
        tk.Label(g, text=f"{i + 1}", width=2, font=(self.ui, 10, "bold"), background=CARD, foreground=TEXT2).grid(row=0, column=0, padx=(0, 8))
        kind = tk.StringVar(value=f["soort"] if f["soort"] in review.KINDS else "Other")
        seg = tk.Frame(g, background=CARD)
        seg.grid(row=0, column=1, sticky="w")
        seg.configure(highlightthickness=1, highlightbackground=LINE)
        chips = {}
        for k in review.KINDS:
            lb = tk.Label(seg, text=KIND_SHORT[k][0], width=10, pady=5, font=(self.ui, 10), cursor="hand2")
            lb.pack(side="left")
            lb.bind("<Button-1>", lambda ev, k=k, kind=kind: kind.set(k))
            chips[k] = lb

        def paint(*_, kind=kind, chips=chips):
            for k, lb in chips.items():
                on = k == kind.get()
                lb.config(background=ACCENT if on else CARD, foreground="#FFFFFF" if on else TEXT)
        paint()
        kind.trace_add("write", paint)
        text = tk.StringVar(value=f["tekst"])
        e = ttk.Entry(g, textvariable=text, font=(self.mono, 13))
        e.grid(row=0, column=2, sticky="we", padx=12)
        okb = ttk.Button(g, text="✓ Klopt", width=8)
        okb.grid(row=0, column=3, padx=(0, 6))
        ttk.Button(g, text="✕", width=3, command=lambda i=i: self.remove(i)).grid(row=0, column=4)
        hint = tk.Label(g, text=KIND_SHORT.get(kind.get(), ("", ""))[1], font=(self.ui, 9), background=CARD,
                        foreground=TEXT2, anchor="w")
        hint.grid(row=1, column=1, columnspan=4, sticky="w", pady=(6, 0))
        if f["toegevoegd"]:
            info = "Zelf toegevoegd"
        else:
            state = "zeker" if self.sure(f) else "controleren"
            info = f"OCR las: {f['ocr_tekst']} · {state} ({f['ocr_zekerheid'] * 100:.0f}%)"
        info_lb = tk.Label(g, text=info, font=(self.ui, 9), background=CARD, foreground=TEXT2, anchor="w")
        info_lb.grid(row=2, column=1, columnspan=4, sticky="w", pady=(2, 0))

        def mark(f=f, bar=bar, okb=okb, info_lb=info_lb):
            bar.config(background=OK_FG if self.sure(f) else CHK_FG)
            okb.state(["disabled"] if f.get("gecontroleerd") else ["!disabled"])
            if f.get("gecontroleerd"):
                base = info_lb.cget("text").split(" · ")[0]
                info_lb.config(text=f"{base} · door jou gecontroleerd")
            self.counts()

        def confirm(f=f, mark=mark):
            f["gecontroleerd"] = True
            self.dirty = True
            self.saved.set("Niet opgeslagen")
            mark()

        okb.config(command=confirm)
        mark()

        def sync(*_, f=f, kind=kind, text=text, hint=hint, mark=mark):
            if f["soort"] != kind.get() and not self._rebuild_pending:
                # Andere soort: de kaart verhuist naar die groep.
                self._rebuild_pending = True
                self.root.after_idle(self.build_rows)
            f["soort"], f["tekst"] = kind.get(), text.get()
            if not f.get("gecontroleerd"):
                f["gecontroleerd"] = True
                mark()
            hint.config(text=KIND_SHORT.get(f["soort"], ("", ""))[1])
            self.dirty = True
            self.saved.set("Niet opgeslagen")

        def tidy(*_, f=f, text=text, kind=kind):
            raw = text.get().upper().replace(" ", "")
            import re
            m = re.match(r"^(?:IFPI|IPFI|IFIP)(.+)$", raw)
            if m:
                g2 = "Mastering SID Code" if m.group(1).startswith("L") else "Mould SID Code"
                if g2 != f["soort"]:
                    kind.set(g2)
            t = review.normalize(f["soort"], text.get())
            if t != text.get():
                text.set(t)

        kind.trace_add("write", sync)
        text.trace_add("write", sync)
        kind.trace_add("write", lambda *_, t=tidy: t())
        e.bind("<FocusOut>", tidy, add="+")
        e.bind("<Return>", tidy, add="+")
        e.bind("<FocusIn>", lambda ev, i=i: self.jump(i), add="+")
        for w in (fr, g, seg, hint):
            w.bind("<Button-1>", lambda ev, i=i: self.jump(i), add="+")
        for rb in seg.winfo_children():
            rb.bind("<Button-1>", lambda ev, i=i: self.jump(i), add="+")
        self.rows[i] = {"frame": fr, "entry": e}

    def add_field(self, kind: str = "Matrix / Runout"):
        self.fields.append({"soort": kind, "tekst": "", "ocr_tekst": "", "ocr_zekerheid": 0.0,
                            "status": "", "straal_mm": None, "hoek_begin": None, "hoek_lengte": None,
                            "regelhoogte_mm": None, "toegevoegd": True, "stand": "rechtop", "gecontroleerd": True})
        self.build_rows()
        row = self.rows[len(self.fields) - 1]
        row["entry"].focus_set()
        self.list_canvas.update_idletasks()
        fr = row["frame"]
        total = max(1, self.list_frame.winfo_height())
        self.list_canvas.yview_moveto(max(0.0, (fr.winfo_y() - 60) / total))

    def remove(self, i):
        f = self.fields[i]
        if f["tekst"].strip() and not messagebox.askyesno("Code weghalen", f"'{f['tekst']}' weghalen?"):
            return
        del self.fields[i]
        self.selected = None
        self.dirty = True
        self.saved.set("Niet opgeslagen")
        self.build_rows()

    def save(self, close: bool, ask: bool = True):
        if self.step != 3 or self.json_path is None:
            return
        self.root.focus_set()  # laatste invoer afronden (IFPI aanvullen)
        todo = [f for f in self.fields if f["tekst"].strip() and not f.get("gecontroleerd")]
        if ask and todo:
            ans = messagebox.askyesnocancel(
                "Nog niet alles akkoord",
                f"{len(todo)} code(s) heb je nog niet met ✓ Klopt bevestigd of aangepast.\n\n"
                "Ja = alles akkoord en opslaan\nNee = opslaan zonder akkoord voor die codes\nAnnuleren = terug")
            if ans is None:
                return
            if ans:
                for f in todo:
                    f["gecontroleerd"] = True
        for f in self.fields:
            f["tekst"] = review.normalize(f["soort"], f["tekst"])
        try:
            review.save(self.json_path, self.data, self.fields)
        except OSError as e:
            messagebox.showerror("Opslaan", f"Opslaan is mislukt:\n{e}")
            return
        self.dirty = False
        self.saved_at = f"Opgeslagen {time.strftime('%H:%M')}"
        if close:
            name = session.label(self.session)
            session.close(self.session)
            self.show_step1(note=f"✓ {name} is opgeslagen en afgesloten. Volgende cd?")
        else:
            self.build_rows()
            self.update_head()

    # ================================================================ stap 4: zoeken op Discogs
    def show_step4(self):
        if self.json_path is None or self.busy:
            return
        if self.dirty:
            self.save(close=False, ask=False)
            if self.dirty:
                return
        lines = [match.RingLine(f["tekst"].strip(), self.sure(f), [], f["soort"], bool(f.get("gecontroleerd")))
                 for f in self.fields if f["tekst"].strip()]
        self.clear()
        self.set_step(4)
        c = self.card(self.body)
        top = tk.Frame(c, background=CARD, padx=16, pady=12)
        top.pack(fill="x")
        tk.Label(top, text="Zoeken op Discogs", font=(self.ui, 12, "bold"), background=CARD, foreground=TEXT).pack(anchor="w")
        codes = " · ".join(ln.text for ln in lines) or "geen codes"
        tk.Label(top, text=f"Gezocht met: {codes}", font=(self.mono, 10), background=CARD, foreground=TEXT2,
                 anchor="w", justify="left", wraplength=1050).pack(anchor="w", pady=(4, 0))
        self.status = tk.StringVar(value="Zoeken in de Discogs-dump…")
        tk.Label(top, textvariable=self.status, font=(self.ui, 10), background=CARD, foreground=TEXT,
                 anchor="w", justify="left", wraplength=1050).pack(anchor="w", pady=(8, 4))
        self.pb = ttk.Progressbar(top, maximum=1.0)
        self.pb.pack(fill="x")

        wrap = ttk.Frame(self.body)
        wrap.pack(fill="both", expand=True, pady=(12, 8))
        self.res_canvas = tk.Canvas(wrap, background=BG, highlightthickness=0)
        sb = ttk.Scrollbar(wrap, orient="vertical", command=self.res_canvas.yview)
        self.res_canvas.configure(yscrollcommand=sb.set)
        self.res_canvas.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.res_frame = tk.Frame(self.res_canvas, background=BG)
        win = self.res_canvas.create_window((0, 0), window=self.res_frame, anchor="nw")
        self.res_frame.bind("<Configure>", lambda e: self.res_canvas.configure(scrollregion=self.res_canvas.bbox("all")))
        self.res_canvas.bind("<Configure>", lambda e: self.res_canvas.itemconfigure(win, width=e.width))
        self.res_canvas.bind_all("<MouseWheel>", lambda e: self.step == 4 and self.res_canvas.yview_scroll(
            -1 if e.delta > 0 else 1, "units"), add="+")

        fb = tk.Frame(self.foot, background="#FAFAFA", padx=20, pady=10)
        fb.pack(fill="x")
        ttk.Button(fb, text="← Terug naar controleren", style="Accent.TButton",
                   command=lambda: not self.busy and self.show_step3(self.json_path)).pack(side="left")
        ttk.Button(fb, text="Map openen", command=lambda: self.session and open_path(self.session)).pack(side="left", padx=8)
        tk.Label(fb, text="Alleen bekijken: er wordt nog niets met de gevonden cd's gedaan.", font=(self.ui, 9),
                 background="#FAFAFA", foreground=TEXT2).pack(side="right")

        if not lines:
            self.status.set("Er zijn geen codes om mee te zoeken. Ga terug en vul ze in.")
            return
        self.busy = True
        self.btn_new.config(state="disabled")
        threading.Thread(target=self._wrap, args=(self._discogs_job, Path(self.s.get("dump") or ""), lines),
                         daemon=True).start()

    def _discogs_job(self, dump: Path, lines):
        if not str(dump) or not (dump / discogs.RELEASES).exists():
            raise RuntimeError(f"Geen Discogs-dump gevonden in '{dump}'. Kies de juiste map bij ⋯ → Instellingen.")
        self._progress("Discogs-index openen", 0.02)
        idx = discogs.Index(dump)
        try:
            res = match.search(idx, lines, self._progress)
            info = idx.info
        finally:
            idx.close()
        self.q.put(("discogs", (res, info)))

    VERDICT = {
        "gevonden": "Gevonden: precies één cd past, zonder tegenspraak.",
        "gelijk": "Gevonden, maar meerdere cd's hebben precies dezelfde ringgegevens. Kijk naar hoes, boekje of barcode.",
        "waarschijnlijk": "Waarschijnlijk gevonden: de matrix klopt, maar een mould-code staat er niet bij.",
        "kandidaten": "Mogelijke cd's, geen eenduidige match. Kijk per cd wat klopt en wat niet.",
        "geen": "Geen cd in de dump met deze codes. Misschien staat deze persing (nog) niet op Discogs.",
        "leeg": "Niets om mee te zoeken.",
    }
    OUTCOME = {"gelijk": ("✓", OK_FG, "staat erbij"), "bijna": ("≈", OK_FG, "bijna gelijk"),
               "deels": ("~", CHK_FG, "deels"), "woorden": ("+", TEXT2, "woorden komen voor"),
               "verschilt": ("✗", "#C50F1F", "tegenspraak"), "ontbreekt": ("·", TEXT2, "niet op Discogs")}

    def show_discogs(self, val):
        res, info = val
        if self.step != 4:
            return
        # Alleen uitgaven waarop álle codes staan (gelijk of op verwisselbare tekens na gelijk).
        # Een regel zonder code (alleen woorden) moet dan in de woorden van de uitgave voorkomen.
        def all_match(c):
            return all(r.outcome in ("gelijk", "bijna") or (r.outcome == "woorden" and not match.line_keys(r.line))
                       for r in c.results)
        cands = [c for c in res.candidates if all_match(c)]
        n = len(cands)
        extra = f" ({info.releases:_} cd's in de dump)".replace("_", ".") if info else ""
        if n == 1:
            msg = "Gevonden: één uitgave heeft alle codes."
        elif n:
            msg = f"Gevonden: {n} uitgaven hebben alle codes. Kijk naar hoes, boekje of barcode."
        else:
            msg = "Geen uitgave in de dump heeft al deze codes."
        self.status.set(msg + extra)
        try:
            self.pb["value"] = 1.0
        except tk.TclError:
            pass
        winners = {id(c) for c in cands}
        for i, cand in enumerate(cands[:25], 1):
            rel = cand.rel
            pct = 100 * cand.score / res.total if res.total else 0
            fr = tk.Frame(self.res_frame, background=CARD, highlightthickness=2,
                          highlightbackground=OK_FG if id(cand) in winners else LINE)
            fr.pack(fill="x", pady=4)
            g = tk.Frame(fr, background=CARD, padx=14, pady=10)
            g.pack(fill="x")
            g.columnconfigure(1, weight=1)
            tk.Label(g, text=f"{i}", width=2, font=(self.ui, 11, "bold"), background=CARD, foreground=TEXT2).grid(row=0, column=0, sticky="n")
            tk.Label(g, text=match.describe(rel), font=(self.ui, 11, "bold"), background=CARD, foreground=TEXT,
                     anchor="w", justify="left", wraplength=880).grid(row=0, column=1, sticky="w")
            tk.Label(g, text=f"{pct:.0f}%", font=(self.ui, 11, "bold"), background=CARD,
                     foreground=OK_FG if id(cand) in winners else TEXT2).grid(row=0, column=2, sticky="e", padx=(8, 0))
            link = tk.Label(g, text=match.url(rel), font=(self.ui, 9, "underline"), background=CARD, foreground=ACCENT,
                            cursor="hand2", anchor="w")
            link.grid(row=1, column=1, sticky="w", pady=(0, 6))
            link.bind("<Button-1>", lambda e, u=match.url(rel): webbrowser.open(u))
            for k, r in enumerate(cand.results):
                mark, col, _ = self.OUTCOME.get(r.outcome, ("?", TEXT2, r.outcome))
                row = tk.Frame(g, background=CARD)
                row.grid(row=2 + k, column=1, columnspan=2, sticky="w")
                tk.Label(row, text=mark, width=2, font=(self.ui, 10, "bold"), background=CARD, foreground=col).pack(side="left")
                tk.Label(row, text=r.line.text, font=(self.mono, 10), background=CARD, foreground=TEXT,
                         width=26, anchor="w").pack(side="left")
                note = r.note[2:] if r.note.startswith("= ") else r.note
                txt = f"staat op Discogs als {note}" if r.outcome == "gelijk" else (
                    f"bijna gelijk aan {note}" if r.outcome == "bijna" else note[:1].upper() + note[1:])
                tk.Label(row, text=txt, font=(self.ui, 9), background=CARD, foreground=col if r.outcome == "verschilt" else TEXT2,
                         anchor="w", justify="left", wraplength=760).pack(side="left", padx=(8, 0))
        if n > 25:
            tk.Label(self.res_frame, text=f"En nog {n - 25} cd's met een lagere score.", background=BG,
                     foreground=TEXT2, font=(self.ui, 9)).pack(anchor="w", pady=6)

    # ================================================================ instellingen
    def do_settings(self):
        w = tk.Toplevel(self.root)
        w.title("Instellingen")
        w.transient(self.root)
        w.resizable(False, False)
        f = ttk.Frame(w, padding=16)
        f.pack(fill="both", expand=True)
        out = tk.StringVar(value=self.s["out_dir"])
        dpi = tk.StringVar(value=self.s["dpi"])
        exe = tk.StringVar(value=self.s.get("naps2", ""))
        prof = tk.StringVar(value=self.s.get("profile", naps2.PROFILE))
        dump = tk.StringVar(value=self.s.get("dump", ""))

        def pick(var, folder=True):
            d = (filedialog.askdirectory(initialdir=var.get() or str(Path.home()), parent=w) if folder else
                 filedialog.askopenfilename(filetypes=[("NAPS2.Console.exe", "NAPS2.Console.exe")], parent=w))
            if d:
                var.set(d)

        ttk.Label(f, text="Opslaan in (elke cd krijgt hier een eigen map)").grid(row=0, column=0, columnspan=2, sticky="w")
        ttk.Entry(f, textvariable=out, width=60).grid(row=1, column=0, sticky="we")
        ttk.Button(f, text="Kiezen…", command=lambda: pick(out)).grid(row=1, column=1, padx=(6, 0))
        ttk.Label(f, text="Resolutie (dpi) – 4800 leest het best").grid(row=2, column=0, sticky="w", pady=(14, 0))
        ttk.Combobox(f, textvariable=dpi, values=DPI_CHOICES, width=8, state="readonly").grid(row=3, column=0, sticky="w")
        ttk.Label(f, text="NAPS2.Console.exe (leeg = zelf zoeken)").grid(row=4, column=0, sticky="w", pady=(14, 0))
        ttk.Entry(f, textvariable=exe, width=60).grid(row=5, column=0, sticky="we")
        ttk.Button(f, text="Kiezen…", command=lambda: pick(exe, False)).grid(row=5, column=1, padx=(6, 0))
        ttk.Label(f, text="NAPS2-profiel").grid(row=6, column=0, sticky="w", pady=(14, 0))
        ttk.Entry(f, textvariable=prof, width=30).grid(row=7, column=0, sticky="w")
        ttk.Button(f, text="Hoe maak ik het profiel?",
                   command=lambda: messagebox.showinfo("NAPS2-profiel", PROFILE_HELP, parent=w)).grid(row=7, column=1, padx=(6, 0))
        pc = naps2.check_profile(prof.get())
        found = naps2.find_console(exe.get())
        ttk.Label(f, text=(f"NAPS2: {found}" if found else "NAPS2 niet gevonden") + f"\n{pc.note}",
                  style="Cap.TLabel", wraplength=520, justify="left").grid(row=8, column=0, columnspan=2, sticky="w", pady=(14, 0))
        ttk.Label(f, text="Discogs-map (met cd_releases.jsonl en de binnenring-index)").grid(row=9, column=0, sticky="w", pady=(14, 0))
        ttk.Entry(f, textvariable=dump, width=60).grid(row=10, column=0, sticky="we")
        ttk.Button(f, text="Kiezen…", command=lambda: pick(dump)).grid(row=10, column=1, padx=(6, 0))

        def ok():
            self.s.update(out_dir=out.get().strip() or self.s["out_dir"], dpi=dpi.get(),
                          naps2=exe.get().strip(), profile=prof.get().strip() or naps2.PROFILE,
                          dump=dump.get().strip())
            self.remember()
            w.destroy()
            if self.step == 1:
                self.show_step1()
            elif self.step == 2:
                self.show_step2()

        bb = ttk.Frame(f)
        bb.grid(row=11, column=0, columnspan=2, sticky="e", pady=(18, 0))
        ttk.Button(bb, text="Annuleren", command=w.destroy).pack(side="right")
        ttk.Button(bb, text="OK", command=ok, style="Accent.TButton").pack(side="right", padx=6)
        return w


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
    root.configure(background=BG)
    App(root)
    root.mainloop()
