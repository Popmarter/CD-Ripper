"""Het venster (Fluent 2, één scherm):

  knoppenbalk  – Nieuwe cd, Cd openen, Scannen, Tweede scan, Map openen, Instellingen
  binnenring   – de uitgerolde ring als band die je met de muis rond draait (slepen, scrollen, pijlen)
  codes        – vijf velden zoals op Discogs, die je zelf invult; per soort kun je er meer toevoegen
  onderbalk    – Opslaan, Zoeken op Discogs, Opslaan en afsluiten

Er wordt niets meer automatisch gelezen (geen OCR): de mens leest de ring en typt de codes over.
Scannen en ontrollen zitten in naps2.py en pipeline.py, opslaan in review.py, sessies in session.py."""

from __future__ import annotations

import json
import os
import queue
import re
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

from . import __version__, discogs, discogs_api, match, naps2, pipeline, review, session

DPI_CHOICES = ["1200", "2400", "3200", "4800"]

# Fluent 2 (Windows 11), licht thema
P, P_HOVER = "#0F6CBD", "#115EA3"   # brand
BG = "#FAFAFA"          # achtergrond van het venster
CARD = "#FFFFFF"        # kaarten
MUTED = "#F5F5F5"       # hover
LINE = "#D1D1D1"        # randen
SOFT = "#E0E0E0"        # scheidingslijnen
TEXT = "#242424"
TEXT2 = "#616161"
OK_FG, OK_BG = "#0E700E", "#F1FAF1"
OK_SOLID = "#107C10"
CHK_FG = "#8A5300"
ACCENT = P
STRIP_MAX_H = 700       # strook nooit hoger in het geheugen houden


class Btn(tk.Label):
    """Fluent-knop: primary (blauw), secondary (wit met rand) of subtle (zonder rand)."""
    font = ("TkDefaultFont", 10)
    bold = ("TkDefaultFont", 10, "bold")

    def __init__(self, parent, text="", command=None, kind="secondary", width=None, state="normal", **_):
        self.kind, self.command, self._state = kind, command, "normal"
        self._bg_parent = parent.cget("background")
        super().__init__(parent, text=text, cursor="hand2", padx=12, pady=5,
                         font=Btn.bold if kind == "primary" else Btn.font, borderwidth=0, highlightthickness=1)
        if width:
            super().configure(width=width)
        self._paint(False)
        self.bind("<Enter>", lambda e: self._paint(True))
        self.bind("<Leave>", lambda e: self._paint(False))
        self.bind("<ButtonRelease-1>", self._click)
        self.configure(state=state)

    def _colors(self, hover):
        if self.kind == "primary":
            bg = P_HOVER if hover else P
            return bg, "#FFFFFF", bg
        if self.kind in ("subtle", "ghost"):
            bg = MUTED if hover else self._bg_parent
            return bg, TEXT, bg
        if self.kind == "link":
            return self._bg_parent, P_HOVER if hover else P, self._bg_parent
        return (MUTED if hover else CARD), TEXT, LINE

    def _paint(self, hover):
        if self._state == "disabled":
            bg = "#F0F0F0" if self.kind in ("primary", "secondary") else self._bg_parent
            super().configure(background=bg, foreground="#BDBDBD",
                              highlightbackground=bg if self.kind != "secondary" else SOFT, cursor="arrow")
            return
        bg, fg, hl = self._colors(hover)
        super().configure(background=bg, foreground=fg, highlightbackground=hl, highlightcolor=hl, cursor="hand2")

    def _click(self, e):
        if self._state != "disabled" and self.command and 0 <= e.x < self.winfo_width() and 0 <= e.y < self.winfo_height():
            self.command()

    def configure(self, cnf=None, **kw):
        if "command" in kw:
            self.command = kw.pop("command")
        st = kw.pop("state", None)
        if kw or cnf:
            super().configure(cnf, **kw)
        if st is not None:
            self._state = "disabled" if str(st) == "disabled" else "normal"
            self._paint(False)
    config = configure


class Ent(tk.Frame):
    """Fluent-invoerveld: wit, dunne rand, blauwe onderrand als je erin typt."""
    def __init__(self, parent, textvariable=None, font=None, width=None, **_):
        super().__init__(parent, background=LINE)
        self.inner = tk.Frame(self, background=CARD)
        self.inner.pack(fill="both", expand=True, padx=1, pady=(1, 1))
        self.e = tk.Entry(self.inner, textvariable=textvariable, font=font, relief="flat", borderwidth=0,
                          highlightthickness=0, background=CARD, foreground=TEXT, insertbackground=TEXT,
                          disabledbackground=MUTED, **({"width": width} if width else {}))
        self.e.pack(fill="x", padx=8, pady=5)
        self.line = tk.Frame(self, background="#616161", height=1)
        self.line.place(relx=0, rely=1.0, relwidth=1, anchor="sw")
        self.e.bind("<FocusIn>", lambda e: self._focus(True), add="+")
        self.e.bind("<FocusOut>", lambda e: self._focus(False), add="+")

    def _focus(self, on):
        self.line.configure(background=P if on else "#616161", height=2 if on else 1)

    def bind(self, seq=None, func=None, add=None):
        return self.e.bind(seq, func, add)

    def focus_set(self):
        self.e.focus_set()

    def get(self):
        return self.e.get()


def chip(parent, text, fg=TEXT2, bg=MUTED) -> tk.Label:
    return tk.Label(parent, text=text, background=bg, foreground=fg, padx=8, pady=1, font=Btn.font[:1] + (9,))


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
    s.pop("folders_err", None)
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
PLACE_HELP = "Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, tegen beide randen. Deksel dicht."
RESCAN_HELP = ("Opnieuw scannen: de vorige scan blijft bewaard in de map, de nieuwe wordt getoond.\n\n" + PLACE_HELP)
KIND_HINT = {
    "Matrix / Runout": "bijv. 827 709-2 01",
    "Mastering SID Code": "IFPI L…",
    "Mould SID Code": "IFPI …",
    "Pressing Plant ID": "bijv. PMDC",
    "Other": "overige tekst",
}
MAX_PER_KIND = 4
_STRIP = re.compile(r"ring-strook-(\d+)\.png$")
_OV = re.compile(r"ring-ontrold-(\d+)\.png$")


def _pick_font(*names: str) -> str:
    have = set(tkfont.families())
    return next((n for n in names if n in have), names[-1])


def strips_in(folder: Path) -> dict[int, Path]:
    """Scannummer → strook (ring-strook-N.png; voor oude mappen ring-ontrold-N.png)."""
    out: dict[int, Path] = {}
    try:
        files = list(Path(folder).iterdir())
    except OSError:
        return out
    for f in files:
        m = _OV.match(f.name)
        if m:
            out.setdefault(int(m.group(1)), f)
    for f in files:
        m = _STRIP.match(f.name)
        if m:
            out[int(m.group(1))] = f
    return dict(sorted(out.items()))


