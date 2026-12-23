"""CD-Matrix Scanner in Qt Quick (PySide6), Windows 11-stijl (FluentWinUI3).

Het scherm staat in qml/Main.qml en wordt door de grafische kaart getekend. Deze module is de
brug: sessies, scannen (NAPS2), opslaan, instellingen en Discogs. Zwaar werk (scannen, ontrollen,
zoeken, Discogs) loopt in een eigen thread; het scherm krijgt de uitkomst via signalen."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

from PySide6.QtCore import Property, QObject, QUrl, Signal, Slot

from . import __version__, discogs, discogs_api, match, naps2, pipeline, review, session

DPI_CHOICES = ["1200", "2400", "3200", "4800"]
KIND_HINT = {
    "Matrix / Runout": "bijv. 827 709-2 01",
    "Mastering SID Code": "IFPI L…",
    "Mould SID Code": "IFPI …",
    "Pressing Plant ID": "bijv. PMDC",
    "Other": "overige tekst",
}
PLACE_HELP = "Leg de cd met de speelkant naar beneden in de hoek van de glasplaat, tegen beide randen. Deksel dicht."
PROFILE_HELP = (
    "Eenmalig in NAPS2 een profiel maken:\n\n"
    "1. Open NAPS2 en kies Profielen (Profiles) → Nieuw.\n"
    "2. Naam: CD binnenring\n"
    "3. Kies je scanner. Bij een Epson V800/V850: driver TWAIN (via WIA gaat het niet boven 1200 dpi).\n"
    "4. Zet onderaan bij Beeldkwaliteit (Image quality) een vinkje bij 'Maximale kwaliteit (grote bestanden)'.\n"
    "   Anders slaat NAPS2 de scan op als JPEG en verdwijnen de fijne gravures.\n"
    "5. OK. Resolutie, maat en grijswaarden stelt deze app zelf in."
)
OUTCOME = {"gelijk": ("✓", "ok"), "bijna": ("≈", "ok"), "deels": ("~", "warn"), "woorden": ("+", "muted"),
           "verschilt": ("✗", "bad"), "ontbreekt": ("·", "muted")}
_STRIP = re.compile(r"ring-strook-(\d+)\.png$")
_OV = re.compile(r"ring-ontrold-(\d+)\.png$")


# ---------------------------------------------------------------- instellingen
def _settings_file() -> Path:
    base = Path(os.environ.get("APPDATA") or Path.home() / ".config")
    return base / "ringscan" / "settings.json"


def load_settings() -> dict:
    s = {"dpi": "4800", "out_dir": str(Path.home() / "Documents" / "CD-binnenring"),
         "naps2": "", "profile": naps2.PROFILE, "dump": r"D:\discogs", "disc_dpi": "600"}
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
    f.write_text(json.dumps({k: v for k, v in s.items() if k != "folders_err"}, indent=2), encoding="utf-8")


def open_path(p: Path) -> None:
    if sys.platform == "win32":
        os.startfile(p)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p)])


# ---------------------------------------------------------------- bestanden in een cd-map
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


def ensure_strip(path: Path) -> Path:
    """Een oude map heeft alleen ring-ontrold-N.png: maak er (één keer) ring-strook-N.png bij."""
    m = _OV.match(path.name)
    if not m:
        return path
    target = path.with_name(f"ring-strook-{m.group(1)}.png")
    if not target.exists():
        from PIL import Image
        with Image.open(path) as im:
            strip, _ = review.strip_from_overview(im, wrap_deg=0)
            strip.save(target)
    return target


def saved_json(folder: Path) -> Path | None:
    """De laatst opgeslagen codes (binnenring-N-gecontroleerd.json) in een map."""
    c = list(Path(folder).glob("binnenring-*-gecontroleerd.json"))

    def key(p):
        nums = [int(x) for x in re.findall(r"\d+", p.stem)]
        return (max(nums) if nums else 0, p.stat().st_mtime)
    return max(c, key=key) if c else None


def release_id(text: str) -> int | None:
    """Release-id uit een geplakte Discogs-link (…/release/37654011-Naam) of een kaal nummer."""
    t = (text or "").strip()
    m = re.search(r"/release/(\d+)", t) or re.fullmatch(r"\[?r?(\d+)\]?", t)
    return int(m.group(1)) if m else None


def all_match(c) -> bool:
    """Alleen uitgaven waarop álle codes staan (gelijk of op verwisselbare tekens na gelijk).
    Een regel zonder code (alleen woorden) moet in de woorden van de uitgave voorkomen."""
    return all(r.outcome in ("gelijk", "bijna") or (r.outcome == "woorden" and not match.line_keys(r.line))
               for r in c.results)


def candidate_view(cand, total: float) -> dict:
    rows = []
    for r in cand.results:
        mark, tone = OUTCOME.get(r.outcome, ("?", "muted"))
        note = r.note[2:] if r.note.startswith("= ") else r.note
        txt = f"staat op Discogs als {note}" if r.outcome == "gelijk" else (
            f"bijna gelijk aan {note}" if r.outcome == "bijna" else note[:1].upper() + note[1:])
        rows.append({"mark": mark, "tone": tone, "code": r.line.text, "note": txt})
    return {"title": match.describe(cand.rel), "url": match.url(cand.rel), "id": int(cand.rel.get("id") or 0),
            "pct": round(100 * cand.score / total) if total else 0, "rows": rows}


# ---------------------------------------------------------------- de brug naar het scherm
class Backend(QObject):
    sessionChanged = Signal()
    stripsChanged = Signal()
    busyChanged = Signal()
    statusChanged = Signal()
    settingsChanged = Signal()
    valuesLoaded = Signal("QVariantList")
    message = Signal(str, str)                 # titel, tekst
    scanned = Signal(int)                      # scannummer dat getoond moet worden
    discogsProgress = Signal(str, float)
    discogsDone = Signal("QVariantMap")
    collAsk = Signal(str, int, int)            # vraag, release-id, map-id
    collMsg = Signal(str, bool)                # tekst, klaar (knoppen weer aan)
    _post = Signal(object)                     # werk uit een thread terug naar de hoofdthread

    def __init__(self):
        super().__init__()
        self.s = load_settings()
        self._session: Path | None = None
        self._strips: list[dict] = []
        self._busy = False
        self._status = ""
        self._progress = 0.0
        self._wait_msg = ""
        self._post.connect(lambda fn: fn())
        self._lock = threading.Lock()

    def later(self, fn):
        """Voer fn uit in de hoofdthread (vanuit een werkthread)."""
        self._post.emit(fn)

    # ---- eigenschappen voor QML
    @Property(str, constant=True)
    def version(self):
        return __version__

    @Property("QVariantList", constant=True)
    def kinds(self):
        return [{"kind": k, "hint": KIND_HINT.get(k, "")} for k in review.KINDS]

    @Property(bool, notify=sessionChanged)
    def hasSession(self):
        return self._session is not None

    @Property(str, notify=sessionChanged)
    def title(self):
        return session.label(self._session) if self._session else "Geen cd geopend"

    @Property(str, notify=sessionChanged)
    def meta(self):
        if self._session is None:
            return "Klik Nieuwe cd om een cd te scannen, of open een eerdere cd."
        info = session.read(self._session) or {}
        when = (info.get("begin") or "")[:16].replace("T", " ")
        n = len(self._strips)
        return f"begonnen {when}" + (f" · {n} scan{'s' if n != 1 else ''}" if n else " · nog niet gescand")

    @Property(str, notify=sessionChanged)
    def discogsUrl(self):
        return session.discogs_url(self._session) if self._session else ""

    @Property("QVariantList", notify=stripsChanged)
    def strips(self):
        return self._strips

    @Property(bool, notify=busyChanged)
    def busy(self):
        return self._busy

    @Property(str, notify=statusChanged)
    def status(self):
        return self._status

    @Property(float, notify=statusChanged)
    def progress(self):
        return self._progress

    @Property("QVariantList", notify=settingsChanged)
    def folders(self):
        return self.s.get("folders") or []

    @Property(int, notify=settingsChanged)
    def folderId(self):
        return int(self.s.get("folder_id") or 1)

    @Property(bool, notify=settingsChanged)
    def hasToken(self):
        return bool(self.s.get("discogs_token", "").strip())

    @Property(str, notify=settingsChanged)
    def discogsUser(self):
        return self.s.get("discogs_user", "")

    @Property(str, notify=settingsChanged)
    def foldersError(self):
        return self.s.get("folders_err", "")

    def _set_busy(self, b: bool):
        self._busy = b
        self.busyChanged.emit()

    def _set_status(self, text: str, progress: float | None = None):
        self._status = text
        if progress is not None:
            self._progress = progress
        self.statusChanged.emit()

    @Slot(str)
    def setStatus(self, text):
        self._set_status(text)

    # ---- sessies
    def _load(self, d: Path | None):
        self._session = Path(d) if d else None
        values = []
        if self._session is not None:
            j = saved_json(self._session)
            if j is not None:
                try:
                    for f in json.loads(j.read_text(encoding="utf-8")).get("velden", []):
                        k = f.get("soort") if f.get("soort") in review.KINDS else "Other"
                        values.append({"kind": k, "text": f.get("tekst", "")})
                except (OSError, ValueError):
                    pass
        self._reload_strips()
        self.sessionChanged.emit()
        self.valuesLoaded.emit(values)

    def _reload_strips(self):
        found = strips_in(self._session) if self._session is not None else {}
        old = [p for p in found.values() if _OV.match(p.name)]
        self._strips = [{"num": n, "url": QUrl.fromLocalFile(str(p)).toString()}
                        for n, p in found.items() if not _OV.match(p.name)]
        self.stripsChanged.emit()
        if old:
            # Oude map: de strook in de achtergrond maken, dan opnieuw tonen.
            def job():
                for p in old:
                    try:
                        ensure_strip(p)
                    except OSError:
                        pass
                self.later(self._reload_after_convert)
            threading.Thread(target=job, daemon=True).start()

    def _reload_after_convert(self):
        if self._session is None:
            return
        found = strips_in(self._session)
        self._strips = [{"num": n, "url": QUrl.fromLocalFile(str(p)).toString()} for n, p in found.items()
                        if not _OV.match(p.name)]
        self.stripsChanged.emit()
        self.sessionChanged.emit()

    def _close_current(self):
        if self._session is not None:
            try:
                session.close(self._session)
            except OSError:
                pass

    @Slot(str, result=str)
    def newCd(self, name):
        name = name.strip()
        if not name:
            return "Geef de cd een naam."
        try:
            d = session.new(Path(self.s["out_dir"]), name)
        except OSError as e:
            return f"Kan de map niet maken in {self.s['out_dir']}: {e}. Kies een andere map bij Instellingen."
        self._close_current()
        self._load(d)
        self._set_status("")
        return ""

    @Slot(result="QVariantList")
    def recent(self):
        try:
            dirs = [d for d in Path(self.s["out_dir"]).iterdir() if (d / "sessie.json").is_file()]
        except OSError:
            return []
        dirs.sort(key=lambda d: (d / "sessie.json").stat().st_mtime, reverse=True)
        out = []
        for d in dirs:
            if d == self._session:
                continue
            info = session.read(d) or {}
            out.append({"path": str(d), "name": info.get("naam") or d.name,
                        "when": (info.get("einde") or info.get("begin") or "")[:10]})
            if len(out) >= 10:
                break
        return out

    @Slot(str)
    def openSession(self, path):
        p = Path(QUrl(path).toLocalFile()) if path.startswith("file:") else Path(path)
        if not p.is_dir():
            return
        if self._session is not None and self._session != p:
            self._close_current()
        session.reopen(p)
        self._load(p)
        self._set_status("")

    @Slot()
    def closeSession(self):
        name = session.label(self._session) if self._session else ""
        self._close_current()
        self._load(None)
        if name:
            self._set_status(f"✓ {name} is opgeslagen en afgesloten.")

    @Slot()
    def openFolder(self):
        if self._session is not None:
            open_path(self._session)

    @Slot(str)
    def openUrl(self, url):
        import webbrowser
        webbrowser.open(url)

    @Slot(result=str)
    def outDir(self):
        return QUrl.fromLocalFile(self.s["out_dir"]).toString()

    # ---- opslaan
    @Slot("QVariantList", result="QVariantList")
    def save(self, values):
        """values: [{kind, text}]. Geeft dezelfde lijst terug zoals hij is opgeslagen (IFPI-voorvoegsel e.d.)."""
        if self._session is None:
            return values
        fields = []
        for v in values:
            t = str(v.get("text", "")).strip()
            if t:
                fields.append({"soort": v["kind"], "tekst": t, "ocr_tekst": "", "ocr_zekerheid": 0.0, "toegevoegd": True,
                               "straal_mm": None, "hoek_begin": None, "hoek_lengte": None, "gecontroleerd": True})
        base = self._session / "binnenring-1.json"
        old = saved_json(self._session)
        if old is not None:
            base = old.with_name(old.name.replace("-gecontroleerd", ""))
        data = {"scans": [{"bestand": p.name} for p in sorted(self._session.glob("scan-*"))]}
        try:
            review.save(base, data, fields)
        except OSError as e:
            self.message.emit("Opslaan mislukt", str(e))
            return values
        self._set_status(f"Opgeslagen om {time.strftime('%H:%M')}")
        return [{"kind": v["kind"], "text": review.normalize(v["kind"], str(v.get("text", "")).strip())
                 if str(v.get("text", "")).strip() else ""} for v in values]

    # ---- scannen
    @Slot(result=str)
    def placeHelp(self):
        return PLACE_HELP

    @Slot()
    def scan(self):
        if self._busy or self._session is None:
            return
        exe = naps2.find_console(self.s.get("naps2", ""))
        if exe is None:
            self.message.emit("NAPS2 niet gevonden", "NAPS2.Console.exe is niet gevonden. Installeer NAPS2 "
                                                     "(naps2.com) of wijs het programma aan bij Instellingen.")
            return
        prof = self.s.get("profile", naps2.PROFILE)
        pc = naps2.check_profile(prof)
        if not pc.found or pc.max_quality is False:
            self.message.emit("NAPS2-profiel", pc.note + "\n\n" + PROFILE_HELP)
            return
        self._set_busy(True)
        dpi = int(self.s["dpi"])
        folder = self._session
        disc = self.s.get("disc_dpi", "600")
        disc_dpi = int(disc) if disc.isdigit() else 0
        threading.Thread(target=self._scan_job, args=(exe, prof, dpi, folder, disc_dpi), daemon=True).start()
        self._tick_start(f"De scanner werkt op {dpi} dpi")

    def _tick_start(self, msg):
        self._wait_msg, self._wait_t0 = msg, time.monotonic()
        self._set_status(f"{msg}…", -1.0)
        self._tick()

    def _tick(self):
        if self._wait_msg:
            s = int(time.monotonic() - self._wait_t0)
            self._set_status(f"{self._wait_msg}… {s // 60}:{s % 60:02d}", -1.0)
            from PySide6.QtCore import QTimer
            QTimer.singleShot(1000, self._tick)

    def _disc_job(self, exe, prof, disc_dpi, folder: Path) -> tuple[Path | None, str]:
        """Archiefbeeld van de hele cd, in kleur, terwijl de cd nog op dezelfde plek ligt.
        Mislukt dit, dan blijft de ringscan gewoon staan (alleen een waarschuwing)."""
        tmp = folder / "_cd.png"
        self.later(lambda: self._tick_start(f"Archiefbeeld van de hele cd op {disc_dpi} dpi"))
        try:
            naps2.scan(exe, tmp, disc_dpi, size_mm=naps2.DISC_MM, profile=prof, gray=False)
            return tmp, ""
        except Exception as e:  # noqa: BLE001
            tmp.unlink(missing_ok=True)
            return None, f"Het archiefbeeld van de hele cd is niet gelukt: {e}"
        finally:
            self._wait_msg = ""

    def _scan_job(self, exe, prof, dpi, folder: Path, disc_dpi: int = 0):
        try:
            tmp = folder / "_scan.png"
            t0 = time.monotonic()
            try:
                naps2.scan(exe, tmp, dpi, profile=prof)
            finally:
                self._wait_msg = ""
            secs = time.monotonic() - t0
            disc, disc_warn = self._disc_job(exe, prof, disc_dpi, folder) if disc_dpi else (None, "")
            real = pipeline.dpi_from_size(tmp, naps2.SCAN_MM)
            src = f"NAPS2, profiel '{prof}', gevraagd {dpi} dpi, scannen {secs:.0f} s"
            a = pipeline.unroll(tmp, folder, dpi=real, source=src, move_scan=True,
                                progress=lambda m, f: self.later(lambda: self._set_status(m, f)))
            tmp.unlink(missing_ok=True)
            warnings = list(a.warnings) + ([disc_warn] if disc_warn else [])
            disc_name = ""
            if disc is not None:
                # Nooit iets overschrijven: cd-<nr>.png hoort bij scan-<nr>.
                dest, k = folder / f"cd-{a.num}.png", 2
                while dest.exists():
                    dest, k = folder / f"cd-{a.num}-{k}.png", k + 1
                disc.rename(dest)
                disc_name = f", archiefbeeld {dest.name}"

            def done():
                self._set_busy(False)
                if self._session == folder:
                    self._reload_strips()
                    self.sessionChanged.emit()
                    self.scanned.emit(a.num)
                self._set_status(f"Scan {a.num} klaar ({a.dpi:.0f} dpi, {int(secs) // 60}:{int(secs) % 60:02d}{disc_name}). "
                                 "Draai de ring en typ de codes over.", 0.0)
                if warnings:
                    self.message.emit("Let op", "\n\n".join(warnings))
            self.later(done)
        except Exception as e:  # noqa: BLE001 - alles naar het scherm
            msg = str(e)

            def fail():
                self._wait_msg = ""
                self._set_busy(False)
                self._set_status("Scannen mislukt. Probeer het opnieuw.", 0.0)
                self.message.emit("Scannen mislukt", msg)
            self.later(fail)

    # ---- instellingen
    @Slot(result="QVariantMap")
    def settings(self):
        found = naps2.find_console(self.s.get("naps2", ""))
        pc = naps2.check_profile(self.s.get("profile", naps2.PROFILE))
        user = self.s.get("discogs_user")
        return {"out_dir": self.s["out_dir"], "dpi": self.s["dpi"], "dpis": DPI_CHOICES,
                "disc_dpi": self.s.get("disc_dpi", "600"), "disc_dpis": naps2.DISC_DPI_CHOICES,
                "naps2": self.s.get("naps2", ""), "profile": self.s.get("profile", naps2.PROFILE),
                "dump": self.s.get("dump", ""), "token": self.s.get("discogs_token", ""),
                "naps2_note": (f"NAPS2: {found}" if found else "NAPS2 niet gevonden") + f"\n{pc.note}",
                "account": (f"Ingelogd als {user}, {len(self.s.get('folders') or [])} collectiemappen."
                            if user and self.s.get("discogs_token") else ""),
                "profile_help": PROFILE_HELP}

    @Slot("QVariantMap")
    def setSettings(self, m):
        self.s.update(out_dir=str(m.get("out_dir") or self.s["out_dir"]).strip(), dpi=str(m.get("dpi") or "4800"),
                      naps2=str(m.get("naps2", "")).strip(), profile=str(m.get("profile") or naps2.PROFILE).strip(),
                      dump=str(m.get("dump", "")).strip(), disc_dpi=str(m.get("disc_dpi") or "600"))
        tok = str(m.get("token", "")).strip()
        if tok != self.s.get("discogs_token", ""):
            self.s["discogs_token"] = tok
            for k in ("discogs_user", "folders", "folders_err", "folder_id"):
                self.s.pop(k, None)
            self.syncFolders()
        self._remember()
        self.settingsChanged.emit()

    @Slot(str, result=str)
    def localPath(self, url):
        return QUrl(url).toLocalFile() if url.startswith("file:") else url

    def _remember(self):
        try:
            save_settings(self.s)
        except OSError:
            pass

    # ---- Discogs: collectiemappen bij de start
    @Slot()
    def syncFolders(self):
        token = self.s.get("discogs_token", "").strip()
        if not token:
            return

        def job():
            try:
                c = discogs_api.Client(token)
                user = c.identity()
                folders = c.folders()

                def ok():
                    self.s.update(discogs_user=user, folders=[{"id": f["id"], "name": f["name"]} for f in folders])
                    self.s.pop("folders_err", None)
                    self._remember()
                    self.settingsChanged.emit()
                self.later(ok)
            except Exception as e:  # noqa: BLE001
                msg = str(e)

                def bad():
                    self.s["folders_err"] = msg
                    self.settingsChanged.emit()
                self.later(bad)
        threading.Thread(target=job, daemon=True).start()

    # ---- Discogs: zoeken
    @Slot("QVariantList")
    def searchDiscogs(self, values):
        lines = [match.RingLine(str(v["text"]).strip(), True, [], v["kind"], True)
                 for v in values if str(v.get("text", "")).strip()]
        if not lines or self._session is None:
            self.discogsDone.emit({"status": "Vul eerst een of meer codes in.", "cands": [], "found": 0})
            return
        dump, token, folder = self.s.get("dump") or "", self.s.get("discogs_token", "").strip(), self._session
        prog = lambda m, f: self.later(lambda: self.discogsProgress.emit(m, f))  # noqa: E731

        def job():
            try:
                has_dump = bool(dump) and (Path(dump) / discogs.RELEASES).exists()
                if not has_dump and not token:
                    raise RuntimeError("Geen Discogs-dump gevonden en geen Discogs-token ingevuld. "
                                       "Vul een van beide in bij Instellingen.")
                res = info = None
                cands, source = [], ""
                if has_dump:
                    prog("Discogs-index openen", 0.02)
                    idx = discogs.Index(Path(dump))
                    try:
                        res = match.search(idx, lines, prog)
                        info = idx.info
                    finally:
                        idx.close()
                    cands = [c for c in res.candidates if all_match(c)]
                    source = "lokale dump"
                if token and not cands:
                    prog("Online zoeken op Discogs", 0.05)
                    res = discogs_api.online_search(discogs_api.Client(token), lines, prog)
                    cands = [c for c in res.candidates if all_match(c)]
                    info = None
                    source = "online" if not has_dump else "lokale dump en online"
                n = len(cands)
                view = [candidate_view(c, res.total) for c in cands[:25]]

                def done():
                    note = self._mark(folder, None if n == 1 else "[geen discogs]" if n == 0 else "[meerdere discogs]")
                    extra = f" ({info.releases:_} cd's in de dump)".replace("_", ".") if info else ""
                    msg = ("Gevonden: één uitgave heeft alle codes." if n == 1 else
                           f"Gevonden: {n} uitgaven hebben alle codes. Kijk naar hoes, boekje of barcode." if n else
                           "Geen uitgave op Discogs heeft al deze codes.")
                    self.discogsDone.emit({"status": f"{msg}{extra} Gezocht in: {source}.{note}", "cands": view,
                                           "found": n, "more": max(0, n - 25)})
                self.later(done)
            except Exception as e:  # noqa: BLE001
                msg = str(e)
                self.later(lambda: self.discogsDone.emit({"status": f"Mislukt: {msg}", "cands": [], "found": -1}))
        threading.Thread(target=job, daemon=True).start()

    def _mark(self, folder: Path, mark) -> str:
        """Map markeren (of de markering weghalen). Alleen de mapnaam verandert."""
        if folder is None:
            return ""
        try:
            new = session.set_mark(folder, mark)
        except OSError as e:
            return (f" De mapnaam kon niet worden aangepast ({e.strerror or e}). Sluit Verkenner of andere "
                    "programma's die de map open hebben.")
        if new != folder:
            if self._session == folder:
                self._session = new
                self._reload_strips()
                self.sessionChanged.emit()
            return f" De map heet nu: {new.name}"
        return ""

    # ---- Discogs: toevoegen aan je collectie
    @Slot(int, str, int)
    def addToCollection(self, found_id, url, folder_id):
        """found_id > 0: de gevonden uitgave; anders de release uit de geplakte link."""
        rid = found_id if found_id > 0 else release_id(url)
        if rid is None:
            self.collMsg.emit("Dat is geen Discogs-link van een release. Plak een link als "
                              "https://www.discogs.com/release/37654011.", True)
            return
        self.s["folder_id"] = folder_id
        self._remember()
        token = self.s.get("discogs_token", "").strip()
        self.collMsg.emit("Bezig…", False)

        def check():
            try:
                already = discogs_api.Client(token).in_collection(rid)
            except Exception as e:  # noqa: BLE001
                msg = str(e)
                self.later(lambda: self.collMsg.emit(f"Niet gelukt: {msg}", True))
                return

            def ask():
                if already:
                    names = {x["id"]: x["name"] for x in self.s.get("folders") or []}
                    where = ", ".join(names.get(i, str(i)) for i in already)
                    self.collAsk.emit(f"Deze cd staat al in je collectie (map: {where}). Toch nog een exemplaar "
                                      "toevoegen?", rid, folder_id)
                else:
                    self.confirmAdd(rid, folder_id)
            self.later(ask)
        threading.Thread(target=check, daemon=True).start()

    @Slot(int, int)
    def confirmAdd(self, rid, folder_id):
        token = self.s.get("discogs_token", "").strip()
        fname = next((f["name"] for f in self.s.get("folders") or [] if f["id"] == folder_id), str(folder_id))

        def add():
            try:
                discogs_api.Client(token).add(folder_id, rid)
            except Exception as e:  # noqa: BLE001
                msg = str(e)
                self.later(lambda: self.collMsg.emit(f"Niet gelukt: {msg}", True))
                return
            self.later(lambda: self._added(rid, fname))
        threading.Thread(target=add, daemon=True).start()

    def _added(self, rid, fname):
        url = f"https://www.discogs.com/release/{rid}"
        renamed = self._mark(self._session, None)  # staat nu in je collectie: markering klopt niet meer
        try:
            session.set_discogs(self._session, url)
            kept = f" De link is bewaard in de cd-map: {url}."
        except OSError as e:
            kept = f" Let op: de link kon niet in de cd-map worden bewaard ({e})."
        self.sessionChanged.emit()
        self.collMsg.emit(f"✓ Toegevoegd aan je collectie, map '{fname}'.{kept}{renamed}", True)


def _dpi_and_style():
    os.environ.setdefault("QT_QUICK_CONTROLS_STYLE", "FluentWinUI3")


def main():
    _dpi_and_style()
    from PySide6.QtGui import QGuiApplication, QIcon
    from PySide6.QtQml import QQmlApplicationEngine
    from PySide6.QtQuickControls2 import QQuickStyle

    app = QGuiApplication(sys.argv)
    app.setApplicationName("CD-Matrix Scanner")
    app.setOrganizationName("ringscan")
    QQuickStyle.setStyle("FluentWinUI3")
    icon = Path(__file__).with_name("icon.ico")
    if icon.exists():
        app.setWindowIcon(QIcon(str(icon)))
    backend = Backend()
    engine = QQmlApplicationEngine()
    engine.rootContext().setContextProperty("app", backend)
    engine.load(QUrl.fromLocalFile(str(Path(__file__).with_name("qml") / "Main.qml")))
    if not engine.rootObjects():
        sys.exit(1)
    backend.syncFolders()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
