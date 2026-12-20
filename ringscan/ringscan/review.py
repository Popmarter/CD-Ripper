"""Nakijken: bovenin de hele ring als één doorlopende strook om met het oog te lezen, eronder
per regel wat de OCR las, om te verbeteren. Opslaan geeft binnenring-<nr>-gecontroleerd.txt en .json.

Opgeslagen formaat (.json, UTF-8), bedoeld als invoer voor het zoeken op Discogs:

    {
      "versie": 1,
      "datum": "2026-12-20T09:30:00",
      "bron": "binnenring-1.json",          # de OCR-uitslag waar dit op gebaseerd is
      "scans": [{"bestand": "scan-1.png", "dpi": 4800, "nummer": 1}],
      "velden": [
        {
          "soort": "Matrix / Runout",        # of Mastering SID Code, Mould SID Code, Other
          "tekst": "827 709-2 01 >",         # na controle (dit is de feitelijke tekst)
          "ocr_tekst": "827 705-2 01 2",     # wat de OCR las ("" bij een toegevoegd veld)
          "ocr_zekerheid": 0.89,
          "gewijzigd": true,                 # tekst wijkt af van de OCR
          "toegevoegd": false,               # met 'Veld toevoegen' erbij gezet
          "straal_mm": 19.4, "hoek_begin": 47.0, "hoek_lengte": 60.0   # plek op de ring
        }
      ]
    }

De soorten zijn de namen van de identifiers op Discogs."""

from __future__ import annotations

import datetime as _dt
import json
import math
import re
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, ttk

from PIL import Image, ImageOps, ImageTk

from . import ring

KINDS = ["Matrix / Runout", "Mastering SID Code", "Mould SID Code", "Other"]
# Wat er in de keuzelijst staat: de soort met een voorbeeld, en een korte uitleg onder het veld.
KIND_LABELS = {
    "Matrix / Runout": "Matrix / Runout – nummer in de spiegelende rand, bijv. 827 709-2 01",
    "Mastering SID Code": "Mastering SID Code – IFPI L…, in de spiegelende rand bij de matrix",
    "Mould SID Code": "Mould SID Code – IFPI zonder L, in het doorzichtige plastic",
    "Other": "Other – overige tekst",
}
KIND_HELP = {
    "Matrix / Runout": "Het matrixnummer en andere tekst in de spiegelende rand, zoals 'MADE IN GERMANY BY PMDC'.",
    "Mastering SID Code": "IFPI, een L en 3-4 tekens (bijv. IFPI L134). Staat meestal in de spiegelende rand, "
                          "vlak bij het matrixnummer. Alleen 'L134' tikken mag.",
    "Mould SID Code": "IFPI en 4-5 tekens zonder L (bijv. IFPI 0164). Staat in het doorzichtige plastic rond "
                      "het gat, vaak heel vaag. Alleen '0164' tikken mag.",
    "Other": "Tekst die nergens anders bij hoort.",
}
LABEL_KIND = {v: k for k, v in KIND_LABELS.items()}
STRIP_WRAP = 20  # graden die na 360° nog eens getoond worden, zodat tekst over 12 uur heel blijft
SURE = 0.80
GREEN, ORANGE, WHITE = "#cfeccf", "#ffd9a8", "#ffffff"


def guess_kind(text: str) -> str:
    t = text.upper().replace(" ", "")
    if t.startswith("IFPIL"):
        return "Mastering SID Code"
    if t.startswith("IFPI"):
        return "Mould SID Code"
    return "Matrix / Runout"


def normalize(kind: str, text: str) -> str:
    """SID-codes in de vorm van Discogs: 'IFPI L134' / 'IFPI 0164'. IFPI hoeft niet getikt te
    worden; 'ifpi', 'ipfi' of 'IFPI0164' worden rechtgezet."""
    t = " ".join(text.split())
    if kind not in ("Mastering SID Code", "Mould SID Code") or not t:
        return t
    t = t.upper()
    t = re.sub(r"^(?:IFPI|IPFI|IFIP|IFP|IPF)\s*", "", t)
    if kind == "Mastering SID Code":
        t = re.sub(r"^L\s*", "", t)
        return f"IFPI L{t}"
    return f"IFPI {t}"