def load_strip(path: Path) -> Image.Image:
    im = Image.open(path)
    im.load()
    if _OV.match(path.name):
        im, _ = review.strip_from_overview(im, wrap_deg=0)
    im = im.convert("L")
    if im.height > STRIP_MAX_H:
        im = im.resize((round(im.width * STRIP_MAX_H / im.height), STRIP_MAX_H), Image.LANCZOS)
    return im


def saved_json(folder: Path) -> Path | None:
    """De laatst opgeslagen codes (binnenring-N-gecontroleerd.json) in een map."""
    c = list(Path(folder).glob("binnenring-*-gecontroleerd.json"))

    def key(p):
        nums = [int(x) for x in re.findall(r"\d+", p.stem)]
        return (max(nums) if nums else 0, p.stat().st_mtime)
    return max(c, key=key) if c else None


class Ring:
    """De uitgerolde ring als band die je rond draait: slepen (met naloop), scrollen, pijlen."""

    def __init__(self, app, parent):
        self.app = app
        self.cv = tk.Canvas(parent, background="#1A1A1A", highlightthickness=0, cursor="sb_h_double_arrow")
        self.base: Image.Image | None = None
        self.shown = None          # PIL-beeld op de huidige hoogte (met contrast/spiegelen)
        self.photo = None
        self.items: list[int] = []
        self.off = 0.0             # pixels vanaf 12 uur op de getoonde hoogte
        self.W = 1
        self.contrast = self.mirror = self.upside = False
        self.v = 0.0
        self.trail: list[tuple[float, float]] = []
        self._job = None
        self.on_turn = lambda deg: None
        self.cv.bind("<Configure>", lambda e: self._later())
        self.cv.bind("<ButtonPress-1>", self._press)
        self.cv.bind("<B1-Motion>", self._drag)
        self.cv.bind("<ButtonRelease-1>", self._release)
        self.cv.bind("<MouseWheel>", lambda e: self.turn_px(-e.delta / 120 * self.W / 360))
        self.cv.bind("<Shift-MouseWheel>", lambda e: self.turn_px(-e.delta / 120 * self.W / 360))
        self.cv.bind("<Button-4>", lambda e: self.turn_px(-self.W / 360))
        self.cv.bind("<Button-5>", lambda e: self.turn_px(self.W / 360))
        self.cv.bind("<Left>", lambda e: self.turn_deg(-1))
        self.cv.bind("<Right>", lambda e: self.turn_deg(1))

    def set_image(self, im: Image.Image | None, keep_angle=False):
        deg = self.deg()
        self.base = im
        self.render()
        self.goto_deg(deg if keep_angle else 0)
        self.on_turn(self.deg())

    def _later(self):
        if self._job:
            self.cv.after_cancel(self._job)
        self._job = self.cv.after(80, self.render)

    def render(self):
        self._job = None
        cw, ch = self.cv.winfo_width(), self.cv.winfo_height()
        self.cv.delete("all")
        self.items = []
        if self.base is None or ch < 20:
            self.cv.create_text(cw // 2, ch // 2, fill="#BDBDBD", font=(self.app.ui, 11),
                                text="Nog geen scan. Klik Nieuwe cd of Scannen om te beginnen.")
            return
        deg = self.deg()
        im = self.base
        if self.contrast:
            im = ImageOps.autocontrast(im, cutoff=1)
        w = max(1, round(im.width * ch / im.height))
        im = im.resize((w, ch), Image.BILINEAR)
        if self.mirror:
            im = ImageOps.mirror(im)
        if self.upside:
            im = im.rotate(180)
        self.W = w
        self.photo = ImageTk.PhotoImage(im)
        n = cw // w + 2
        self.items = [self.cv.create_image(0, 0, image=self.photo, anchor="nw") for _ in range(n)]
        mark = self.cv.create_line(0, 0, 0, ch, fill=P, width=2)
        self.items.append(mark)
        self.goto_deg(deg)

    def deg(self) -> float:
        return (self.off / self.W * 360.0) % 360 if self.W > 1 else 0.0

    def goto_deg(self, deg: float):
        self.off = (deg % 360) / 360 * self.W
        self._place()

    def turn_deg(self, d: float):
        self.turn_px(d / 360 * self.W)

    def turn_px(self, dx: float):
        self.off = (self.off + dx) % max(1, self.W)
        self._place()

    def _place(self):
        if not self.items:
            return
        imgs, mark = self.items[:-1], self.items[-1]
        x0 = -self.off
        for k, it in enumerate(imgs):
            self.cv.coords(it, x0 + k * self.W, 0)
        # Blauw streepje op 12 uur (het begin van de strook), als het in beeld is.
        mx = x0 % self.W
        self.cv.coords(mark, mx, 0, mx, self.cv.winfo_height())
        self.on_turn(self.deg())

    def _press(self, e):
        self.cv.focus_set()
        self.v = 0.0
        self.last_x = e.x
        self.trail = [(time.monotonic(), e.x)]

    def _drag(self, e):
        self.turn_px(self.last_x - e.x)
        self.last_x = e.x
        self.trail = (self.trail + [(time.monotonic(), e.x)])[-5:]

    def _release(self, e):
        # Naloop, als een spinner: met de snelheid van de laatste beweging verder draaien en uitlopen.
        if len(self.trail) >= 2 and time.monotonic() - self.trail[-1][0] < 0.08:
            (t0, x0), (t1, x1) = self.trail[0], self.trail[-1]
            if t1 > t0:
                self.v = -(x1 - x0) / (t1 - t0) / 60.0   # pixels per frame
                cap = self.W / 60
                self.v = max(-cap, min(cap, self.v))
                self._coast()

    def _coast(self):
        if abs(self.v) < 0.5:
            self.v = 0.0
            return
        self.turn_px(self.v)
        self.v *= 0.9
        self.cv.after(16, self._coast)


