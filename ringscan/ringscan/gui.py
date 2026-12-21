"""Het venster in de stijl van design/DESIGN-acadlo-stijl.md: kopbalk, zijbalk met de stappen en eerdere cd's.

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

from . import __version__, discogs, discogs_api, match, naps2, pipeline, review, session

DPI_CHOICES = ["1200", "2400", "3200", "4800"]

# Kleuren uit design/DESIGN-acadlo-stijl.md (oklch omgerekend naar sRGB)
P, P_HOVER = "#0044D5", "#0035B5"
BG = "#F9F7FC"          # achtergrond
CARD = "#FFFFFF"        # kaarten
MUTED = "#EFEDF2"       # invoervelden, chips
LINE = "#E7E2EA"        # randen
TEXT = "#0A050D"
TEXT2 = "#635E69"
SIDEBAR, SIDE_ACC = "#E2EBFD", "#1A1D42"
OK_FG, OK_BG = "#0B7A45", "#E3F4EA"
OK_SOLID = "#0FA05C"
CHK_FG, CHK_BG = "#9A6408", "#FCF1DC"
CHK_SOLID = "#E49E22"
ERR = "#E22248"
SEL_BG = "#EEF2FD"
ACCENT = P

FONTS_DIR = Path(__file__).with_name("fonts")


def load_fonts() -> None:
    """Bricolage Grotesque en JetBrains Mono meeleveren: alleen voor deze app laden (Windows)."""
    if sys.platform != "win32" or not FONTS_DIR.is_dir():
        return
    try:
        import ctypes
        for f in FONTS_DIR.glob("*.ttf"):
            ctypes.windll.gdi32.AddFontResourceExW(str(f), 0x10, 0)  # FR_PRIVATE
    except Exception:  # noqa: BLE001 - dan maar het standaardlettertype
        pass


class Btn(tk.Label):
    """Platte knop in de stijl van het ontwerp: primary (blauw), secondary (wit met rand) of ghost."""
    font = ("TkDefaultFont", 10)
    bold = ("TkDefaultFont", 10, "bold")

    def __init__(self, parent, text="", command=None, kind="secondary", width=None, state="normal",
                 big=False, **_):
        self.kind, self.command, self._state = kind, command, "normal"
        self._bg_parent = parent.cget("background")
        super().__init__(parent, text=text, cursor="hand2", padx=18 if big else 12, pady=8 if big else 5,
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
        if self.kind == "ghost":
            bg = MUTED if hover else self._bg_parent
            return bg, TEXT2 if not hover else TEXT, bg
        return (MUTED if hover else CARD), TEXT, LINE

    def _paint(self, hover):
        if self._state == "disabled":
            bg = self._bg_parent if self.kind == "ghost" else (MUTED if self.kind != "primary" else "#9DB3E8")
            super().configure(background=bg, foreground="#A9A3AE" if self.kind != "primary" else "#FFFFFF",
                              highlightbackground=bg if self.kind != "secondary" else LINE, cursor="arrow")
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

    def state(self, spec=None):
        if spec:
            self.configure(state="disabled" if "disabled" in spec else "normal")
        return (self._state,)

    def set_parent_bg(self, bg):
        self._bg_parent = bg
        self._paint(False)


class Ent(tk.Frame):
    """Invoerveld: grijs vlak met dunne rand, wit met blauwe rand als je erin typt."""
    def __init__(self, parent, textvariable=None, font=None, width=None, **_):
        super().__init__(parent, background=MUTED, highlightthickness=1, highlightbackground=LINE,
                         highlightcolor=LINE)
        self.e = tk.Entry(self, textvariable=textvariable, font=font, relief="flat", borderwidth=0,
                          highlightthickness=0, background=MUTED, foreground=TEXT, insertbackground=TEXT,
                          disabledbackground=MUTED, **({"width": width} if width else {}))
        self.e.pack(fill="x", padx=10, pady=6)
        self.e.bind("<FocusIn>", lambda e: self._focus(True), add="+")
        self.e.bind("<FocusOut>", lambda e: self._focus(False), add="+")

    def _focus(self, on):
        bg = CARD if on else MUTED
        self.configure(background=bg, highlightbackground=P if on else LINE)
        self.e.configure(background=bg)

    def bind(self, seq=None, func=None, add=None):
        return self.e.bind(seq, func, add)

    def focus_set(self):
        self.e.focus_set()

    def insert(self, *a):
        self.e.insert(*a)

    def delete(self, *a):
        self.e.delete(*a)

    def get(self):
        return self.e.get()


def set_bg(w, bg):
    """Achtergrond van een rij met alles erin (behalve invoervelden en gevulde knoppen)."""
    if isinstance(w, Btn):
        if w.kind == "ghost":
            w.set_parent_bg(bg)
        return
    if isinstance(w, (Ent, tk.Entry)):
        return
    if isinstance(w, (tk.Frame, tk.Label)) and not getattr(w, "keep_bg", False):
        w.configure(background=bg)
    for c in w.winfo_children():
        set_bg(c, bg)


def chip(parent, text, kind="muted", **kw) -> tk.Label:
    bg, fg = {"ok": (OK_BG, OK_FG), "warn": (CHK_BG, CHK_FG), "muted": (MUTED, TEXT2)}[kind]
    lb = tk.Label(parent, text=text, background=bg, foreground=fg, padx=7, pady=1, font=Btn.font[:1] + (9,), **kw)
    lb.keep_bg = True
    return lb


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

        load_fonts()
        self.ui = _pick_font("Bricolage Grotesque", "Segoe UI Variable Text", "Segoe UI", "DejaVu Sans", "TkDefaultFont")
        self.ui_b = _pick_font("Bricolage Grotesque SemiBold", self.ui)
        self.mono = _pick_font("JetBrains Mono", "Cascadia Mono", "Consolas", "DejaVu Sans Mono", "Courier New")
        Btn.font = (self.ui, 10)
        Btn.bold = (self.ui_b, 10, "bold" if self.ui_b == self.ui else "normal")
        self.hfont = (self.ui_b, 11, "bold" if self.ui_b == self.ui else "normal")
        self.h2font = (self.ui_b, 15, "bold" if self.ui_b == self.ui else "normal")
        st = ttk.Style()
        st.configure("TFrame", background=BG)
        st.configure("TLabel", background=BG, foreground=TEXT, font=(self.ui, 10))
        st.configure("Cap.TLabel", foreground=TEXT2)
        root.configure(background=BG)

        root.title(f"CD-Matrix Scanner {__version__}")
        self.k = max(1.0, root.winfo_fpixels("1i") / 96.0)  # schermschaal (1.25 bij 125 %)
        px = self.px
        root.geometry(f"{px(1240)}x{px(820)}")
        root.minsize(px(980), px(640))
        root.bind("<Control-s>", lambda e: self.save(close=False))

        # ---- kopbalk (48 px): woordmerk links, acties rechts
        nav = tk.Frame(root, background=BG, height=px(48))
        nav.pack(fill="x")
        nav.pack_propagate(False)
        tk.Frame(root, background=LINE, height=1).pack(fill="x")
        wm = tk.Frame(nav, background=BG)
        wm.pack(side="left", padx=16)
        tk.Label(wm, text="CD-Matrix", font=(self.ui_b, 13), background=BG, foreground=TEXT).pack(side="left")
        tk.Label(wm, text=" Scanner", font=(self.ui_b, 13), background=BG, foreground=P).pack(side="left")
        chip(wm, __version__).pack(side="left", padx=10)
        Btn(nav, text="⚙ Instellingen", kind="ghost", command=self.do_settings).pack(side="right", padx=(4, 12))
        self.btn_new = Btn(nav, text="Nieuwe cd", command=self.do_new)
        self.btn_new.pack(side="right", padx=4)
        self.saved = tk.StringVar()
        tk.Label(nav, textvariable=self.saved, font=(self.ui, 9), background=BG, foreground=TEXT2).pack(side="right", padx=10)

        shell = tk.Frame(root, background=BG)
        shell.pack(fill="both", expand=True)

        # ---- zijbalk: deze cd, de stappen, eerdere cd's
        side = tk.Frame(shell, background=SIDEBAR, width=px(236))
        side.pack(side="left", fill="y")
        side.pack_propagate(False)
        sp = tk.Frame(side, background=SIDEBAR, padx=12, pady=4)
        sp.pack(fill="both", expand=True)
        self._label(sp, "Deze cd")
        tr = tk.Frame(sp, background=SIDEBAR)
        tr.pack(fill="x", padx=8, pady=(0, 6))
        self.title = tk.StringVar()
        tk.Label(tr, textvariable=self.title, font=self.hfont, background=SIDEBAR, foreground=TEXT,
                 anchor="w", wraplength=px(150), justify="left").pack(side="left")
        self.chip = chip(tr, "")
        self.chip.pack(side="left", padx=6)
        self.dlink = tk.Label(sp, text="", font=(self.ui, 9, "underline"), background=SIDEBAR, foreground=P,
                              cursor="hand2", anchor="w", justify="left", wraplength=px(200))
        self.dlink_url = ""
        self.dlink.bind("<Button-1>", lambda e: self.dlink_url and webbrowser.open(self.dlink_url))
        self.dlink_anchor = tr
        self.step_tiles = []
        for i, name in enumerate(("Cd en naam", "Scannen", "Controleren en opslaan", "Zoeken op Discogs"), start=1):
            row = tk.Frame(sp, background=SIDEBAR, height=px(36), cursor="hand2")
            row.pack(fill="x", pady=1)
            row.pack_propagate(False)
            dot = tk.Label(row, text=str(i), width=2, font=(self.ui, 9), background=SIDEBAR, foreground=TEXT)
            dot.pack(side="left", padx=(10, 10))
            lab = tk.Label(row, text=name, font=(self.ui, 10), background=SIDEBAR, foreground=TEXT, anchor="w")
            lab.pack(side="left", fill="x")
            extra = tk.Label(row, text="", font=(self.ui, 8), background=SIDEBAR, foreground=TEXT2)
            extra.pack(side="right", padx=8)
            for w in (row, dot, lab, extra):
                w.bind("<Button-1>", lambda e, i=i: self.goto(i))
            self.step_tiles.append((row, dot, lab, extra))
        self._label(sp, "Eerdere cd's")
        self.recent = tk.Frame(sp, background=SIDEBAR)
        self.recent.pack(fill="x")
        more = tk.Label(sp, text="Alle cd's openen…", font=(self.ui, 10), background=SIDEBAR, foreground=P,
                        cursor="hand2", anchor="w")
        more.pack(fill="x", padx=8, pady=(4, 0))
        more.bind("<Button-1>", lambda e: self.do_reopen())

        # ---- inhoud (wisselt per stap) en onderbalk
        main = tk.Frame(shell, background=BG)
        main.pack(side="left", fill="both", expand=True)
        self.foot = tk.Frame(main, background=CARD)
        self.foot.pack(fill="x", side="bottom")
        tk.Frame(main, background=LINE, height=1).pack(fill="x", side="bottom")
        self.body = tk.Frame(main, background=BG, padx=20, pady=16)
        self.body.pack(fill="both", expand=True)

        self.show_step1()
        root.protocol("WM_DELETE_WINDOW", self.on_quit)
        root.after(100, self.poll)
        self.sync_folders()

    # ---- Discogs-collectie: bij de start één keer de mappen ophalen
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

    def px(self, n: float) -> int:
        return round(n * self.k)

    def _label(self, parent, text):
        tk.Label(parent, text=text.upper(), font=(self.ui, 8), background=parent.cget("background"),
                 foreground=TEXT2, anchor="w").pack(fill="x", padx=8, pady=(16, 6))

    def goto(self, i):
        if self.busy:
            return
        if i == 3 and self.step == 4 and self.json_path is not None:
            self.show_step3(self.json_path)
        elif i == 4 and self.step == 3:
            self.show_step4()

    def fill_recent(self):
        for w in self.recent.winfo_children():
            w.destroy()
        try:
            dirs = [d for d in Path(self.s["out_dir"]).iterdir() if (d / "sessie.json").is_file()]
        except OSError:
            dirs = []
        dirs.sort(key=lambda d: (d / "sessie.json").stat().st_mtime, reverse=True)
        shown = 0
        for d in dirs:
            if self.session is not None and d == self.session:
                continue
            info = session.read(d) or {}
            name = info.get("naam") or session.label(d)
            when = (info.get("einde") or info.get("begin") or "")[:10]
            state = "afgesloten" if info.get("status") == "afgesloten" else "open"
            fr = tk.Frame(self.recent, background=SIDEBAR, cursor="hand2", padx=8, pady=3)
            fr.pack(fill="x")
            a = tk.Label(fr, text=name, font=(self.ui, 10), background=SIDEBAR, foreground=TEXT, anchor="w")
            a.pack(fill="x")
            b = tk.Label(fr, text=f"{when} · {state}", font=(self.ui, 8), background=SIDEBAR, foreground=TEXT2, anchor="w")
            b.pack(fill="x")
            for w in (fr, a, b):
                w.bind("<Button-1>", lambda e, d=d: self.open_session(d))
            shown += 1
            if shown >= 6:
                break
        if not shown:
            tk.Label(self.recent, text="Nog geen", font=(self.ui, 9), background=SIDEBAR, foreground=TEXT2,
                     anchor="w").pack(fill="x", padx=8)

    # ================================================================ algemeen
    def clear(self):
        for w in (*self.body.winfo_children(), *self.foot.winfo_children()):
            w.destroy()

    def set_step(self, n: int, extra: dict | None = None):
        self.step = n
        for i, (row, dot, lab, ex) in enumerate(self.step_tiles, start=1):
            on = i == n
            bg = SIDE_ACC if on else SIDEBAR
            for w in (row, lab, ex):
                w.configure(background=bg)
            lab.configure(foreground="#FFFFFF" if on else (TEXT if i < n else TEXT2))
            ex.configure(foreground="#C9CCE6" if on else TEXT2, text=(extra or {}).get(i, ""))
            if i < n:
                dot.configure(text="✓", background=OK_SOLID, foreground="#FFFFFF")
            elif on:
                dot.configure(text=str(i), background="#3A3D66", foreground="#FFFFFF")
            else:
                dot.configure(text=str(i), background="#D3DCF2", foreground=TEXT2)
        self.update_head()
        self.fill_recent()

    def update_head(self):
        if self.session is None:
            self.title.set("Nieuwe cd")
            self.chip.configure(text="", background=SIDEBAR)
        else:
            self.title.set(session.label(self.session))
            self.chip.configure(text="open", background=OK_BG, foreground=OK_FG)
        url = session.discogs_url(self.session) if self.session is not None else ""
        self.dlink_url = url
        self.dlink.configure(text=f"In je collectie: release {url.rstrip('/').rsplit('/', 1)[-1]} ↗" if url else "")
        if url:
            self.dlink.pack(after=self.dlink_anchor, fill="x", padx=8, pady=(2, 0))
        else:
            self.dlink.pack_forget()
        self.saved.set(self.saved_at)

    def card(self, parent, **pack) -> tk.Frame:
        c = tk.Frame(parent, background=CARD, highlightthickness=1, highlightbackground=LINE, highlightcolor=LINE)
        c.pack(**({"fill": "x"} | pack))
        return c

    def card_head(self, c, title, sub=""):
        hd = tk.Frame(c, background=CARD, padx=14, pady=8)
        hd.pack(fill="x")
        tk.Label(hd, text=title, font=self.hfont, background=CARD, foreground=TEXT).pack(side="left")
        if sub:
            tk.Label(hd, text=sub, font=(self.ui, 9), background=CARD, foreground=TEXT2).pack(side="left", padx=8)
        tk.Frame(c, background=LINE, height=1).pack(fill="x")
        return hd

    def footbar(self):
        fb = tk.Frame(self.foot, background=CARD, padx=20, pady=12)
        fb.pack(fill="x")
        return fb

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
        inner = tk.Frame(c, background=CARD, padx=24, pady=22)
        inner.pack(fill="x")
        if note:
            tk.Label(inner, text=note, background=OK_BG, foreground=OK_FG, font=(self.ui, 10), padx=10, pady=6,
                     anchor="w", justify="left").pack(fill="x", pady=(0, 16))
        tk.Label(inner, text="Welke cd ga je scannen?", font=self.h2font, background=CARD,
                 foreground=TEXT).pack(anchor="w")
        tk.Label(inner, text="Geef de cd een naam, bijvoorbeeld artiest – titel. De app maakt er een eigen map voor in "
                             f"{self.s['out_dir']}.", font=(self.ui, 10), background=CARD, foreground=TEXT2,
                 wraplength=self.px(760), justify="left").pack(anchor="w", pady=(4, 14))
        row = tk.Frame(inner, background=CARD)
        row.pack(fill="x")
        self.name = tk.StringVar()
        e = Ent(row, textvariable=self.name, font=(self.ui, 12), width=48)
        e.pack(side="left")
        e.bind("<Return>", lambda ev: self.start_session())
        Btn(row, text="Volgende", kind="primary", big=True, command=self.start_session).pack(side="left", padx=10)
        e.focus_set()
        tk.Label(inner, text="Een eerdere cd verbeteren? Kies hem links onder Eerdere cd's.", font=(self.ui, 9),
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
            messagebox.showerror("Nieuwe cd", f"Kan de map niet maken in {out}:\n{e}\n\nKies een andere map bij ⚙ Instellingen.")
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
        if d:
            self.open_session(Path(d), asked=True)

    def open_session(self, d: Path, asked: bool = False):
        if not asked and (self.busy or not self.confirm_discard()):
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
        inner = tk.Frame(c, background=CARD, padx=24, pady=22)
        inner.pack(fill="x")
        if second:
            msg = ("Tweede scan: draai de cd een kwartslag, met dezelfde kant naar beneden, en leg hem weer in de hoek "
                   "van de glasplaat. Zo valt het licht anders op de gravures.")
        else:
            msg = ("Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, tegen beide randen. "
                   "Deksel dicht.")
        tk.Label(inner, text="Scan de binnenring", font=self.h2font, background=CARD, foreground=TEXT).pack(anchor="w")
        tk.Label(inner, text=msg, font=(self.ui, 11), background=CARD, foreground=TEXT, wraplength=self.px(820),
                 justify="left").pack(anchor="w", pady=(6, 4))
        tk.Label(inner, text=f"{self.s['dpi']} dpi · dit duurt een paar minuten (scanner) en ± een halve minuut (lezen).",
                 font=(self.ui, 9), background=CARD, foreground=TEXT2).pack(anchor="w", pady=(0, 16))
        self.btn_scan = Btn(inner, text="Scan binnenring", kind="primary", big=True,
                            command=lambda: self.do_scan(second))
        self.btn_scan.pack(anchor="w")
        self.status = tk.StringVar()
        self.pb = ttk.Progressbar(inner, maximum=1.0)
        tk.Label(inner, textvariable=self.status, font=(self.ui, 10), background=CARD, foreground=TEXT2).pack(anchor="w", pady=(16, 4))
        self.pb.pack(fill="x")
        if second or self.json_path is not None:
            fb = self.footbar()
            Btn(fb, text="← Terug naar controleren", command=lambda: self.show_step3(self.json_path)).pack(side="left")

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
        tb = self.card_head(rc, "Binnenring", "vanaf 12 uur · klik een code om hem te zien")
        self.flip_var, self.mirror_var = tk.BooleanVar(), tk.BooleanVar()

        def toggle(var, btn, label):
            var.set(not var.get())
            self.set_view()

        def show_toggle(var, btn, label):
            btn.configure(text=("✓ " if var.get() else "") + label)
        for var, label in ((self.flip_var, "Op zijn kop"), (self.mirror_var, "Spiegelen")):
            b = Btn(tb, text=label, kind="ghost")
            b.configure(command=lambda var=var, b=b, label=label: toggle(var, b, label))
            var.trace_add("write", lambda *_, var=var, b=b, label=label: show_toggle(var, b, label))
            b.pack(side="right")
        Btn(tb, text="Contrast", kind="ghost", command=self.toggle_invert).pack(side="right")
        Btn(tb, text="Hele ring", kind="ghost", command=self.fit).pack(side="right")
        Btn(tb, text="+", kind="ghost", width=2, command=lambda: self.set_zoom(self.zoom * 1.25)).pack(side="right")
        Btn(tb, text="−", kind="ghost", width=2, command=lambda: self.set_zoom(self.zoom / 1.25)).pack(side="right")
        cf = tk.Frame(rc, background=CARD)
        cf.pack(fill="x", pady=3)
        self.canvas = tk.Canvas(cf, background="#111111", highlightthickness=0, height=self.px(200))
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
        self._auto_fit = True
        c.bind("<Configure>", self._first_fit, add="+")

        # ---- de codes
        cc = self.card(self.body, fill="both", expand=True, pady=(16, 0))
        hd = self.card_head(cc, "Codes")
        self.count_ok = chip(hd, "", "ok")
        self.count_ok.pack(side="left", padx=(10, 4))
        self.count_chk = chip(hd, "", "warn")
        self.count_chk.pack(side="left")
        holder = tk.Frame(cc, background=CARD)
        holder.pack(fill="both", expand=True)
        self.list_canvas = tk.Canvas(holder, highlightthickness=0, background=CARD)
        lsb = ttk.Scrollbar(holder, orient="vertical", command=self.list_canvas.yview)
        self.list_canvas.configure(yscrollcommand=lsb.set)
        self.list_canvas.pack(side="left", fill="both", expand=True)
        lsb.pack(side="right", fill="y")
        self.list_frame = tk.Frame(self.list_canvas, background=CARD, padx=14, pady=4)
        win = self.list_canvas.create_window((0, 0), window=self.list_frame, anchor="nw")
        self.list_frame.bind("<Configure>", lambda e: self.list_canvas.configure(scrollregion=self.list_canvas.bbox("all")))
        self.list_canvas.bind("<Configure>", lambda e: self.list_canvas.itemconfigure(win, width=e.width))

        # ---- onderbalk
        fb = self.footbar()
        self.btn_scan2 = Btn(fb, text="Tweede scan", command=lambda: self.show_step2(second=True),
                             state="normal" if self.last is not None and len(self.last.scans) < 2 else "disabled")
        self.btn_scan2.pack(side="left")
        Btn(fb, text="Map openen", kind="ghost", command=lambda: self.session and open_path(self.session)).pack(side="left", padx=8)
        Btn(fb, text="Opslaan en afsluiten", kind="primary", big=True, command=lambda: self.save(close=True)).pack(side="right")
        Btn(fb, text="Zoeken op Discogs →", command=self.show_step4).pack(side="right", padx=8)
        Btn(fb, text="Opslaan", kind="ghost", command=lambda: self.save(close=False)).pack(side="right")

        self.build_rows()

    # ---- ring
    def _first_fit(self, event):
        # Standaard "Hele ring": opnieuw passend maken zolang je zelf niet hebt ingezoomd,
        # ook als het venster nog van maat verandert (bijv. door de schermschaal).
        if self._auto_fit and event.width > 300 and event.width != getattr(self, "_fit_w", 0):
            self._fit_w = event.width
            self.root.after_idle(lambda: self.fit(auto=True))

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
        self.canvas.configure(scrollregion=(0, 0, w, h), height=min(h, self.px(520)))  # 2× de oude band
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
        self._auto_fit = False
        self.zoom = max(0.05, min(6.0, z))
        self.render()

    def fit(self, auto: bool = False):
        self._auto_fit = True
        w = max(200, self.canvas.winfo_width())
        self.zoom = max(0.05, min(6.0, w / self.base.width))
        self.render()
        self.canvas.xview_moveto(0)
        self.canvas.yview_moveto(0)

    def toggle_invert(self):
        self.inverted = not self.inverted
        self.render()

    def jump(self, i):
        if self.selected == i:
            return
        self.selected = i
        for k, row in self.rows.items():
            set_bg(row["frame"], SEL_BG if k == i else CARD)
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
            self.zoom, self._auto_fit = want, False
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
        self.count_ok.config(text=f"{ok} akkoord")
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
            idx = [i for (kk, i, _f) in order if kk == k]
            hd = tk.Frame(self.list_frame, background=CARD)
            hd.pack(fill="x", pady=(12, 4))
            tk.Label(hd, text=k.upper(), font=(self.ui, 8), background=CARD, foreground=TEXT2).pack(side="left")
            if idx:
                tk.Label(hd, text=str(len(idx)), font=(self.ui, 8), background=CARD, foreground=TEXT2).pack(side="left", padx=6)
            Btn(hd, text="+ Toevoegen", kind="ghost", command=lambda k=k: self.add_field(k)).pack(side="right")
            if not idx:
                tk.Label(self.list_frame, text="Nog niets · " + KIND_SHORT[k][1], font=(self.ui, 9), background=CARD,
                         foreground=TEXT2, anchor="w").pack(fill="x", padx=(44, 0), pady=(0, 4))
            for i in idx:
                self.rows[i]["frame"].pack(fill="x", pady=1)
        self.counts()
        if hasattr(self, "photo"):
            self.draw_rects()

    def _card(self, i, f):
        """Eén code als kaart (nog niet geplaatst: build_rows zet hem onder zijn soort)."""
        fr = tk.Frame(self.list_frame, background=CARD, padx=8, pady=6)
        g = fr
        g.columnconfigure(1, weight=1)
        tk.Label(g, text=f"{i + 1}", width=3, font=(self.ui, 9), background=CARD, foreground=TEXT2).grid(row=0, column=0, padx=(0, 6))
        kind = tk.StringVar(value=f["soort"] if f["soort"] in review.KINDS else "Other")
        text = tk.StringVar(value=f["tekst"])
        e = Ent(g, textvariable=text, font=(self.mono, 12))
        e.grid(row=0, column=1, sticky="we", padx=(0, 10))
        st = chip(g, "")
        st.grid(row=0, column=2, sticky="w", padx=(0, 10))
        okb = Btn(g, text="✓ Klopt", width=8)
        okb.grid(row=0, column=3, padx=(0, 4))
        Btn(g, text="✕", kind="ghost", width=2, command=lambda i=i: self.remove(i)).grid(row=0, column=4)
        g.columnconfigure(2, minsize=self.px(170))
        if f["toegevoegd"]:
            info = "Zelf toegevoegd"
        else:
            info = f"OCR las: {f['ocr_tekst']}"
        info_lb = tk.Label(g, text=info, font=(self.ui, 9), background=CARD, foreground=TEXT2, anchor="w")
        info_lb.grid(row=1, column=1, columnspan=4, sticky="w", pady=(3, 0))

        def mark(f=f, st=st, okb=okb, info_lb=info_lb):
            pct = f"{f['ocr_zekerheid'] * 100:.0f}%"
            if f.get("gecontroleerd"):
                st.config(text="akkoord", background=OK_BG, foreground=OK_FG)
            elif self.sure(f):
                st.config(text=f"zeker {pct}", background=OK_BG, foreground=OK_FG)
            else:
                st.config(text=f"controleren {pct}" if not f["toegevoegd"] else "controleren",
                          background=CHK_BG, foreground=CHK_FG)
            okb.state(["disabled"] if f.get("gecontroleerd") else ["!disabled"])
            if f.get("gecontroleerd") and not f["toegevoegd"]:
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

        def sync(*_, f=f, kind=kind, text=text, mark=mark):
            if f["soort"] != kind.get() and not self._rebuild_pending:
                # Andere soort: de kaart verhuist naar die groep.
                self._rebuild_pending = True
                self.root.after_idle(self.build_rows)
            f["soort"], f["tekst"] = kind.get(), text.get()
            if not f.get("gecontroleerd"):
                f["gecontroleerd"] = True
                mark()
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
        for w in (fr, info_lb):
            w.bind("<Button-1>", lambda ev, i=i: self.jump(i), add="+")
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
        tk.Label(top, text="Zoeken op Discogs", font=self.h2font, background=CARD, foreground=TEXT).pack(anchor="w")
        codes = " · ".join(ln.text for ln in lines) or "geen codes"
        tk.Label(top, text=f"Gezocht met: {codes}", font=(self.mono, 10), background=CARD, foreground=TEXT2,
                 anchor="w", justify="left", wraplength=self.px(1050)).pack(anchor="w", pady=(4, 0))
        self.status = tk.StringVar(value="Zoeken in de Discogs-dump…")
        tk.Label(top, textvariable=self.status, font=(self.ui, 10), background=CARD, foreground=TEXT,
                 anchor="w", justify="left", wraplength=self.px(1050)).pack(anchor="w", pady=(8, 4))
        self.pb = ttk.Progressbar(top, maximum=1.0)
        self.pb.pack(fill="x")

        wrap = tk.Frame(self.body, background=BG)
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

        fb = self.footbar()
        Btn(fb, text="← Terug naar controleren", kind="primary",
                   command=lambda: not self.busy and self.show_step3(self.json_path)).pack(side="left")
        Btn(fb, text="Map openen", kind="ghost", command=lambda: self.session and open_path(self.session)).pack(side="left", padx=8)
        tk.Label(fb, text="Bij precies één uitgave kun je hem aan je Discogs-collectie toevoegen.", font=(self.ui, 9),
                 background=CARD, foreground=TEXT2).pack(side="right")
        self.coll_box = None

        if not lines:
            self.status.set("Er zijn geen codes om mee te zoeken. Ga terug en vul ze in.")
            return
        self.busy = True
        self.btn_new.config(state="disabled")
        threading.Thread(target=self._wrap, args=(self._discogs_job, self.s.get("dump") or "", lines,
                                                  self.s.get("discogs_token", "").strip()), daemon=True).start()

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
            self._progress("Discogs-index openen", 0.02)
            idx = discogs.Index(Path(dump))
            try:
                res = match.search(idx, lines, self._progress)
                info = idx.info
            finally:
                idx.close()
            cands = [c for c in res.candidates if self.all_match(c)]
            source = "lokale dump"
        if token and not cands:
            self._progress("Online zoeken op Discogs", 0.05)
            res = discogs_api.online_search(discogs_api.Client(token), lines, self._progress)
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
        if self.step != 4:
            return
        extra = f" ({info.releases:_} cd's in de dump)".replace("_", ".") if info else ""
        if n == 1:
            msg = "Gevonden: één uitgave heeft alle codes."
        elif n:
            msg = f"Gevonden: {n} uitgaven hebben alle codes. Kijk naar hoes, boekje of barcode."
        else:
            msg = "Geen uitgave op Discogs heeft al deze codes."
        self.status.set(f"{msg}{extra} Gezocht in: {source}.{mark_note}")
        if n == 1:
            self._coll_panel(cands[0].rel)
        try:
            self.pb["value"] = 1.0
        except tk.TclError:
            pass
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
            if self.json_path is not None:
                self.json_path = new / self.json_path.name
            self.session = new
            self.last = None
            self.update_head()
            self.fill_recent()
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
        if box is None or self.step != 4:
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
                Btn(g, text="Opnieuw proberen", kind="ghost", command=self.sync_folders).pack(anchor="w", pady=(6, 0))
            return
        row = tk.Frame(g, background=CARD)
        row.pack(anchor="w", fill="x", pady=(6, 0))
        tk.Label(row, text="Map", font=(self.ui, 10), background=CARD, foreground=TEXT2).pack(side="left")
        names = [f["name"] for f in folders]
        last = next((f["name"] for f in folders if f["id"] == self.s.get("folder_id")), None)
        default = last or next((f["name"] for f in folders if f["id"] == 1), names[0])
        self.coll_var = tk.StringVar(value=default)
        ttk.Combobox(row, textvariable=self.coll_var, values=names, state="readonly",
                     width=max(18, min(40, max(len(n) for n in names) + 2))).pack(side="left", padx=8)
        self.coll_btn = Btn(row, text="Toevoegen aan collectie", kind="primary", command=self._coll_add)
        self.coll_btn.pack(side="left")
        self.coll_msg = tk.StringVar(value=f"Ingelogd als {self.s.get('discogs_user', '?')}.")
        tk.Label(g, textvariable=self.coll_msg, font=(self.ui, 9), background=CARD, foreground=TEXT2,
                 wraplength=self.px(900), justify="left").pack(anchor="w", pady=(6, 0))

    def _coll_add(self):
        folders = self.s.get("folders") or []
        f = next((f for f in folders if f["name"] == self.coll_var.get()), None)
        if f is None or self.coll_rel is None:
            return
        self.s["folder_id"] = f["id"]
        self.remember()
        rid = int(self.coll_rel.get("id"))
        token = self.s.get("discogs_token", "").strip()
        self.coll_btn.config(state="disabled")
        self.coll_msg.set("Bezig…")

        def check():
            try:
                c = discogs_api.Client(token)
                self.q.put(("coll", ("checked", (rid, f, c.in_collection(rid)))))
            except Exception as e:  # noqa: BLE001
                self.q.put(("coll", ("err", str(e))))
        threading.Thread(target=check, daemon=True).start()

    def _coll_status(self, what, val):
        if self.step != 4 or getattr(self, "coll_box", None) is None:
            return
        try:
            if what == "err":
                self.coll_msg.set(f"Niet gelukt: {val}")
                self.coll_btn.config(state="normal")
            elif what == "checked":
                rid, f, already = val
                if already:
                    names = {x["id"]: x["name"] for x in self.s.get("folders") or []}
                    where = ", ".join(names.get(i, str(i)) for i in already)
                    if not messagebox.askyesno("Staat al in je collectie",
                                               f"Deze cd staat al in je collectie (map: {where}).\n"
                                               f"Toch nog een exemplaar toevoegen aan '{f['name']}'?"):
                        self.coll_msg.set(f"Niet toegevoegd: staat al in je collectie ({where}).")
                        self.coll_btn.config(state="normal")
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
                try:
                    session.set_discogs(self.session, url)
                    kept = f" De link is bewaard in de cd-map: {url}"
                except OSError as e:
                    kept = f" Let op: de link kon niet in de cd-map worden bewaard ({e})."
                self.update_head()
                self.coll_msg.set(f"✓ Toegevoegd aan je collectie, map '{name}'.{kept}")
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
        Btn(f, text="Hoe maak ik het profiel?", kind="ghost",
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
        Btn(f, text="Token maken", kind="ghost",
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
            if self.step == 1:
                self.show_step1()
            elif self.step == 2:
                self.show_step2()

        bb = tk.Frame(f, background=CARD)
        bb.grid(row=14, column=0, columnspan=2, sticky="e", pady=(18, 0))
        Btn(bb, text="OK", kind="primary", command=ok).pack(side="right")
        Btn(bb, text="Annuleren", kind="ghost", command=w.destroy).pack(side="right", padx=6)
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
    # Tk rekent punten om met de echte schaal van het scherm (96 dpi = 100 %).
    try:
        root.tk.call("tk", "scaling", root.winfo_fpixels("1i") / 72.0)
    except tk.TclError:
        pass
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
