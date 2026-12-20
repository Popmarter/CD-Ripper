"""Nakijken: links de ontrolde ring om met het oog te lezen, rechts per regel wat de OCR las,
om te verbeteren. Opslaan geeft binnenring-<nr>-gecontroleerd.txt en .json.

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
import re
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, ttk

from PIL import Image, ImageOps, ImageTk

from . import ring

KINDS = ["Matrix / Runout", "Mastering SID Code", "Mould SID Code", "Other"]
SURE = 0.80
GREEN, ORANGE, WHITE = "#cfeccf", "#ffd9a8", "#ffffff"


def guess_kind(text: str) -> str:
    t = text.upper().replace(" ", "")
    if t.startswith("IFPIL"):
        return "Mastering SID Code"
    if t.startswith("IFPI"):
        return "Mould SID Code"
    return "Matrix / Runout"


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
            "soort": f["soort"], "tekst": f["tekst"].strip(), "ocr_tekst": f["ocr_tekst"],
            "ocr_zekerheid": f["ocr_zekerheid"],
            "gewijzigd": f["tekst"].strip() != f["ocr_tekst"], "toegevoegd": f["toegevoegd"],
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


class Review(tk.Toplevel):
    """Het nakijkvenster bij één OCR-uitslag (binnenring-<nr>.json)."""

    def __init__(self, master, json_path: Path, on_save=None):
        super().__init__(master)
        self.on_save = on_save  # krijgt het pad van de opgeslagen .json (bijv. om op Discogs te zoeken)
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
        self.base = Image.open(img_path).convert("L")
        self.zoom = 1.0
        self.inverted = False
        self.mirror = False  # links-rechts gespiegeld tonen (voor gespiegeld gegraveerde tekst)
        self.flip = False  # op zijn kop tonen
        self.selected: int | None = None
        self.rows: list[dict] = []

        pane = ttk.PanedWindow(self, orient="horizontal")
        pane.pack(fill="both", expand=True)

        # ---- links: de ring
        left = ttk.Frame(pane)
        pane.add(left, weight=3)
        tb = ttk.Frame(left, padding=4)
        tb.pack(fill="x")
        ttk.Button(tb, text="Zoom −", command=lambda: self.set_zoom(self.zoom / 1.25)).pack(side="left")
        ttk.Button(tb, text="Zoom +", command=lambda: self.set_zoom(self.zoom * 1.25)).pack(side="left", padx=4)
        ttk.Button(tb, text="Passend", command=self.fit).pack(side="left")
        ttk.Button(tb, text="Contrast omdraaien", command=self.toggle_invert).pack(side="left", padx=4)
        self.mirror_var = tk.BooleanVar(value=False)
        self.flip_var = tk.BooleanVar(value=False)
        ttk.Checkbutton(tb, text="Spiegelen", variable=self.mirror_var, command=self.set_view).pack(side="left", padx=4)
        ttk.Checkbutton(tb, text="Op zijn kop", variable=self.flip_var, command=self.set_view).pack(side="left")
        ttk.Label(tb, text="Vier kwarten onder elkaar, met de klok mee vanaf 12 uur.",
                  foreground="#555").pack(side="left", padx=8)
        cf = ttk.Frame(left)
        cf.pack(fill="both", expand=True)
        self.canvas = tk.Canvas(cf, background="#333", highlightthickness=0)
        xs = ttk.Scrollbar(cf, orient="horizontal", command=self.canvas.xview)
        ys = ttk.Scrollbar(cf, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(xscrollcommand=xs.set, yscrollcommand=ys.set)
        self.canvas.grid(row=0, column=0, sticky="nsew")
        ys.grid(row=0, column=1, sticky="ns")
        xs.grid(row=1, column=0, sticky="ew")
        cf.rowconfigure(0, weight=1)
        cf.columnconfigure(0, weight=1)
        self.canvas.bind("<MouseWheel>", lambda e: self.canvas.yview_scroll(-1 if e.delta > 0 else 1, "units"))
        self.canvas.bind("<Button-4>", lambda e: self.canvas.yview_scroll(-1, "units"))
        self.canvas.bind("<Button-5>", lambda e: self.canvas.yview_scroll(1, "units"))
        self.canvas.bind("<Control-MouseWheel>", lambda e: self.set_zoom(self.zoom * (1.25 if e.delta > 0 else 0.8)))

        # ---- rechts: de velden
        right = ttk.Frame(pane, padding=6)
        pane.add(right, weight=2)
        ttk.Label(right, text="Gevonden tekst – verbeter waar nodig. Klik op een veld om het in beeld te zien.",
                  wraplength=460).pack(anchor="w")
        leg = ttk.Frame(right)
        leg.pack(anchor="w", pady=(2, 6))
        for col, txt in ((GREEN, "zeker"), (ORANGE, "twijfel"), (WHITE, "zelf toegevoegd")):
            tk.Label(leg, text="  ", background=col, relief="solid", borderwidth=1).pack(side="left")
            ttk.Label(leg, text=txt).pack(side="left", padx=(3, 10))
        holder = ttk.Frame(right)
        holder.pack(fill="both", expand=True)
        self.list_canvas = tk.Canvas(holder, highlightthickness=0)
        lsb = ttk.Scrollbar(holder, orient="vertical", command=self.list_canvas.yview)
        self.list_canvas.configure(yscrollcommand=lsb.set)
        self.list_canvas.pack(side="left", fill="both", expand=True)
        lsb.pack(side="right", fill="y")
        self.list_frame = ttk.Frame(self.list_canvas)
        self.list_canvas.create_window((0, 0), window=self.list_frame, anchor="nw")
        self.list_frame.bind("<Configure>", lambda e: self.list_canvas.configure(scrollregion=self.list_canvas.bbox("all")))
        bot = ttk.Frame(right)
        bot.pack(fill="x", pady=(6, 0))
        ttk.Button(bot, text="Veld toevoegen", command=self.add_field).pack(side="left")
        ttk.Button(bot, text="Opslaan", command=self.do_save).pack(side="right")
        self.status = tk.StringVar()
        ttk.Label(right, textvariable=self.status, foreground="#060").pack(anchor="w", pady=(4, 0))

        self.build_rows()
        self.after(50, self.fit)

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
            for x0, y0, x1, y1 in self.rects(f):
                z = self.zoom
                self.canvas.create_rectangle(x0 * z, y0 * z, x1 * z, y1 * z, outline=col,
                                             width=3 if sel else 1, tags="rect")
            r = self.rects(f)
            if r:
                self.canvas.create_text(r[0][0] * self.zoom + 3, r[0][1] * self.zoom + 2, text=str(i + 1),
                                        anchor="nw", fill=col, font=("Segoe UI", 10, "bold"), tags="rect")

    def rects(self, f):
        """Rechthoeken in beeldcoördinaten, na spiegelen/draaien."""
        W, H = self.base.width, self.base.height
        out = []
        for x0, y0, x1, y1 in ring.overview_rects(W, f["straal_mm"], f.get("regelhoogte_mm") or 1.5,
                                                  f["hoek_begin"], f["hoek_lengte"]):
            if self.mirror != self.flip:  # alleen links-rechts om
                x0, x1 = W - x1, W - x0
            if self.flip:  # boven-onder om (bij draaien ook links-rechts, zie hierboven)
                y0, y1 = H - y1, H - y0
            out.append((x0, y0, x1, y1))
        # Op volgorde in beeld (van boven naar onder, links naar rechts).
        return sorted(out, key=lambda r: (r[1], r[0]))

    def set_view(self):
        self.mirror, self.flip = self.mirror_var.get(), self.flip_var.get()
        self.render()

    def set_zoom(self, z):
        self.zoom = max(0.1, min(6.0, z))
        self.render()

    def fit(self):
        w = max(200, self.canvas.winfo_width())
        self.set_zoom(w / self.base.width)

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
        # Inzoomen tot de letters goed leesbaar zijn (regel ~110 px hoog), zonder dat het eerste
        # stuk breder wordt dan het beeld.
        x0, y0, x1, y1 = r[0]
        cw = max(200, self.canvas.winfo_width())
        want = max(0.3, min(4.0, 110 / max(10, y1 - y0), 0.95 * cw / max(40, x1 - x0)))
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
            kind = tk.StringVar(value=f["soort"])
            cb = ttk.Combobox(top, textvariable=kind, values=KINDS, width=20, state="readonly")
            cb.pack(side="left", padx=4)
            tk.Button(top, text="✕", command=lambda i=i: self.remove(i), relief="flat",
                      background=fr["background"]).pack(side="right")
            text = tk.StringVar(value=f["tekst"])
            e = ttk.Entry(fr, textvariable=text, font=("Consolas", 12), width=44)
            e.pack(fill="x", pady=(4, 2))
            if f["toegevoegd"]:
                info = "zelf toegevoegd"
            else:
                info = f"OCR: {f['ocr_tekst']}  ({f['ocr_zekerheid'] * 100:.0f}%)"
                if f.get("status"):
                    info += f" – {f['status']}"
            tk.Label(fr, text=info, background=fr["background"], foreground="#444", anchor="w",
                     justify="left", wraplength=440).pack(fill="x")

            def sync(*_, f=f, kind=kind, text=text):
                f["soort"], f["tekst"] = kind.get(), text.get()
                self.status.set("Niet opgeslagen.")

            kind.trace_add("write", sync)
            text.trace_add("write", sync)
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
        jp, tp = save(self.json_path, self.data, self.fields)
        self.status.set(f"Opgeslagen: {tp.name} en {jp.name}")
        if self.on_save is not None:
            self.on_save(jp)


def open_review(master, json_path: Path, on_save=None) -> Review:
    return Review(master, json_path, on_save)


def latest_json(folder: Path) -> Path | None:
    """De nieuwste OCR-uitslag in een map (niet de gecontroleerde)."""
    c = [p for p in folder.glob("binnenring-*.json") if not p.stem.endswith("gecontroleerd")]

    def key(p):
        nums = [int(x) for x in re.findall(r"\d+", p.stem)]
        return (max(nums) if nums else 0, len(nums), p.stat().st_mtime)

    return max(c, key=key) if c else None