class App:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.s = load_settings()
        self.q: queue.Queue = queue.Queue()
        self.busy = False
        self.session: Path | None = None
        self.strips: dict[int, Path] = {}
        self.cur_scan: int | None = None
        self.vals: dict[str, list[tk.StringVar]] = {k: [] for k in review.KINDS}
        self.dirty = False
        self._loading = False
        self.wait_msg = None
        self.dwin = None
        self.coll_box = None

        self.ui = _pick_font("Segoe UI Variable Text", "Segoe UI", "DejaVu Sans", "TkDefaultFont")
        self.ui_d = _pick_font("Segoe UI Variable Display Semib", "Segoe UI Semibold", self.ui)
        self.mono = _pick_font("Cascadia Mono", "Consolas", "DejaVu Sans Mono", "Courier New")
        sb = "normal" if self.ui_d != self.ui else "bold"
        Btn.font = (self.ui, 10)
        Btn.bold = (self.ui_d, 10, sb)
        self.hfont = (self.ui_d, 12, sb)
        self.h1font = (self.ui_d, 16, sb)
        root.configure(background=BG)
        root.title(f"CD-Matrix Scanner {__version__}")
        self.k = max(1.0, root.winfo_fpixels("1i") / 96.0)
        px = self.px
        root.geometry(f"{px(1280)}x{px(820)}")
        root.minsize(px(1060), px(700))
        root.bind("<Control-s>", lambda e: self.save())

        # ---- knoppenbalk
        bar = tk.Frame(root, background=CARD, padx=12, pady=6)
        bar.pack(fill="x")
        tk.Frame(root, background=SOFT, height=1).pack(fill="x")
        self.btn_new = Btn(bar, text="Nieuwe cd", kind="subtle", command=self.do_new)
        self.btn_new.pack(side="left")
        self.btn_open = Btn(bar, text="Cd openen ▾", kind="subtle", command=self.do_open_menu)
        self.btn_open.pack(side="left", padx=2)
        tk.Frame(bar, background=SOFT, width=1, height=px(20)).pack(side="left", padx=8)
        self.btn_scan = Btn(bar, text="Scannen", kind="subtle", command=self.do_scan)
        self.btn_scan.pack(side="left")
        self.btn_folder = Btn(bar, text="Map openen", kind="subtle", command=lambda: self.session and open_path(self.session))
        self.btn_folder.pack(side="left", padx=2)
        Btn(bar, text="Instellingen", kind="subtle", command=self.do_settings).pack(side="right")
        tk.Label(bar, text=f"CD-Matrix Scanner {__version__}", font=(self.ui, 9), background=CARD,
                 foreground=TEXT2).pack(side="right", padx=12)

        # ---- onderbalk
        foot = tk.Frame(root, background=CARD, padx=24, pady=10)
        foot.pack(fill="x", side="bottom")
        tk.Frame(root, background=SOFT, height=1).pack(fill="x", side="bottom")
        self.status = tk.StringVar()
        tk.Label(foot, textvariable=self.status, font=(self.ui, 9), background=CARD, foreground=TEXT2,
                 anchor="w").pack(side="left")
        self.pb = ttk.Progressbar(foot, maximum=1.0, length=px(220))
        self.btn_close = Btn(foot, text="Opslaan en afsluiten", kind="primary", command=lambda: self.save(close=True))
        self.btn_close.pack(side="right")
        self.btn_disc = Btn(foot, text="Zoeken op Discogs", command=self.do_discogs)
        self.btn_disc.pack(side="right", padx=8)
        self.btn_save = Btn(foot, text="Opslaan", command=self.save)
        self.btn_save.pack(side="right")

        # ---- inhoud
        body = tk.Frame(root, background=BG, padx=24, pady=14)
        body.pack(fill="both", expand=True)
        head = tk.Frame(body, background=BG)
        head.pack(fill="x", pady=(0, 12))
        self.title = tk.StringVar()
        tk.Label(head, textvariable=self.title, font=self.h1font, background=BG, foreground=TEXT).pack(side="left")
        self.meta = tk.StringVar()
        tk.Label(head, textvariable=self.meta, font=(self.ui, 9), background=BG, foreground=TEXT2).pack(side="left", padx=12)
        self.chip = chip(head, "", OK_FG, OK_BG)
        self.dlink_url = ""
        self.dlink = tk.Label(head, text="", font=(self.ui, 9, "underline"), background=BG, foreground=P, cursor="hand2")
        self.dlink.bind("<Button-1>", lambda e: self.dlink_url and webbrowser.open(self.dlink_url))

        # codes (onderaan, vaste hoogte), ring vult de rest
        codes = self.card(body)
        codes.pack(fill="x", side="bottom", pady=(12, 0))
        ch = tk.Frame(codes, background=CARD)
        ch.pack(fill="x", pady=(0, 8))
        tk.Label(ch, text="Codes in de binnenring", font=self.hfont, background=CARD, foreground=TEXT).pack(side="left")
        tk.Label(ch, text="Typ over wat je in de ring ziet. Per soort kun je er meer toevoegen.", font=(self.ui, 9),
                 background=CARD, foreground=TEXT2).pack(side="left", padx=12)
        self.rows: dict[str, tk.Frame] = {}
        for k in review.KINDS:
            r = tk.Frame(codes, background=CARD)
            r.pack(fill="x", pady=3)
            tk.Label(r, text=k, font=Btn.bold, background=CARD, foreground=TEXT, width=20, anchor="w").pack(side="left")
            box = tk.Frame(r, background=CARD)
            box.pack(side="left")
            add = Btn(r, text="+ Toevoegen", kind="link", command=lambda k=k: self.add_value(k, focus=True))
            add.pack(side="left", padx=8)
            self.rows[k] = box
            r.add_btn = add
            self.rows[k].row = r

        ring = self.card(body)
        ring.pack(fill="both", expand=True)
        rh = tk.Frame(ring, background=CARD)
        rh.pack(fill="x", pady=(0, 10))
        tk.Label(rh, text="Binnenring", font=self.hfont, background=CARD, foreground=TEXT).pack(side="left")
        tk.Label(rh, text="Sleep of scroll om de ring rond te draaien",
                 font=(self.ui, 9), background=CARD, foreground=TEXT2).pack(side="left", padx=12)
        self.scanbox = tk.Frame(rh, background=CARD)
        self.scanbox.pack(side="left", padx=8)
        tools = tk.Frame(rh, background=CARD)
        tools.pack(side="right")
        self.degv = tk.StringVar(value="0°")
        tk.Label(tools, textvariable=self.degv, font=(self.mono, 10), background=CARD, foreground=TEXT2,
                 width=5, anchor="e").pack(side="left", padx=(0, 8))
        Btn(tools, text="◀", command=lambda: self.ring.turn_deg(-2)).pack(side="left")
        Btn(tools, text="▶", command=lambda: self.ring.turn_deg(2)).pack(side="left", padx=(4, 8))
        Btn(tools, text="Naar 12 uur", command=lambda: self.ring.goto_deg(0)).pack(side="left")
        self.tg = {}
        for key, label in (("contrast", "Contrast"), ("mirror", "Spiegelen"), ("upside", "Op zijn kop")):
            b = Btn(tools, text=label, command=lambda key=key: self.toggle(key))
            b.pack(side="left", padx=(4, 0))
            self.tg[key] = (b, label)
        self.ring = Ring(self, ring)
        self.ring.cv.pack(fill="both", expand=True)
        self.slider = tk.DoubleVar(value=0)
        self._slide_lock = False
        sc = ttk.Scale(ring, from_=0, to=360, variable=self.slider, command=self._slid)
        sc.pack(fill="x", pady=(8, 0))
        self.ring.on_turn = self._turned

        self.load_session(None)
        root.protocol("WM_DELETE_WINDOW", self.on_quit)
        root.after(100, self.poll)
        self.sync_folders()

    # ================================================================ algemeen
    def px(self, n: float) -> int:
        return round(n * self.k)

    def card(self, parent) -> tk.Frame:
        return tk.Frame(parent, background=CARD, padx=16, pady=12, highlightthickness=1,
                        highlightbackground=SOFT, highlightcolor=SOFT)

    def remember(self):
        try:
            save_settings(self.s)
        except OSError:
            pass

    def _turned(self, deg):
        self.degv.set(f"{deg:.0f}°")
        self._slide_lock = True
        self.slider.set(deg)
        self._slide_lock = False

    def _slid(self, v):
        if not self._slide_lock:
            self.ring.goto_deg(float(v))

    def toggle(self, key):
        setattr(self.ring, key, not getattr(self.ring, key))
        b, label = self.tg[key]
        b.configure(text=("✓ " if getattr(self.ring, key) else "") + label)
        self.ring.render()

    def update_buttons(self):
        has = self.session is not None
        for b in (self.btn_scan, self.btn_folder, self.btn_save, self.btn_close, self.btn_disc):
            b.configure(state="normal" if has and not self.busy else "disabled")
        self.btn_scan.configure(text="Opnieuw scannen" if self.strips else "Scannen")
        self.btn_new.configure(state="disabled" if self.busy else "normal")
        self.btn_open.configure(state="disabled" if self.busy else "normal")

    def update_head(self):
        if self.session is None:
            self.title.set("Geen cd geopend")
            self.meta.set("Klik Nieuwe cd om een cd te scannen, of open een eerdere cd.")
            self.chip.pack_forget()
            url = ""
        else:
            info = session.read(self.session) or {}
            self.title.set(session.label(self.session))
            when = (info.get("begin") or "")[:16].replace("T", " ")
            n = len(self.strips)
            self.meta.set(f"begonnen {when}" + (f" · {n} scan{'s' if n != 1 else ''}" if n else " · nog niet gescand"))
            self.chip.configure(text="open")
            self.chip.pack(side="left")
            url = session.discogs_url(self.session)
        self.dlink_url = url
        if url:
            self.dlink.configure(text=f"In je collectie: release {url.rstrip('/').rsplit('/', 1)[-1]} ↗")
            self.dlink.pack(side="left", padx=12)
        else:
            self.dlink.pack_forget()
        self.update_buttons()

    # ---- codes
    def clear_values(self):
        for k in review.KINDS:
            for w in self.rows[k].winfo_children():
                w.destroy()
            self.vals[k] = []

    def add_value(self, kind, text="", focus=False):
        if len(self.vals[kind]) >= MAX_PER_KIND:
            return
        v = tk.StringVar(value=text)
        v.trace_add("write", lambda *_: self._changed())
        e = Ent(self.rows[kind], textvariable=v, font=(self.mono, 11), width=24)
        e.pack(side="left", padx=(0, 8))
        self.vals[kind].append(v)
        self.rows[kind].row.add_btn.configure(state="disabled" if len(self.vals[kind]) >= MAX_PER_KIND else "normal")
        if focus:
            e.focus_set()

    def _changed(self):
        if not self._loading and self.session is not None:
            self.dirty = True
            self.status.set("Nog niet opgeslagen")

    def fields(self) -> list[dict]:
        out = []
        for k in review.KINDS:
            for v in self.vals[k]:
                t = v.get().strip()
                if t:
                    out.append({"soort": k, "tekst": t, "ocr_tekst": "", "ocr_zekerheid": 0.0, "toegevoegd": True,
                                "straal_mm": None, "hoek_begin": None, "hoek_lengte": None, "gecontroleerd": True})
        return out

    # ---- sessies
    def load_session(self, d: Path | None):
        self.session = Path(d) if d else None
        self._loading = True
        self.clear_values()
        if self.session is not None:
            j = saved_json(self.session)
            if j is not None:
                try:
                    for f in json.loads(j.read_text(encoding="utf-8")).get("velden", []):
                        k = f.get("soort") if f.get("soort") in review.KINDS else "Other"
                        self.add_value(k, f.get("tekst", ""))
                except (OSError, ValueError):
                    pass
        for k in review.KINDS:
            if not self.vals[k]:
                self.add_value(k)
        self._loading = False
        self.dirty = False
        self.status.set("")
        self.reload_strips(None)

    def reload_strips(self, pick: int | None):
        self.strips = strips_in(self.session) if self.session is not None else {}
        for w in self.scanbox.winfo_children():
            w.destroy()
        if not self.strips:
            self.cur_scan = None
            self.ring.set_image(None)
        else:
            self.show_scan(pick if pick in self.strips else max(self.strips))
        self.update_head()

    def show_scan(self, n: int):
        self.cur_scan = n
        for w in self.scanbox.winfo_children():
            w.destroy()
        if len(self.strips) > 1:
            for k in self.strips:
                Btn(self.scanbox, text=f"Scan {k}", kind="primary" if k == n else "secondary",
                    command=lambda k=k: self.show_scan(k)).pack(side="left", padx=(0, 4))
        try:
            self.ring.set_image(load_strip(self.strips[n]), keep_angle=True)
        except (OSError, ValueError) as e:
            self.ring.set_image(None)
            self.status.set(f"Kan de ring van scan {n} niet laden: {e}")

    def confirm_discard(self) -> bool:
        if not self.dirty:
            return True
        ans = messagebox.askyesnocancel("Niet opgeslagen", "De codes van deze cd zijn nog niet opgeslagen. Nu opslaan?")
        if ans is None:
            return False
        if ans:
            return self.save()
        return True

    def close_current(self):
        if self.session is not None:
            try:
                session.close(self.session)
            except OSError:
                pass

    def on_quit(self):
        if self.busy and not messagebox.askyesno("Bezig", "De app is nog bezig. Toch afsluiten?"):
            return
        if not self.confirm_discard():
            return
        self.close_current()
        self.root.destroy()

    def do_new(self):
        if self.busy or not self.confirm_discard():
            return
        w = tk.Toplevel(self.root)
        w.title("Nieuwe cd")
        w.transient(self.root)
        w.resizable(False, False)
        w.configure(background=CARD)
        f = tk.Frame(w, background=CARD, padx=24, pady=20)
        f.pack()
        tk.Label(f, text="Welke cd ga je scannen?", font=self.hfont, background=CARD, foreground=TEXT).pack(anchor="w")
        tk.Label(f, text="Geef de cd een naam, bijvoorbeeld artiest – titel. Hij krijgt een eigen map in "
                         f"{self.s['out_dir']}.", font=(self.ui, 9), background=CARD, foreground=TEXT2,
                 wraplength=self.px(460), justify="left").pack(anchor="w", pady=(4, 10))
        name = tk.StringVar()
        e = Ent(f, textvariable=name, font=(self.ui, 11), width=46)
        e.pack(fill="x")
        tk.Label(f, text=PLACE_HELP, font=(self.ui, 9), background=CARD, foreground=TEXT2,
                 wraplength=self.px(460), justify="left").pack(anchor="w", pady=(12, 0))
        bb = tk.Frame(f, background=CARD)
        bb.pack(fill="x", pady=(18, 0))

        def go(scan):
            n = name.get().strip()
            if not n:
                e.focus_set()
                return
            try:
                d = session.new(Path(self.s["out_dir"]), n)
            except OSError as ex:
                messagebox.showerror("Nieuwe cd", f"Kan de map niet maken in {self.s['out_dir']}:\n{ex}\n\n"
                                     "Kies een andere map bij Instellingen.", parent=w)
                return
            w.destroy()
            self.close_current()
            self.load_session(d)
            if scan:
                self.do_scan(asked=True)

        Btn(bb, text="Maken en scannen", kind="primary", command=lambda: go(True)).pack(side="right")
        Btn(bb, text="Alleen maken", command=lambda: go(False)).pack(side="right", padx=8)
        Btn(bb, text="Annuleren", kind="subtle", command=w.destroy).pack(side="right")
        e.bind("<Return>", lambda ev: go(True))
        w.after(50, e.focus_set)

    def recent(self, n=10) -> list[Path]:
        try:
            dirs = [d for d in Path(self.s["out_dir"]).iterdir() if (d / "sessie.json").is_file()]
        except OSError:
            return []
        dirs.sort(key=lambda d: (d / "sessie.json").stat().st_mtime, reverse=True)
        return [d for d in dirs if d != self.session][:n]

    def do_open_menu(self):
        if self.busy:
            return
        m = tk.Menu(self.root, tearoff=False, font=(self.ui, 10))
        for d in self.recent():
            info = session.read(d) or {}
            when = (info.get("einde") or info.get("begin") or "")[:10]
            m.add_command(label=f"{info.get('naam') or d.name}   ·   {when}", command=lambda d=d: self.open_session(d))
        if self.recent():
            m.add_separator()
        m.add_command(label="Andere map kiezen…", command=self.do_reopen)
        b = self.btn_open
        m.tk_popup(b.winfo_rootx(), b.winfo_rooty() + b.winfo_height())

    def do_reopen(self):
        d = filedialog.askdirectory(title="Welke cd (map) openen?", initialdir=self.s["out_dir"], mustexist=True)
        if d:
            self.open_session(Path(d))

    def open_session(self, d: Path):
        if self.busy or not self.confirm_discard():
            return
        if self.session is not None and self.session != Path(d):
            self.close_current()
        session.reopen(Path(d))
        self.load_session(Path(d))

    # ---- opslaan
    def save(self, close: bool = False) -> bool:
        if self.session is None:
            return False
        fields = self.fields()
        base = self.session / "binnenring-1.json"
        old = saved_json(self.session)
        if old is not None:
            base = old.with_name(old.name.replace("-gecontroleerd", ""))
        data = {"scans": [{"bestand": p.name} for p in sorted(self.session.glob("scan-*"))]}
        try:
            review.save(base, data, fields)
        except OSError as e:
            messagebox.showerror("Opslaan mislukt", str(e))
            return False
        # Zoals het is opgeslagen (IFPI-voorvoegsel e.d.) ook in de velden zetten.
        self._loading = True
        for k in review.KINDS:
            for v in self.vals[k]:
                t = v.get().strip()
                if t:
                    v.set(review.normalize(k, t))
        self._loading = False
        self.dirty = False
        self.status.set(f"Opgeslagen om {time.strftime('%H:%M')}")
        if close:
            name = session.label(self.session)
            self.close_current()
            self.load_session(None)
            self.status.set(f"✓ {name} is opgeslagen en afgesloten.")
        return True

    # ================================================================ scannen
    def _naps2_ready(self):
        exe = naps2.find_console(self.s.get("naps2", ""))
        if exe is None:
            messagebox.showwarning("NAPS2 niet gevonden",
                                   "NAPS2.Console.exe is niet gevonden. Installeer NAPS2 (naps2.com) of wijs het "
                                   "programma aan bij Instellingen.")
            return None
        prof = self.s.get("profile", naps2.PROFILE)
        pc = naps2.check_profile(prof)
        if not pc.found or pc.max_quality is False:
            messagebox.showwarning("NAPS2-profiel", pc.note + "\n\n" + PROFILE_HELP)
            return None
        return exe, prof

    def do_scan(self, asked=False):
        if self.busy or self.session is None:
            return
        if not asked:
            msg = RESCAN_HELP if self.strips else PLACE_HELP
            if not messagebox.askokcancel("Scannen", msg):
                return
        ready = self._naps2_ready()
        if not ready:
            return
        self.busy = True
        self.update_buttons()
        self.pb.pack(side="left", padx=12)
        threading.Thread(target=self._wrap, args=(self._scan_job, *ready, int(self.s["dpi"])), daemon=True).start()

    def _wrap(self, fn, *args):
        try:
            fn(*args)
        except Exception as e:  # noqa: BLE001 - alles naar het venster
            self.q.put(("error", str(e)))
        finally:
            self.q.put(("done", None))

    def _progress(self, msg, frac):
        self.q.put(("progress", (msg, frac)))

    def _scan_job(self, exe, prof, dpi):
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
        a = pipeline.unroll(tmp, self.session, dpi=real, source=src, move_scan=True, progress=self._progress)
        tmp.unlink(missing_ok=True)
        self.q.put(("scanned", (a, secs)))

    def set_waiting(self, msg):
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
                    self.status.set(val[0])
                    self.pb["value"] = val[1]
                elif kind == "scanned":
                    a, secs = val
                    self.reload_strips(a.num)
                    self.status.set(f"Scan {a.num} klaar ({a.dpi:.0f} dpi, {int(secs) // 60}:{int(secs) % 60:02d}). "
                                    "Draai de ring en typ de codes over.")
                    if a.warnings:
                        messagebox.showwarning("Let op", "\n\n".join(a.warnings))
                elif kind == "dprogress":
                    self._dstatus(val[0], val[1])
                elif kind == "discogs":
                    self.show_discogs(val)
                elif kind == "derror":
                    self._dstatus(f"Mislukt: {val}", 0)
                elif kind == "folders":
                    user, folders = val
                    self.s.update(discogs_user=user, folders=[{"id": f["id"], "name": f["name"]} for f in folders])
                    self.s.pop("folders_err", None)
                    self.remember()
                    self._coll_refresh()
                elif kind == "folders_err":
                    self.s["folders_err"] = val
                    self._coll_refresh()
                elif kind == "coll":
                    self._coll_status(*val)
                elif kind == "error":
                    messagebox.showerror("Mislukt", val)
                    self.status.set("Mislukt. Probeer het opnieuw.")
                elif kind == "done":
                    self.busy = False
                    self.pb.pack_forget()
                    self.update_buttons()
        except queue.Empty:
            pass
        self.root.after(100, self.poll)

    # ================================================================ Discogs
    def sync_folders(self, token: str | None = None):
        token = (token if token is not None else self.s.get("discogs_token", "")).strip()
        if not token:
            return

        def job():
            try:
                c = discogs_api.Client(token)
                user = c.identity()
                self.q.put(("folders", (user, c.folders())))
            except Exception as e:  # noqa: BLE001 - alleen melden
                self.q.put(("folders_err", str(e)))
        threading.Thread(target=job, daemon=True).start()

    def do_discogs(self):
        if self.session is None or self.busy:
            return
        if self.dirty and not self.save():
            return
        lines = [match.RingLine(f["tekst"], True, [], f["soort"], True) for f in self.fields()]
        if not lines:
            messagebox.showinfo("Zoeken op Discogs", "Vul eerst een of meer codes in.")
            return
        if self.dwin is not None:
            try:
                self.dwin.destroy()
            except tk.TclError:
                pass
        w = self.dwin = tk.Toplevel(self.root)
        w.title(f"Zoeken op Discogs – {session.label(self.session)}")
        w.transient(self.root)
        w.configure(background=BG)
        w.geometry(f"{self.px(980)}x{self.px(640)}")
        top = tk.Frame(w, background=CARD, padx=20, pady=14)
        top.pack(fill="x")
        tk.Frame(w, background=SOFT, height=1).pack(fill="x")
        tk.Label(top, text="Zoeken op Discogs", font=self.hfont, background=CARD, foreground=TEXT).pack(anchor="w")
        tk.Label(top, text="Gezocht met: " + " · ".join(ln.text for ln in lines), font=(self.mono, 10), background=CARD,
                 foreground=TEXT2, anchor="w", justify="left", wraplength=self.px(920)).pack(anchor="w", pady=(4, 0))
        self.dstat = tk.StringVar(value="Zoeken…")
        tk.Label(top, textvariable=self.dstat, font=(self.ui, 10), background=CARD, foreground=TEXT, anchor="w",
                 justify="left", wraplength=self.px(920)).pack(anchor="w", pady=(8, 4))
        self.dpb = ttk.Progressbar(top, maximum=1.0)
        self.dpb.pack(fill="x")
        wrap = tk.Frame(w, background=BG, padx=20, pady=12)
        wrap.pack(fill="both", expand=True)
        self.res_canvas = tk.Canvas(wrap, background=BG, highlightthickness=0)
        self.res_sb = ttk.Scrollbar(wrap, orient="vertical", command=self.res_canvas.yview)
        self.res_canvas.configure(yscrollcommand=self.res_sb.set)
        self.res_canvas.pack(side="left", fill="both", expand=True)
        self.res_frame = tk.Frame(self.res_canvas, background=BG)
        win = self.res_canvas.create_window((0, 0), window=self.res_frame, anchor="nw")

        def fit(e=None):
            self.res_canvas.configure(scrollregion=self.res_canvas.bbox("all"))
            # Alleen een schuifbalk als de uitslag echt niet past.
            need = self.res_frame.winfo_reqheight() > self.res_canvas.winfo_height()
            if need and not self.res_sb.winfo_ismapped():
                self.res_sb.pack(side="right", fill="y")
            elif not need and self.res_sb.winfo_ismapped():
                self.res_sb.pack_forget()
        self.res_frame.bind("<Configure>", fit)
        self.res_canvas.bind("<Configure>", lambda e: (self.res_canvas.itemconfigure(win, width=e.width), fit()))
        w.bind("<MouseWheel>", lambda e: self.res_sb.winfo_ismapped() and self.res_canvas.yview_scroll(
            -1 if e.delta > 0 else 1, "units"))
        self.coll_box = None
        token = self.s.get("discogs_token", "").strip()

        def job():
            try:
                self._discogs_job(self.s.get("dump") or "", lines, token)
            except Exception as e:  # noqa: BLE001
                self.q.put(("derror", str(e)))
        threading.Thread(target=job, daemon=True).start()

    def _dprog(self, msg, frac):
        self.q.put(("dprogress", (msg, frac)))

    def _dalive(self) -> bool:
        try:
            return self.dwin is not None and bool(self.dwin.winfo_exists())
        except tk.TclError:
            return False

    def _dstatus(self, msg, frac):
        if self._dalive():
            self.dstat.set(msg)
            self.dpb["value"] = frac

    @staticmethod
    def all_match(c) -> bool:
        """Alleen uitgaven waarop álle codes staan (gelijk of op verwisselbare tekens na gelijk).
        Een regel zonder code (alleen woorden) moet dan in de woorden van de uitgave voorkomen."""
        return all(r.outcome in ("gelijk", "bijna") or (r.outcome == "woorden" and not match.line_keys(r.line))
                   for r in c.results)

    def _discogs_job(self, dump: str, lines, token: str):
        has_dump = bool(dump) and (Path(dump) / discogs.RELEASES).exists()
        if not has_dump and not token:
            raise RuntimeError("Geen Discogs-dump gevonden en geen Discogs-token ingevuld. "
                               "Vul een van beide in bij ⚙ Instellingen.")
        res = info = None
        cands = []
        source = ""
        if has_dump:
            self._dprog("Discogs-index openen", 0.02)
            idx = discogs.Index(Path(dump))
            try:
                res = match.search(idx, lines, self._dprog)
                info = idx.info
            finally:
                idx.close()
            cands = [c for c in res.candidates if self.all_match(c)]
            source = "lokale dump"
        if token and not cands:
            self._dprog("Online zoeken op Discogs", 0.05)
            res = discogs_api.online_search(discogs_api.Client(token), lines, self._dprog)
            cands = [c for c in res.candidates if self.all_match(c)]
            info = None
            source = "online" if not has_dump else "lokale dump en online"
        self.q.put(("discogs", (res, info, cands, source)))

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
        res, info, cands, source = val
        n = len(cands)
        mark_note = self._mark_folder(None if n == 1 else "[geen discogs]" if n == 0 else "[meerdere discogs]")
        if not self._dalive():
            return
        extra = f" ({info.releases:_} cd's in de dump)".replace("_", ".") if info else ""
        if n == 1:
            msg = "Gevonden: één uitgave heeft alle codes."
        elif n:
            msg = f"Gevonden: {n} uitgaven hebben alle codes. Kijk naar hoes, boekje of barcode."
        else:
            msg = "Geen uitgave op Discogs heeft al deze codes."
        self._dstatus(f"{msg}{extra} Gezocht in: {source}.{mark_note}", 1.0)
        self._coll_panel(cands[0].rel if n == 1 else None)
        winners = {id(c) for c in cands}
        for i, cand in enumerate(cands[:25], 1):
            rel = cand.rel
            pct = 100 * cand.score / res.total if res.total else 0
            fr = tk.Frame(self.res_frame, background=CARD, highlightthickness=1,
                          highlightbackground=OK_SOLID if id(cand) in winners else LINE)
            fr.pack(fill="x", pady=4)
            g = tk.Frame(fr, background=CARD, padx=14, pady=10)
            g.pack(fill="x")
            g.columnconfigure(1, weight=1)
            tk.Label(g, text=f"{i}", width=2, font=(self.ui, 11, "bold"), background=CARD, foreground=TEXT2).grid(row=0, column=0, sticky="n")
            tk.Label(g, text=match.describe(rel), font=self.hfont, background=CARD, foreground=TEXT,
                     anchor="w", justify="left", wraplength=self.px(880)).grid(row=0, column=1, sticky="w")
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
                         anchor="w", justify="left", wraplength=self.px(760)).pack(side="left", padx=(8, 0))
        if n > 25:
            tk.Label(self.res_frame, text=f"En nog {n - 25} cd's met een lagere score.", background=BG,
                     foreground=TEXT2, font=(self.ui, 9)).pack(anchor="w", pady=6)

    # ---- map markeren bij geen of meerdere uitgaven
    def _mark_folder(self, mark):
        if self.session is None:
            return ""
        try:
            new = session.set_mark(self.session, mark)
        except OSError as e:
            return f" De mapnaam kon niet worden aangepast ({e.strerror or e}). Sluit Verkenner of andere programma's die de map open hebben."
        if new != self.session:
            self.session = new
            self.strips = strips_in(new)
            self.update_head()
            return f" De map heet nu: {new.name}"
        return ""

    # ---- toevoegen aan je Discogs-collectie (alleen bij precies één uitgave)
    def _coll_panel(self, rel):
        box = tk.Frame(self.res_frame, background=CARD, highlightthickness=1, highlightbackground=LINE)
        box.pack(fill="x", pady=(0, 8))
        self.coll_box = box
        self.coll_rel = rel
        self._coll_refresh()

    def _coll_refresh(self):
        box = getattr(self, "coll_box", None)
        if box is None or not self._dalive():
            return
        try:
            for w in box.winfo_children():
                w.destroy()
        except tk.TclError:
            return
        g = tk.Frame(box, background=CARD, padx=14, pady=10)
        g.pack(fill="x")
        tk.Label(g, text="Toevoegen aan je Discogs-collectie", font=self.hfont, background=CARD,
                 foreground=TEXT).pack(anchor="w")
        token = self.s.get("discogs_token", "").strip()
        folders = self.s.get("folders") or []
        if not token:
            tk.Label(g, text="Vul eerst je Discogs-token in bij ⚙ Instellingen.", font=(self.ui, 10),
                     background=CARD, foreground=TEXT2).pack(anchor="w", pady=(4, 0))
            return
        if not folders:
            err = self.s.get("folders_err")
            tk.Label(g, text=f"Je collectiemappen konden niet worden opgehaald: {err}" if err else "Collectiemappen ophalen…",
                     font=(self.ui, 10), background=CARD, foreground=TEXT2, wraplength=self.px(900),
                     justify="left").pack(anchor="w", pady=(4, 0))
            if err:
                Btn(g, text="Opnieuw proberen", kind="subtle", command=self.sync_folders).pack(anchor="w", pady=(6, 0))
            return
        row = tk.Frame(g, background=CARD)
        row.pack(anchor="w", fill="x", pady=(6, 0))
        tk.Label(row, text="Map", font=(self.ui, 10), background=CARD, foreground=TEXT2, width=12,
                 anchor="w").pack(side="left")
        names = [f["name"] for f in folders]
        last = next((f["name"] for f in folders if f["id"] == self.s.get("folder_id")), None)
        default = last or next((f["name"] for f in folders if f["id"] == 1), names[0])
        self.coll_var = tk.StringVar(value=default)
        ttk.Combobox(row, textvariable=self.coll_var, values=names, state="readonly",
                     width=max(18, min(40, max(len(n) for n in names) + 2))).pack(side="left", padx=8)
        self.coll_btn = None
        if self.coll_rel is not None:
            self.coll_btn = Btn(row, text="Gevonden uitgave toevoegen", kind="primary", command=self._coll_add)
            self.coll_btn.pack(side="left")
        row2 = tk.Frame(g, background=CARD)
        row2.pack(anchor="w", fill="x", pady=(8, 0))
        tk.Label(row2, text="Andere versie", font=(self.ui, 10), background=CARD, foreground=TEXT2, width=12,
                 anchor="w").pack(side="left")
        self.coll_url = tk.StringVar()
        ue = Ent(row2, textvariable=self.coll_url, font=(self.mono, 10), width=46)
        ue.pack(side="left", padx=8)
        ue.bind("<Return>", lambda e: self._coll_add(from_url=True))
        self.coll_btn2 = Btn(row2, text="Deze versie toevoegen", kind="secondary" if self.coll_rel else "primary",
                             command=lambda: self._coll_add(from_url=True))
        self.coll_btn2.pack(side="left")
        tk.Label(g, text="Plak de link van een release op Discogs, bijv. https://www.discogs.com/release/37654011",
                 font=(self.ui, 9), background=CARD, foreground=TEXT2).pack(anchor="w", pady=(4, 0))
        self.coll_msg = tk.StringVar(value=f"Ingelogd als {self.s.get('discogs_user', '?')}.")
        tk.Label(g, textvariable=self.coll_msg, font=(self.ui, 9), background=CARD, foreground=TEXT2,
                 wraplength=self.px(900), justify="left").pack(anchor="w", pady=(6, 0))

    @staticmethod
    def release_id(text: str) -> int | None:
        """Release-id uit een geplakte Discogs-link (…/release/37654011-Naam) of een kaal nummer."""
        t = (text or "").strip()
        m = re.search(r"/release/(\d+)", t) or re.fullmatch(r"\[?r?(\d+)\]?", t)
        return int(m.group(1)) if m else None

    def _coll_buttons(self, state):
        for b in (self.coll_btn, self.coll_btn2):
            if b is not None:
                b.config(state=state)

    def _coll_add(self, from_url: bool = False):
        folders = self.s.get("folders") or []
        f = next((f for f in folders if f["name"] == self.coll_var.get()), None)
        if f is None:
            return
        if from_url:
            rid = self.release_id(self.coll_url.get())
            if rid is None:
                self.coll_msg.set("Dat is geen Discogs-link van een release. Plak een link als "
                                  "https://www.discogs.com/release/37654011.")
                return
        elif self.coll_rel is not None:
            rid = int(self.coll_rel.get("id"))
        else:
            return
        self.s["folder_id"] = f["id"]
        self.remember()
        token = self.s.get("discogs_token", "").strip()
        self._coll_buttons("disabled")
        self.coll_msg.set("Bezig…")

        def check():
            try:
                c = discogs_api.Client(token)
                self.q.put(("coll", ("checked", (rid, f, c.in_collection(rid)))))
            except Exception as e:  # noqa: BLE001
                self.q.put(("coll", ("err", str(e))))
        threading.Thread(target=check, daemon=True).start()

    def _coll_status(self, what, val):
        if not self._dalive() or getattr(self, "coll_box", None) is None:
            return
        try:
            if what == "err":
                self.coll_msg.set(f"Niet gelukt: {val}")
                self._coll_buttons("normal")
            elif what == "checked":
                rid, f, already = val
                if already:
                    names = {x["id"]: x["name"] for x in self.s.get("folders") or []}
                    where = ", ".join(names.get(i, str(i)) for i in already)
                    if not messagebox.askyesno("Staat al in je collectie",
                                               f"Deze cd staat al in je collectie (map: {where}).\n"
                                               f"Toch nog een exemplaar toevoegen aan '{f['name']}'?"):
                        self.coll_msg.set(f"Niet toegevoegd: staat al in je collectie ({where}).")
                        self._coll_buttons("normal")
                        return
                token = self.s.get("discogs_token", "").strip()

                def add():
                    try:
                        discogs_api.Client(token).add(f["id"], rid)
                        self.q.put(("coll", ("added", (f["name"], rid))))
                    except Exception as e:  # noqa: BLE001
                        self.q.put(("coll", ("err", str(e))))
                threading.Thread(target=add, daemon=True).start()
            elif what == "added":
                name, rid = val
                url = f"https://www.discogs.com/release/{rid}"
                # De cd staat nu in je collectie: een [geen/meerdere discogs] achter de map klopt niet meer.
                renamed = self._mark_folder(None)
                try:
                    session.set_discogs(self.session, url)
                    kept = f" De link is bewaard in de cd-map: {url}."
                except OSError as e:
                    kept = f" Let op: de link kon niet in de cd-map worden bewaard ({e})."
                self.update_head()
                self.coll_msg.set(f"✓ Toegevoegd aan je collectie, map '{name}'.{kept}{renamed}")
                if self.coll_btn2 is not None:
                    self.coll_btn2.config(state="normal")
        except tk.TclError:
            pass

    # ================================================================ instellingen

    def do_settings(self):
        w = tk.Toplevel(self.root)
        w.title("Instellingen")
        w.transient(self.root)
        w.resizable(False, False)
        w.configure(background=CARD)
        f = tk.Frame(w, background=CARD, padx=20, pady=18)
        f.pack(fill="both", expand=True)
        out = tk.StringVar(value=self.s["out_dir"])
        dpi = tk.StringVar(value=self.s["dpi"])
        exe = tk.StringVar(value=self.s.get("naps2", ""))
        prof = tk.StringVar(value=self.s.get("profile", naps2.PROFILE))
        dump = tk.StringVar(value=self.s.get("dump", ""))
        tok = tk.StringVar(value=self.s.get("discogs_token", ""))

        def pick(var, folder=True):
            d = (filedialog.askdirectory(initialdir=var.get() or str(Path.home()), parent=w) if folder else
                 filedialog.askopenfilename(filetypes=[("NAPS2.Console.exe", "NAPS2.Console.exe")], parent=w))
            if d:
                var.set(d)

        tk.Label(f, background=CARD, foreground=TEXT, font=(self.ui, 10), text="Opslaan in (elke cd krijgt hier een eigen map)").grid(row=0, column=0, columnspan=2, sticky="w")
        Ent(f, font=(self.ui, 10), textvariable=out, width=60).grid(row=1, column=0, sticky="we")
        Btn(f, text="Kiezen…", command=lambda: pick(out)).grid(row=1, column=1, padx=(6, 0))
        tk.Label(f, background=CARD, foreground=TEXT, font=(self.ui, 10), text="Resolutie (dpi) – 4800 leest het best").grid(row=2, column=0, sticky="w", pady=(14, 0))
        ttk.Combobox(f, textvariable=dpi, values=DPI_CHOICES, width=8, state="readonly").grid(row=3, column=0, sticky="w")
        tk.Label(f, background=CARD, foreground=TEXT, font=(self.ui, 10), text="NAPS2.Console.exe (leeg = zelf zoeken)").grid(row=4, column=0, sticky="w", pady=(14, 0))
        Ent(f, font=(self.ui, 10), textvariable=exe, width=60).grid(row=5, column=0, sticky="we")
        Btn(f, text="Kiezen…", command=lambda: pick(exe, False)).grid(row=5, column=1, padx=(6, 0))
        tk.Label(f, background=CARD, foreground=TEXT, font=(self.ui, 10), text="NAPS2-profiel").grid(row=6, column=0, sticky="w", pady=(14, 0))
        Ent(f, font=(self.ui, 10), textvariable=prof, width=30).grid(row=7, column=0, sticky="w")
        Btn(f, text="Hoe maak ik het profiel?", kind="subtle",
                   command=lambda: messagebox.showinfo("NAPS2-profiel", PROFILE_HELP, parent=w)).grid(row=7, column=0, sticky="e")
        pc = naps2.check_profile(prof.get())
        found = naps2.find_console(exe.get())
        tk.Label(f, background=CARD, foreground=TEXT2, font=(self.ui, 9), text=(f"NAPS2: {found}" if found else "NAPS2 niet gevonden") + f"\n{pc.note}",
                  wraplength=self.px(520), justify="left").grid(row=8, column=0, columnspan=2, sticky="w", pady=(14, 0))
        tk.Label(f, background=CARD, foreground=TEXT, font=(self.ui, 10), text="Discogs-map (met cd_releases.jsonl en de binnenring-index)").grid(row=9, column=0, sticky="w", pady=(14, 0))
        Ent(f, font=(self.ui, 10), textvariable=dump, width=60).grid(row=10, column=0, sticky="we")
        Btn(f, text="Kiezen…", command=lambda: pick(dump)).grid(row=10, column=1, padx=(6, 0))
        tk.Label(f, background=CARD, foreground=TEXT, font=(self.ui, 10),
                 text="Discogs-token (voor online zoeken en je collectie)").grid(row=11, column=0, sticky="w", pady=(14, 0))
        te = Ent(f, font=(self.mono, 10), textvariable=tok, width=60)
        te.e.configure(show="•")
        te.grid(row=12, column=0, sticky="we")
        Btn(f, text="Token maken", kind="subtle",
            command=lambda: webbrowser.open("https://www.discogs.com/settings/developers")).grid(row=12, column=1, padx=(6, 0))
        user = self.s.get("discogs_user")
        nf = len(self.s.get("folders") or [])
        tk.Label(f, background=CARD, foreground=TEXT2, font=(self.ui, 9), justify="left", wraplength=self.px(520),
                 text=(f"Ingelogd als {user}, {nf} collectiemappen. " if user and self.s.get("discogs_token") else "")
                 + "Maak het token op Discogs bij Settings → Developers → Generate new token. "
                   "Het wordt alleen op deze pc bewaard.").grid(row=13, column=0, columnspan=2, sticky="w", pady=(4, 0))

        def ok():
            self.s.update(out_dir=out.get().strip() or self.s["out_dir"], dpi=dpi.get(),
                          naps2=exe.get().strip(), profile=prof.get().strip() or naps2.PROFILE,
                          dump=dump.get().strip())
            new_tok = tok.get().strip()
            if new_tok != self.s.get("discogs_token", ""):
                self.s["discogs_token"] = new_tok
                for k in ("discogs_user", "folders", "folders_err", "folder_id"):
                    self.s.pop(k, None)
                self.sync_folders(new_tok)
            self.remember()
            w.destroy()

        bb = tk.Frame(f, background=CARD)
        bb.grid(row=14, column=0, columnspan=2, sticky="e", pady=(18, 0))
        Btn(bb, text="OK", kind="primary", command=ok).pack(side="right")
        Btn(bb, text="Annuleren", kind="subtle", command=w.destroy).pack(side="right", padx=6)
        return w


def _dpi_aware() -> None:
    """Zonder dit rekt Windows het venster bij 125/150 % schaal op als plaatje: korrelige letters."""
    if sys.platform != "win32":
        return
    import ctypes
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # per monitor
    except Exception:  # noqa: BLE001 - oudere Windows
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:  # noqa: BLE001
            pass


def main():
    _dpi_aware()
    root = tk.Tk()
    try:
        root.tk.call("tk", "scaling", root.winfo_fpixels("1i") / 72.0)
    except tk.TclError:
        pass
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


if __name__ == "__main__":
    main()