def load_fields(data: dict) -> list[dict]:
    return [{
        "soort": guess_kind(r["tekst"]), "tekst": r["tekst"], "ocr_tekst": r["tekst"],
        "ocr_zekerheid": r.get("zekerheid", 0.0), "status": r.get("status", ""),
        "straal_mm": r.get("straal_mm"), "hoek_begin": r.get("hoek_begin"), "hoek_lengte": r.get("hoek_lengte"),
        "regelhoogte_mm": r.get("regelhoogte_mm", 1.5), "toegevoegd": False,
        "stand": r.get("stand", "rechtop"),
    } for r in data.get("regels", [])]


def save(json_path: Path, data: dict, fields: list[dict]) -> tuple[Path, Path]:
    """Schrijft binnenring-<nr>-gecontroleerd.json en .txt naast de OCR-uitslag."""
    stem = json_path.stem + "-gecontroleerd"
    out = []
    for f in fields:
        if not f["tekst"].strip():
            continue
        out.append({
            "soort": f["soort"], "tekst": normalize(f["soort"], f["tekst"]), "ocr_tekst": f["ocr_tekst"],
            "ocr_zekerheid": f["ocr_zekerheid"],
            "gewijzigd": normalize(f["soort"], f["tekst"]) != f["ocr_tekst"], "toegevoegd": f["toegevoegd"],
            "straal_mm": f["straal_mm"], "hoek_begin": f["hoek_begin"], "hoek_lengte": f["hoek_lengte"],
            "regelhoogte_mm": f.get("regelhoogte_mm"), "stand": f.get("stand", "rechtop"),
        })
    doc = {"versie": 1, "datum": _dt.datetime.now().isoformat(timespec="seconds"),
           "bron": json_path.name, "scans": data.get("scans", []), "velden": out}
    jp = json_path.with_name(stem + ".json")
    jp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    L = ["CD-binnenring (gecontroleerd)", "=" * 28,
         f"Datum: {_dt.datetime.now():%d-%m-%Y %H:%M}",
         "Scans: " + ", ".join(s["bestand"] for s in data.get("scans", [])), ""]
    w = max((len(f["soort"]) for f in out), default=0) + 1
    for f in out:
        L.append(f"{(f['soort'] + ':').ljust(w)} {f['tekst']}")
    if not out:
        L.append("(geen tekst)")
    tp = json_path.with_name(stem + ".txt")
    tp.write_text("\r\n".join(L) + "\r\n", encoding="utf-8-sig")
    return jp, tp


def strip_from_overview(img: Image.Image) -> tuple[Image.Image, int]:
    """De vier kwarten van ring-ontrold-N.png (elk 100°: 5° overlap aan beide kanten) naast
    elkaar als één strook van 0° tot 360° + STRIP_WRAP°. Geeft de strook en de hoogte van een
    kwart (= de hoogte van de strook)."""
    H = (img.height - 3 * ring.OV_GAP) // 4
    Wq = img.width
    x0, x1 = round(Wq * 5 / 100), round(Wq * 95 / 100)
    parts = [img.crop((x0, k * (H + ring.OV_GAP), x1, k * (H + ring.OV_GAP) + H)) for k in range(4)]
    w90 = x1 - x0
    wrap = round(w90 * STRIP_WRAP / 90)
    out = Image.new(img.mode, (4 * w90 + wrap, H))
    for k, p in enumerate(parts):
        out.paste(p, (k * w90, 0))
    out.paste(parts[0].crop((0, 0, wrap, H)), (4 * w90, 0))
    return out, H


def strip_rects(width: int, height: int, quarter_width: int, r_mm: float, height_mm: float,
                a0: float, span: float) -> list[tuple[float, float, float, float]]:
    """Waar een regel in de strook staat (pixels), ook nog eens in het herhaalde stuk na 360°."""
    ppm = quarter_width / (math.radians(100) * ring.OV_REF)
    y0 = max(0.0, (ring.RING_MAX - r_mm - height_mm * 0.6) * ppm)
    y1 = min(float(height), (ring.RING_MAX - r_mm + height_mm * 0.6) * ppm)
    per_deg = (width) / (360 + STRIP_WRAP)
    out = []
    for sh in (-360, 0, 360):
        s0, s1 = a0 + sh, a0 + sh + span
        lo, hi = max(s0, 0.0), min(s1, 360.0 + STRIP_WRAP)
        if hi > lo:
            out.append((lo * per_deg, y0, hi * per_deg, y1))
    return out


class Review(tk.Toplevel):
    """Het nakijkvenster bij één OCR-uitslag (binnenring-<nr>.json)."""

    def __init__(self, master, json_path: Path):
        super().__init__(master)
        self.json_path = Path(json_path)
        self.data = json.loads(self.json_path.read_text(encoding="utf-8"))
        checked = self.json_path.with_name(self.json_path.stem + "-gecontroleerd.json")
        self.fields = load_fields(self.data)
        if checked.is_file():
            # Eerder nagekeken: daar verder mee.
            prev = json.loads(checked.read_text(encoding="utf-8"))
            stand = {r["tekst"]: r.get("stand", "rechtop") for r in self.data.get("regels", [])}
            self.fields = [{**f, "status": "", "regelhoogte_mm": f.get("regelhoogte_mm", 1.5),
                            "stand": f.get("stand", stand.get(f["ocr_tekst"], "rechtop"))}
                           for f in prev.get("velden", [])]
        self.title(f"Nakijken – {self.json_path.parent.name} – {self.json_path.name}")
        self.geometry("1280x800")
        self.minsize(900, 500)

        img_path = self.json_path.with_name(self.data.get("ring_ontrold", "ring-ontrold-1.png"))
        with Image.open(img_path) as im:
            ov = im.convert("L")
        self.quarter_w = ov.width
        self.base, _ = strip_from_overview(ov)
        self.zoom = 1.0
        self.inverted = False
        self.mirror = False  # links-rechts gespiegeld tonen (voor gespiegeld gegraveerde tekst)
        self.flip = False  # op zijn kop tonen
        self.selected: int | None = None
        self.rows: list[dict] = []

        # Geen verschuifbare scheiding: op Windows kon die de strook bij het openen helemaal
        # dichtklappen. De strook krijgt bij "Hele ring" zelf de juiste hoogte.
        self.first_fit = True

        # ---- boven: de hele ring als één strook
        top = ttk.Frame(self)
        top.pack(fill="x")
        tb = ttk.Frame(top, padding=4)
        tb.pack(fill="x")
        self.tb = tb
        ttk.Button(tb, text="Zoom −", command=lambda: self.set_zoom(self.zoom / 1.25)).pack(side="left")
        ttk.Button(tb, text="Zoom +", command=lambda: self.set_zoom(self.zoom * 1.25)).pack(side="left", padx=4)
        ttk.Button(tb, text="Hele ring", command=self.fit).pack(side="left")
        ttk.Button(tb, text="Contrast omdraaien", command=self.toggle_invert).pack(side="left", padx=4)
        self.mirror_var = tk.BooleanVar(value=False)
        self.flip_var = tk.BooleanVar(value=False)
        ttk.Checkbutton(tb, text="Spiegelen", variable=self.mirror_var, command=self.set_view).pack(side="left", padx=4)
        ttk.Checkbutton(tb, text="Op zijn kop", variable=self.flip_var, command=self.set_view).pack(side="left")
        ttk.Label(tb, text=f"Hele ring vanaf 12 uur met de klok mee (de eerste {STRIP_WRAP}° aan het eind nog eens). "
                           "Scrollen of slepen = opzij, Ctrl+scrollen = zoomen.",
                  foreground="#555", wraplength=520).pack(side="left", padx=8)
        cf = ttk.Frame(top)
        cf.pack(fill="both", expand=True)
        self.canvas = tk.Canvas(cf, background="#333", highlightthickness=0, height=260)
        xs = ttk.Scrollbar(cf, orient="horizontal", command=self.canvas.xview)
        ys = ttk.Scrollbar(cf, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(xscrollcommand=xs.set, yscrollcommand=ys.set)
        self.canvas.grid(row=0, column=0, sticky="nsew")
        ys.grid(row=0, column=1, sticky="ns")
        xs.grid(row=1, column=0, sticky="ew")
        cf.rowconfigure(0, weight=1)
        cf.columnconfigure(0, weight=1)
        self.canvas.bind("<MouseWheel>", lambda e: self.canvas.xview_scroll(-3 if e.delta > 0 else 3, "units"))
        self.canvas.bind("<Shift-MouseWheel>", lambda e: self.canvas.yview_scroll(-1 if e.delta > 0 else 1, "units"))
        self.canvas.bind("<Button-4>", lambda e: self.canvas.xview_scroll(-3, "units"))
        self.canvas.bind("<Button-5>", lambda e: self.canvas.xview_scroll(3, "units"))
        self.canvas.bind("<Control-MouseWheel>", lambda e: self.set_zoom(self.zoom * (1.25 if e.delta > 0 else 0.8)))
        self.canvas.bind("<ButtonPress-1>", lambda e: self.canvas.scan_mark(e.x, e.y))
        self.canvas.bind("<B1-Motion>", lambda e: self.canvas.scan_dragto(e.x, e.y, gain=1))

        # ---- onder: de velden
        ttk.Separator(self, orient="horizontal").pack(fill="x", pady=(2, 0))
        bottom = ttk.Frame(self, padding=6)
        bottom.pack(fill="both", expand=True)
        head = ttk.Frame(bottom)
        head.pack(fill="x")
        ttk.Label(head, text="Gevonden tekst – verbeter waar nodig. Klik op een veld om het in beeld te zien.", wraplength=330).pack(side="left")
        leg = ttk.Frame(head)
        leg.pack(side="left", padx=16)
        for col, txt in ((GREEN, "zeker"), (ORANGE, "twijfel"), (WHITE, "zelf toegevoegd")):
            tk.Label(leg, text="  ", background=col, relief="solid", borderwidth=1).pack(side="left")
            ttk.Label(leg, text=txt).pack(side="left", padx=(3, 10))
        ttk.Button(head, text="Opslaan", command=self.do_save, style="Accent.TButton").pack(side="right")
        ttk.Button(head, text="Veld toevoegen", command=self.add_field).pack(side="right", padx=6)
        self.status = tk.StringVar()
        ttk.Label(bottom, textvariable=self.status, foreground="#060").pack(anchor="w", pady=(2, 4))
        holder = ttk.Frame(bottom)
        holder.pack(fill="both", expand=True)
        self.list_canvas = tk.Canvas(holder, highlightthickness=0)
        lsb = ttk.Scrollbar(holder, orient="vertical", command=self.list_canvas.yview)
        self.list_canvas.configure(yscrollcommand=lsb.set)
        self.list_canvas.pack(side="left", fill="both", expand=True)
        lsb.pack(side="right", fill="y")
        self.list_frame = ttk.Frame(self.list_canvas)
        self.list_win = self.list_canvas.create_window((0, 0), window=self.list_frame, anchor="nw")
        self.list_frame.bind("<Configure>", lambda e: self.list_canvas.configure(scrollregion=self.list_canvas.bbox("all")))
        self.list_canvas.bind("<Configure>", lambda e: self.list_canvas.itemconfigure(self.list_win, width=e.width))

        self.build_rows()
        # Pas passend maken als het venster echt op het scherm staat (en dus een breedte heeft).
        self.canvas.bind("<Configure>", self._first_configure, add="+")

    def _first_configure(self, event):
        if self.first_fit and event.width > 300:
            self.first_fit = False
            self.after_idle(self.fit)

    # ---------------------------------------------------------------- beeld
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
        self.canvas.configure(scrollregion=(0, 0, w, h))
        self.draw_rects()

    def draw_rects(self):
        self.canvas.delete("rect")
        for i, f in enumerate(self.fields):
            if f.get("straal_mm") is None:
                continue
            sel = i == self.selected
            col = "#ff3030" if sel else ("#30c030" if self.color(f) == GREEN else "#ff9a00")
            r = self.rects(f)
            for x0, y0, x1, y1 in r:
                z = self.zoom
                self.canvas.create_rectangle(x0 * z, y0 * z, x1 * z, y1 * z, outline=col,
                                             width=3 if sel else 1, tags="rect")
                self.canvas.create_text(x0 * z + 3, y0 * z + 2, text=str(i + 1),
                                        anchor="nw", fill=col, font=("Segoe UI", 10, "bold"), tags="rect")

    def rects(self, f):
        """Rechthoeken in beeldcoördinaten, na spiegelen/draaien."""
        W, H = self.base.width, self.base.height
        out = []
        for x0, y0, x1, y1 in strip_rects(W, H, self.quarter_w, f["straal_mm"], f.get("regelhoogte_mm") or 1.5,
                                          f["hoek_begin"], f["hoek_lengte"]):
            if self.mirror != self.flip:  # alleen links-rechts om
                x0, x1 = W - x1, W - x0
            if self.flip:  # boven-onder om (bij draaien ook links-rechts, zie hierboven)
                y0, y1 = H - y1, H - y0
            out.append((x0, y0, x1, y1))
        # De langste eerst (het stuk dat niet door de rand van de strook is afgeknipt).
        return sorted(out, key=lambda r: -(r[2] - r[0]))

    def set_view(self):
        self.mirror, self.flip = self.mirror_var.get(), self.flip_var.get()
        self.render()

    def set_zoom(self, z):
        self.zoom = max(0.05, min(6.0, z))
        self.render()

    def fit(self):
        """De hele ring in de breedte van het venster."""
        w = max(200, self.canvas.winfo_width())
        self.set_zoom(w / self.base.width)
        self.canvas.xview_moveto(0)
        # De strook precies in beeld (niet lager dan 140 px, niet hoger dan 45% van het venster);
        # de rest van het venster is voor de velden.
        h = int(self.base.height * self.zoom)
        self.canvas.configure(height=max(140, min(h, int(0.45 * max(400, self.winfo_height())))))

    def toggle_invert(self):
        self.inverted = not self.inverted
        self.render()

    def jump(self, i):
        self.selected = i
        f = self.fields[i]
        for k, row in enumerate(self.rows):
            row["frame"].configure(relief="solid" if k == i else "flat")
        if f.get("straal_mm") is None:
            self.draw_rects()
            return
        # Tekst die gespiegeld of op zijn kop gegraveerd is, meteen leesbaar tonen.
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
        # Inzoomen tot de letters goed leesbaar zijn, zonder dat de regel breder wordt dan het
        # beeld of hoger dan de strook in het venster.
        x0, y0, x1, y1 = r[0]
        cw = max(200, self.canvas.winfo_width())
        ch = max(80, self.canvas.winfo_height())
        want = max(0.05, min(4.0, 0.6 * ch / max(10, y1 - y0), 0.95 * cw / max(40, x1 - x0)))
        if changed or abs(want - self.zoom) > 0.05:
            self.zoom = want
            self.render()
        else:
            self.draw_rects()
        W, H = self.base.width * self.zoom, self.base.height * self.zoom
        cx, cy = (x0 + x1) / 2 * self.zoom, (y0 + y1) / 2 * self.zoom
        self.canvas.xview_moveto(max(0.0, (cx - self.canvas.winfo_width() / 2) / W))
        self.canvas.yview_moveto(max(0.0, (cy - self.canvas.winfo_height() / 2) / H))

    # ---------------------------------------------------------------- velden
    def color(self, f):
        if f["toegevoegd"]:
            return WHITE
        ok = f["ocr_zekerheid"] >= SURE and not str(f.get("status", "")).startswith("verschilt")
        return GREEN if ok else ORANGE

    def build_rows(self):
        for w in self.list_frame.winfo_children():
            w.destroy()
        self.rows = []
        for i, f in enumerate(self.fields):
            fr = tk.Frame(self.list_frame, background=self.color(f), borderwidth=2, relief="flat",
                          padx=6, pady=4)
            fr.pack(fill="x", pady=3, padx=2)
            top = tk.Frame(fr, background=fr["background"])
            top.pack(fill="x")
            tk.Label(top, text=f"{i + 1}.", background=fr["background"], font=("Segoe UI", 10, "bold")).pack(side="left")
            kind = tk.StringVar(value=KIND_LABELS.get(f["soort"], f["soort"]))
            cb = ttk.Combobox(top, textvariable=kind, values=[KIND_LABELS[k] for k in KINDS], width=58,
                              state="readonly")
            cb.pack(side="left", padx=4)
            hint = tk.Label(top, text=KIND_HELP.get(f["soort"], ""), background=fr["background"],
                            foreground="#555", anchor="w", justify="left", wraplength=420)
            hint.pack(side="left", padx=8, fill="x", expand=True)
            tk.Button(top, text="✕", command=lambda i=i: self.remove(i), relief="flat",
                      background=fr["background"]).pack(side="right")
            text = tk.StringVar(value=f["tekst"])
            e = ttk.Entry(fr, textvariable=text, font=("Consolas", 12), width=60)
            e.pack(fill="x", pady=(4, 2))
            if f["toegevoegd"]:
                info = "zelf toegevoegd"
            else:
                info = f"OCR: {f['ocr_tekst']}  ({f['ocr_zekerheid'] * 100:.0f}%)"
                if f.get("status"):
                    info += f" – {f['status']}"
            tk.Label(fr, text=info, background=fr["background"], foreground="#444", anchor="w",
                     justify="left").pack(fill="x")

            def sync(*_, f=f, kind=kind, text=text, hint=hint):
                f["soort"], f["tekst"] = LABEL_KIND.get(kind.get(), kind.get()), text.get()
                hint.configure(text=KIND_HELP.get(f["soort"], ""))
                self.status.set("Niet opgeslagen.")

            def tidy(*_, f=f, text=text, kind=kind):
                # Tik je zelf IFPI met of zonder L, dan volgt de soort daaruit (een veelgemaakte
                # vergissing: een code zonder L bij Mastering).
                raw = text.get().upper().replace(" ", "")
                m = re.match(r"^(?:IFPI|IPFI|IFIP)(.+)$", raw)
                if m:
                    g = "Mastering SID Code" if m.group(1).startswith("L") else "Mould SID Code"
                    if g != f["soort"]:
                        kind.set(KIND_LABELS[g])
                        self.status.set(f"Soort aangepast naar {g} ({'met' if g.startswith('Mastering') else 'zonder'} L).")
                # IFPI aanvullen/rechtzetten zodra je het veld verlaat of de soort kiest.
                t = normalize(f["soort"], text.get())
                if t != text.get():
                    text.set(t)

            kind.trace_add("write", sync)
            text.trace_add("write", sync)
            cb.bind("<<ComboboxSelected>>", tidy, add="+")
            e.bind("<FocusOut>", tidy, add="+")
            e.bind("<Return>", tidy, add="+")
            for w in (fr, e, cb, top):
                w.bind("<FocusIn>", lambda ev, i=i: self.jump(i), add="+")
                w.bind("<Button-1>", lambda ev, i=i: self.jump(i), add="+")
            self.rows.append({"frame": fr, "entry": e})

    def add_field(self):
        self.fields.append({"soort": "Matrix / Runout", "tekst": "", "ocr_tekst": "", "ocr_zekerheid": 0.0,
                            "status": "", "straal_mm": None, "hoek_begin": None, "hoek_lengte": None,
                            "regelhoogte_mm": None, "toegevoegd": True, "stand": "rechtop"})
        self.build_rows()
        self.rows[-1]["entry"].focus_set()
        self.list_canvas.update_idletasks()
        self.list_canvas.yview_moveto(1.0)

    def remove(self, i):
        f = self.fields[i]
        if f["tekst"].strip() and not messagebox.askyesno("Veld weghalen", f"'{f['tekst']}' weghalen?", parent=self):
            return
        del self.fields[i]
        self.selected = None
        self.build_rows()
        self.draw_rects()

    def do_save(self):
        changed = False
        for f in self.fields:
            t = normalize(f["soort"], f["tekst"])
            changed |= t != f["tekst"]
            f["tekst"] = t
        if changed:
            self.build_rows()
        jp, tp = save(self.json_path, self.data, self.fields)
        self.status.set(f"Opgeslagen: {tp.name} en {jp.name}")


def open_review(master, json_path: Path) -> Review:
    return Review(master, json_path)


def latest_json(folder: Path) -> Path | None:
    """De nieuwste OCR-uitslag in een map (niet de gecontroleerde)."""
    c = [p for p in folder.glob("binnenring-*.json") if not p.stem.endswith("gecontroleerd")]

    def key(p):
        nums = [int(x) for x in re.findall(r"\d+", p.stem)]
        return (max(nums) if nums else 0, len(nums), p.stat().st_mtime)

    return max(c, key=key) if c else None
