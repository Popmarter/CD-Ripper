"""De gelezen ringtekst zoeken in de Discogs-dump en de kandidaten met uitleg rangschikken.

Uitgangspunten (perfectie boven snelheid, en Discogs is nooit compleet):

1. Normaliseren: spaties, streepjes, leestekens en hoofdletters tellen niet; tekens die op een
   ring en voor de OCR op elkaar lijken (O/0, I/1/L, B/8, S/5, Z/2, G/6, D/0) tellen als
   "bijna gelijk".
2. Per regel scoren, niet de hele ring: elke gelezen regel wordt apart vergeleken met de
   Matrix / Runout-, SID- en Other-velden, de notes en het catalogusnummer. Een zeldzame code
   telt zwaar, een code die bij duizenden uitgaven staat (IFPI L134) licht, losse woorden
   (MADE IN U.K. BY PDO) heel licht.
3. Ontbreken is neutraal: staat een regel niet bij een uitgave, dan kost dat niets (Discogs heeft
   het misschien niet ingevuld). Alleen een echte tegenspraak kost punten: de uitgave heeft een
   bijna-gelijke code met een ander teken (063005-10 tegenover 063005-11, IFPI 0404 tegenover
   IFPI 0410). Juist daarin verschillen persingen van elkaar.
4. Een ranglijst met per kandidaat wat wel en niet klopt. Alleen een duidelijke winnaar zonder
   tegenspraak heet "gevonden"; anders zijn het "mogelijke kandidaten".
5. Geen match is ook een uitkomst: de ringtekst blijft bewaard en kan later opnieuw gezocht worden.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from pathlib import Path

from . import __version__
from .discogs import Index, _SPLIT, keys_for, norm, ring_values, skeleton

MAX_POSTINGS = 20_000      # sleutels die bij meer uitgaven staan, gebruiken we niet om te zoeken
MAX_CANDIDATES = 600       # zoveel uitgaven worden echt vergeleken
TEXT_WEIGHT = 0.15         # gewicht van een regel zonder code (alleen woorden)
CONFUSABLE_FACTOR = 0.85   # gelijk op verwisselbare tekens na
CONTRA_FACTOR = 0.6        # straf voor een bijna-gelijke maar andere matrixcode
# Een andere mould-code is zwakke tegenspraak: dezelfde uitgave is vaak met meerdere mallen geperst
# en Discogs noemt lang niet altijd alle varianten. Een andere mastering-code weegt iets zwaarder.
CONTRA_BY_TYPE = {"Mould SID Code": 0.25, "Mastering SID Code": 0.45}
NEAR = 0.7                 # vanaf deze gelijkenis heet een andere code "bijna gelijk"
SID_MAX = 0.35             # hoogste gewicht van een IFPI-regel
CATNO_FACTOR = 0.5         # cat.nr. van de uitgave staat in een ringregel
KEEP_WORDS = {"IFPI"}      # woorden zonder cijfer die toch bij de code horen
STOP = {"A", "AN", "THE", "BY", "IN", "OF", "AND", "FOR", "MADE", "MFD", "COMPANY", "INC", "LTD"}


# ------------------------------------------------------------------------------------- ringtekst

@dataclass
class RingLine:
    text: str
    sure: bool = True
    alts: list[str] = field(default_factory=list)
    kind: str = ""          # soort zoals op Discogs (uit het nakijkscherm), anders geraden
    verified: bool = False  # met het oog nagekeken in het nakijkscherm


KINDS = ("Matrix / Runout", "Mastering SID Code", "Mould SID Code", "Pressing Plant ID", "Other")


def guess_kind(text: str) -> str:
    t = norm(text)
    if t.startswith("IFPIL"):
        return "Mastering SID Code"
    if t.startswith("IFPI"):
        return "Mould SID Code"
    return "Matrix / Runout"


def _same_kind(line_kind: str, field_kind: str) -> bool:
    """Mag een bijna-gelijke code in dit Discogs-veld als tegenspraak tellen?"""
    if line_kind in ("Mastering SID Code", "Mould SID Code"):
        return field_kind == line_kind
    return field_kind not in ("Mastering SID Code", "Mould SID Code")


def parse_json(data: dict) -> list[RingLine]:
    """binnenring-N-gecontroleerd.json (velden, nagekeken) of binnenring-N.json (regels van de OCR)."""
    if "velden" in data:
        return [RingLine(v["tekst"].strip(), True, [], v.get("soort") or "", True)
                for v in data["velden"] if (v.get("tekst") or "").strip()]
    out = []
    for r in data.get("regels", []):
        t = (r.get("tekst") or "").strip()
        if not t:
            continue
        alts = list(r.get("andere_lezingen") or []) + [x.get("tekst", "") for x in r.get("per_scan") or []]
        alts = [a for a in dict.fromkeys(a.strip() for a in alts) if a and norm(a) != norm(t)]
        out.append(RingLine(t, float(r.get("zekerheid", 1.0)) >= 0.8, alts))
    return out


def load_ring(path: Path) -> list[RingLine]:
    path = Path(path)
    if path.suffix.lower() == ".json":
        import json
        return parse_json(json.loads(path.read_text(encoding="utf-8-sig")))
    return parse_ring(path.read_text(encoding="utf-8-sig"))


def best_source(folder: Path) -> Path | None:
    """Wat in een scanmap het beste te zoeken is: de nieuwste nagekeken uitslag, anders de nieuwste
    OCR-uitslag (.json, anders .txt)."""
    def newest(ps):
        def key(p):
            nums = [int(x) for x in re.findall(r"\d+", p.stem)]
            return (max(nums) if nums else 0, len(nums), p.stat().st_mtime)
        return max(ps, key=key) if ps else None

    checked = list(folder.glob("binnenring*-gecontroleerd.json"))
    if checked:
        return max(checked, key=lambda p: p.stat().st_mtime)
    js = [p for p in folder.glob("binnenring*.json") if not p.stem.endswith("gecontroleerd")]
    if js:
        return newest(js)
    txt = [p for p in folder.glob("binnenring*.txt") if not p.stem.endswith("gecontroleerd")]
    return newest(txt)


def output_for(src: Path) -> Path:
    """binnenring-1.json -> discogs-1.txt, binnenring-1-gecontroleerd.json -> discogs-1-gecontroleerd.txt."""
    stem = src.stem
    stem = "discogs" + stem[len("binnenring"):] if stem.startswith("binnenring") else stem + "-discogs"
    return src.with_name(stem + ".txt")


def parse_ring(text: str) -> list[RingLine]:
    """Leest binnenring.txt (of gewoon tekst: één regel per ringregel, of regels met ' / ')."""
    text = text.lstrip("\ufeff").replace("\r\n", "\n")
    raw = text.split("\n")
    if not any(l.startswith("Tekst op de ring") for l in raw):
        out = []
        for l in raw:
            for part in l.split(" / "):
                if part.strip():
                    out.append(RingLine(part.strip()))
        return out
    lines: list[RingLine] = []
    section = None
    details: dict[str, list[str]] = {}
    cur = None
    for l in raw:
        s = l.strip()
        if l.startswith("Tekst op de ring"):
            section = "sure"
            continue
        if l.startswith("Onzeker gelezen"):
            section = "unsure"
            continue
        if l.startswith("Details"):
            section = "details"
            continue
        if l.startswith("Let op:") or l.startswith("(ringscan"):
            section = None
            continue
        if not s:
            continue
        if section in ("sure", "unsure"):
            s = re.sub(r"\s{3,}\[[^\]]*\]$", "", s)
            lines.append(RingLine(s, section == "sure"))
        elif section == "details":
            m = re.match(r"^\s{2}\d+\.\s(.*)$", l)
            if m:
                cur = details.setdefault(m.group(1).strip(), [])
                continue
            if cur is None:
                continue
            m = re.match(r"^\s+andere lezingen:\s(.*)$", l)
            if m:
                cur += [x.strip() for x in m.group(1).split(" | ") if x.strip()]
                continue
            for t in re.findall(r"scan \d+: (.*?) \(\d+%\)", l):
                cur.append(t.strip())
    for r in lines:
        r.alts = [a for a in dict.fromkeys(details.get(r.text, [])) if norm(a) != norm(r.text)]
    return lines


def code_part(text: str) -> str:
    """De code in een regel: woorden zonder cijfer aan begin en eind vallen weg (behalve IFPI)."""
    words = [w for w in _SPLIT.split(text) if norm(w)]

    def is_code(w):
        return any(c.isdigit() for c in w) or norm(w) in KEEP_WORDS

    i, j = 0, len(words)
    while i < j and not is_code(words[i]):
        i += 1
    while j > i and not is_code(words[j - 1]):
        j -= 1
    return " ".join(words[i:j])


def words_of(text: str) -> list[str]:
    return [n for n in (norm(w) for w in _SPLIT.split(text)) if len(n) >= 2 and not any(c.isdigit() for c in n)]


# ------------------------------------------------------------------------------------ vergelijken

def fuzzy_find(p: str, t: str, ps: str | None = None, ts: str | None = None) -> tuple[float, int, int]:
    """Kleinste bewerkingskosten om p als deel van t te vinden (p helemaal, t een stuk).
    Een verwisselbaar teken (O/0 ...) kost 0,25, elk ander verschil 1. Geeft (kosten, begin, eind) in t."""
    m, n = len(p), len(t)
    if m == 0:
        return 0.0, 0, 0
    if p in t:
        i = t.index(p)
        return 0.0, i, i + m
    ps = ps if ps is not None else skeleton(p)
    ts = ts if ts is not None else skeleton(t)
    prev = [0.0] * (n + 1)
    start = list(range(n + 1))
    for i in range(1, m + 1):
        cur = [float(i)] + [0.0] * n
        cs = [0] * (n + 1)
        pi, pk = p[i - 1], ps[i - 1]
        for j in range(1, n + 1):
            tj = t[j - 1]
            d = prev[j - 1] + (0.0 if pi == tj else 0.25 if pk == ts[j - 1] else 1.0)
            s = start[j - 1]
            u = prev[j] + 1
            if u < d:
                d, s = u, start[j]
            le = cur[j - 1] + 1
            if le < d:
                d, s = le, cs[j - 1]
            cur[j], cs[j] = d, s
        prev, start = cur, cs
    best = min(range(n + 1), key=lambda j: (prev[j], -j))
    return prev[best], start[best], best


def _grams(s: str) -> set[str]:
    return {s[i:i + 2] for i in range(len(s) - 1)}


@dataclass
class Field:
    kind: str    # 'id' | 'notes' | 'catno'
    label: str   # zoals Discogs het noemt
    value: str
    n: str       # genormaliseerd
    sk: str = ""  # skelet (verwisselbare tekens samengevoegd)

    def __post_init__(self):
        self.sk = skeleton(self.n)


@dataclass
class LineResult:
    line: RingLine
    weight: float
    outcome: str        # gelijk | bijna | deels | verschilt | woorden | ontbreekt
    points: float
    note: str
    soft: bool = False  # tegenspraak die weinig zegt (andere mould-code)


@dataclass
class Candidate:
    rel: dict
    results: list[LineResult]
    pre: float = 0.0

    @property
    def score(self) -> float:
        return sum(r.points for r in self.results)

    @property
    def contradictions(self) -> int:
        return sum(1 for r in self.results if r.outcome == "verschilt")

    @property
    def hard(self) -> int:
        return sum(1 for r in self.results if r.outcome == "verschilt" and not r.soft)

    def signature(self) -> tuple:
        return tuple((r.outcome, round(r.points, 3)) for r in self.results)


def release_fields(rel: dict) -> list[Field]:
    out = []
    for t, d, v in ring_values(rel):
        out.append(Field("id", t + (f" ({d})" if d else ""), v, norm(v)))
    for line in (rel.get("notes") or "").splitlines():
        n = norm(line)
        if len(n) >= 4:
            out.append(Field("notes", "Notes", line.strip(), n))
    for lab in rel.get("labels") or []:
        c = lab.get("catno") or ""
        if c and c.lower() != "none" and len(norm(c)) >= 3:
            out.append(Field("catno", f"Cat.nr. ({lab.get('name', '')})", c, norm(c)))
    return out


def _release_words(rel: dict) -> set[str]:
    txt = [c.get("name", "") for c in rel.get("companies") or []]
    txt += [v for _t, _d, v in ring_values(rel)]
    txt += [rel.get("notes") or ""]
    txt += [l.get("name", "") for l in rel.get("labels") or []]
    out = set()
    for t in txt:
        out.update(words_of(t))
    return out


def _q(s: str) -> str:
    return f"\u201c{s}\u201d"


def judge_line(line: RingLine, weight: float, fields: list[Field], words: set[str]) -> LineResult:
    """Vergelijkt één ringregel (met eventuele andere lezingen) met de velden van één uitgave."""
    best: LineResult | None = None
    for k, text in enumerate([line.text] + line.alts):
        disc = 1.0 if k == 0 else 0.95
        r = _judge_text(line, text, weight, fields, words, disc)
        if best is None or r.points > best.points:
            best = r
    return best  # type: ignore[return-value]


def _judge_text(line: RingLine, text: str, w: float, fields: list[Field], words: set[str], disc: float) -> LineResult:
    alt = "" if text == line.text else f" (andere lezing {_q(text)})"
    code = code_part(text)
    c = norm(code)
    if len(c) < 3 or not any(ch.isdigit() for ch in c):
        ws = [x for x in words_of(text) if x not in STOP]
        if not ws:
            return LineResult(line, 0.0, "ontbreekt", 0.0, "geen bruikbare tekst")
        hit = [x for x in ws if x in words]
        if hit:
            return LineResult(line, w, "woorden", w * disc * len(hit) / len(ws),
                              f"woorden bij de uitgave: {', '.join(hit)}{alt}")
        return LineResult(line, w, "ontbreekt", 0.0, f"woorden niet bij de uitgave (neutraal){alt}")

    idf = [f for f in fields if f.kind in ("id", "notes")]
    # 1. De hele code staat in één veld (precies, of op verwisselbare tekens na).
    cs = skeleton(c)
    conf_hit = None
    for f in idf:
        if c in f.n:
            return LineResult(line, w, "gelijk", w * disc, f"= {f.label} {_q(f.value)}{alt}")
        if conf_hit is None and cs in f.sk:
            conf_hit = f
    if conf_hit is not None:
        f = conf_hit
        i = f.sk.index(cs)
        seg = f.n[i:i + len(c)]
        diff = ", ".join(f"{a}/{b}" for a, b in zip(c, seg) if a != b)
        return LineResult(line, w, "bijna", w * disc * CONFUSABLE_FACTOR,
                          f"\u2248 {f.label} {_q(f.value)} (alleen {diff} anders: op een ring niet te onderscheiden){alt}")
    near: tuple[float, Field, str] | None = None
    lkind = line.kind if line.kind in KINDS else guess_kind(text)
    if len(c) >= 5:
        cg = _grams(cs)
        for f in idf:
            if f.kind != "id" or not cg or not _same_kind(lkind, f.label.split(" (")[0]):
                continue
            # Snelle voorselectie: zonder genoeg gedeelde tekenparen kan het niet 'bijna gelijk' zijn.
            if len(cg & _grams(f.sk)) < 0.4 * len(cg):
                continue
            cost, s0, e0 = fuzzy_find(c, f.n, cs, f.sk)
            sim = 1 - cost / len(c)
            if sim >= NEAR and (near is None or sim > near[0]):
                near = (sim, f, f.n[s0:e0])

    # 2. Discogs heeft de code in stukken (de ring las ze als één regel).
    covered = [False] * len(c)
    used: list[Field] = []
    conf = False
    for f in sorted(idf, key=lambda f: -len(f.n)):
        if len(f.n) < 4 or not any(ch.isdigit() for ch in f.n):
            continue
        for needle, is_conf in ((f.n, False), (skeleton(f.n), True)):
            hay = skeleton(c) if is_conf else c
            i = hay.find(needle)
            if i >= 0 and not any(covered[i:i + len(needle)]):
                for x in range(i, i + len(needle)):
                    covered[x] = True
                used.append(f)
                conf |= is_conf
                break
    part = sum(covered) / len(c)
    if part >= 0.6 and any(len(f.n) >= 5 for f in used):
        pts = w * disc * part * (CONFUSABLE_FACTOR if conf else 1.0)
        what = " + ".join(f"{f.label} {_q(f.value)}" for f in used)
        if part >= 0.999:
            return LineResult(line, w, "gelijk" if not conf else "bijna", pts, f"= {what} (samen){alt}")
        missing = "".join(ch if not cv else "\u00b7" for ch, cv in zip(c, covered))
        return LineResult(line, w, "deels", pts, f"deels: {what}; niet gevonden: {missing}{alt}")

    # 3. Bijna gelijk maar een ander teken: tegenspraak.
    if near is not None:
        sim, f, seg = near
        kind = f.label.split(" (")[0]
        factor = CONTRA_BY_TYPE.get(kind, CONTRA_FACTOR)
        hint = ""
        if len(seg) == len(c):
            d = [(a, b) for a, b in zip(c, seg) if a != b]
            if len(d) == 1:
                hint = (f"; alleen {d[0][0]}\u2194{d[0][1]} anders (nagekeken, dus een andere persing of een fout op Discogs)"
                        if line.verified else
                        f"; alleen {d[0][0]}\u2194{d[0][1]} anders: kijk op de ring of het een leesfout is")
        soft = " (zwak: mould-codes verschillen vaak per persing)" if kind == "Mould SID Code" else ""
        return LineResult(line, w, "verschilt", -w * factor * disc,
                          f"VERSCHILT: ring {_q(code)}, Discogs {f.label} {_q(f.value)}{hint}{soft}{alt}",
                          soft=kind == "Mould SID Code")

    # 4. Catalogusnummer in de ring (zwak: alle persingen delen het). Alleen vanaf het begin van een
    # woord: "EA 70920" telt niet in "827 709-20 01".
    starts, pos = set(), 0
    for tok in re.findall(r"[A-Za-z0-9]+", code):
        starts.add(pos)
        pos += len(norm(tok))
    # Hoe meer van de regel het cat.nr. dekt, hoe meer het telt; korte stukjes ("294-2") niet.
    best_cat: tuple[int, Field] | None = None
    for f in fields:
        if f.kind != "catno":
            continue
        digits = "".join(re.findall(r"\d+", f.n))
        # Alleen de cijfers (zonder letters ervoor) tellen alleen aan het begin van de code.
        hit = f.n if _at_start(f.n, c, starts) else digits if _at_start(digits, c, {0}) else ""
        if len(hit) >= 5 and (best_cat is None or len(hit) > best_cat[0]):
            best_cat = (len(hit), f)
    if best_cat is not None:
        n, f = best_cat
        return LineResult(line, w, "deels", w * disc * CATNO_FACTOR * min(1.0, n / len(c)),
                          f"cat.nr. {_q(f.value)} staat in deze regel{alt}")
    has_ids = any(f.kind == "id" for f in fields)
    return LineResult(line, w, "ontbreekt", 0.0,
                      ("staat niet bij deze uitgave (neutraal)" if has_ids else
                       "deze uitgave heeft geen matrix/SID ingevuld (neutraal)") + alt)


# ------------------------------------------------------------------------------------- zoeken

def _at_start(needle: str, hay: str, starts: set[int]) -> bool:
    if not needle:
        return False
    i = hay.find(needle)
    while i >= 0:
        if i in starts:
            return True
        i = hay.find(needle, i + 1)
    return False


def _w_df(df: int) -> float:
    if df <= 0:
        return 1.0
    return max(0.1, min(1.0, 1.25 - 0.25 * math.log10(df)))


def _neighbours(key: str) -> set[str]:
    alphabet = "0123456789ACEFHJKMNPRTUVWXY"  # skeleton-tekens
    out = set()
    for i in range(len(key)):
        out.add(key[:i] + key[i + 1:])
        for a in alphabet:
            out.add(key[:i] + a + key[i + 1:])
    for i in range(len(key) + 1):
        for a in alphabet:
            out.add(key[:i] + a + key[i:])
    out.discard(key)
    return out


@dataclass
class Search:
    lines: list[RingLine]
    weights: list[float]
    candidates: list[Candidate]
    verdict: str          # gevonden | gelijk | kandidaten | geen | leeg
    winners: list[Candidate]
    fuzzy_used: bool
    total: float


def line_keys(line: RingLine) -> set[str]:
    keys: set[str] = set()
    for t in [line.text] + line.alts:
        keys |= keys_for(code_part(t))
    return keys


def prefix_keys(line: RingLine) -> set[str]:
    """Begin van de code (vaak het cat.nr.): vindt de uitgave ook als er achteraan een teken
    te veel of anders staat, bijv. '827 709-20 01' -> cat.nr. '827 709-2'."""
    from .discogs import _CONFUSE
    w = norm(code_part(line.text))
    if norm(line.text).startswith("IFPI") or len(w) < 8:
        return set()
    return {w[:k].translate(_CONFUSE) for k in range(6, len(w)) if any(ch.isdigit() for ch in w[:k])}


def _is_sid(line: RingLine) -> bool:
    return norm(line.text).startswith("IFPI")


def _only_sid(res: list[LineResult]) -> None:
    """Klopt bij een uitgave alleen een IFPI-code (fabriek/mal, gedeeld door duizenden uitgaven)
    en verder niets met een code, dan telt dat maar voor een kwart."""
    if any(r.points > 0 and not _is_sid(r.line) and r.outcome != "woorden" for r in res):
        return
    for r in res:
        if _is_sid(r.line) and r.points > 0:
            r.points *= 0.25
            r.note += " (telt licht: verder klopt er geen code)"


def search(idx: Index, lines: list[RingLine], progress=None) -> Search:
    progress = progress or (lambda msg, frac: None)
    weights = []
    keys_per_line = []
    for ln in lines:
        ks = line_keys(ln)
        keys_per_line.append(ks)
        dfs = [idx.df(k) for k in ks]
        if not ks:
            w = TEXT_WEIGHT if words_of(ln.text) else 0.0
        else:
            known = [d for d in dfs if d > 0]
            w = _w_df(min(known)) if known else 1.0
        if norm(ln.text).startswith("IFPI"):
            # SID-codes horen bij een fabriek of mal, nooit bij één uitgave: ze bevestigen, maar
            # mogen een uitgave niet boven een kandidaat met het juiste cat.nr. tillen.
            w = min(w, SID_MAX)
        weights.append(w * (1.0 if ln.sure else 0.5))

    progress("Discogs doorzoeken…", 0.1)
    pre: dict[int, list[float]] = {}
    fuzzy_used = False
    for li, ks in enumerate(keys_per_line):
        found = False
        for k in ks:
            d = idx.df(k)
            if 0 < d <= MAX_POSTINGS:
                found = True
                wk = _w_df(d)
                for off in idx.postings(k, MAX_POSTINGS):
                    sc = pre.setdefault(off, [0.0] * len(lines))
                    sc[li] = max(sc[li], wk)
        # Ook op het begin van de code zoeken (cat.nr.), zwakker.
        for k in prefix_keys(lines[li]) - ks:
            d = idx.df(k)
            if 0 < d <= 2000:
                wk = _w_df(d) * 0.5
                for off in idx.postings(k, 2000):
                    sc = pre.setdefault(off, [0.0] * len(lines))
                    sc[li] = max(sc[li], wk)
        if not found:
            # Niets gevonden voor deze regel: misschien één teken verkeerd gelezen.
            for k in ks:
                if len(k) < 6:
                    continue
                for nk in _neighbours(k):
                    d = idx.df(nk)
                    if 0 < d <= 2000:
                        fuzzy_used = True
                        wk = _w_df(d) * 0.7
                        for off in idx.postings(nk, 2000):
                            sc = pre.setdefault(off, [0.0] * len(lines))
                            sc[li] = max(sc[li], wk)

    ranked = sorted(pre.items(), key=lambda kv: -sum(kv[1]))[:MAX_CANDIDATES]
    cands: list[Candidate] = []
    for i, (off, sc) in enumerate(ranked):
        if i % 50 == 0:
            progress(f"Kandidaten vergelijken ({i}/{len(ranked)})…", 0.2 + 0.75 * i / max(1, len(ranked)))
        rel = idx.release(off)
        fields = release_fields(rel)
        words = _release_words(rel)
        res = [judge_line(ln, w, fields, words) for ln, w in zip(lines, weights)]
        _only_sid(res)
        cands.append(Candidate(rel, res, sum(sc)))
    cands.sort(key=lambda c: (-c.score, c.contradictions, -c.pre, c.rel.get("id", 0)))
    total = sum(weights)
    return _verdict(lines, weights, cands, fuzzy_used, total)


def _verdict(lines, weights, cands, fuzzy_used, total) -> Search:
    code_total = sum(w for ln, w in zip(lines, weights) if w > TEXT_WEIGHT * 0.99 or line_keys(ln))
    # Alles waar iets klopt of bijna klopt blijft in de lijst, ook met tegenspraak (dan zie je waarom).
    good = [c for c in cands if any(r.points > 0 or r.outcome == "verschilt" for r in c.results)]
    if not lines or total <= 0:
        return Search(lines, weights, [], "leeg", [], fuzzy_used, total)
    if not good:
        return Search(lines, weights, [], "geen", [], fuzzy_used, total)
    top = good[0]
    if not any(r.points > 0 for r in top.results):
        return Search(lines, weights, good, "kandidaten", [], fuzzy_used, total)
    strong = any(r.outcome == "gelijk" and r.weight >= 0.5 for r in top.results)
    pos = sum(r.points for r in top.results if r.points > 0 and r.outcome != "woorden")
    ok = top.hard == 0 and strong and pos >= 0.6 * max(code_total, 1e-9)
    same = [c for c in good if c.hard == 0 and c.signature() == top.signature()]
    rest = [c for c in good if c not in same]
    margin = top.score - (rest[0].score if rest else 0.0)
    hit = ("gelijk", "bijna")
    # Wint de top op een zeldzame regel die de volgende niet heeft? Dan is het verschil echt.
    unique = not rest or any(r.outcome in hit and r.weight >= 0.8 and o.outcome not in hit
                             for r, o in zip(top.results, rest[0].results))
    if ok and (margin >= 0.2 * total or (unique and margin > 0)):
        if top.contradictions:
            verdict = "waarschijnlijk"
        else:
            verdict = "gevonden" if len(same) == 1 else "gelijk"
        return Search(lines, weights, good, verdict, same, fuzzy_used, total)
    return Search(lines, weights, good, "kandidaten", [], fuzzy_used, total)


def judge_releases(rels: list[dict], lines: list[RingLine]) -> Search:
    """Zelfde vergelijking als search(), maar voor uitgaven die al opgehaald zijn (online).
    Zonder index weten we niet hoe zeldzaam een code is: elke code telt even zwaar."""
    weights = []
    for ln in lines:
        w = 1.0 if line_keys(ln) else (TEXT_WEIGHT if words_of(ln.text) else 0.0)
        if norm(ln.text).startswith("IFPI"):
            w = min(w, SID_MAX)
        weights.append(w * (1.0 if ln.sure else 0.5))
    cands = []
    for rel in rels:
        fields = release_fields(rel)
        words = _release_words(rel)
        res = [judge_line(ln, w, fields, words) for ln, w in zip(lines, weights)]
        _only_sid(res)
        cands.append(Candidate(rel, res, 0.0))
    cands.sort(key=lambda c: (-c.score, c.contradictions, c.rel.get("id", 0)))
    return _verdict(lines, weights, cands, False, sum(weights))


# ------------------------------------------------------------------------------------- verslag

def describe(rel: dict) -> str:
    al = list(dict.fromkeys(a for a in rel.get("artists") or [] if a))
    artists = ", ".join(al[:3]) + (" e.a." if len(al) > 3 else "") if al else "?"
    labs = []
    for l in rel.get("labels") or []:
        s = f"{l.get('name', '')} {l.get('catno', '')}".strip()
        if s and s not in labs:
            labs.append(s)
    year = (rel.get("released") or "")[:4]
    fmt = ", ".join(dict.fromkeys(f.get("name", "") for f in rel.get("formats") or []))
    bits = [x for x in ("; ".join(labs[:2]), rel.get("country") or "", year, fmt) if x]
    return f"{artists} \u2013 {rel.get('title', '')} ({', '.join(bits)})"


def url(rel: dict) -> str:
    return f"https://www.discogs.com/release/{rel.get('id')}"


MARK = {"gelijk": "\u2713", "bijna": "\u2248", "deels": "~", "woorden": "+", "verschilt": "\u2717", "ontbreekt": "\u00b7"}


def report(s: Search, *, dump_info: str = "", source: str = "", top: int = 10) -> str:
    L = ["Discogs-zoekresultaat", "=" * 21]
    if source:
        L.append(f"Ring:   {source}")
    if dump_info:
        L.append(f"Dump:   {dump_info}")
    L.append("")
    L.append("Gezochte regels (gewicht: hoe zeldzaam de code in de dump is):")
    for ln, w in zip(s.lines, s.weights):
        extra = ("  [nagekeken" + (f", {ln.kind}" if ln.kind else "") + "]") if ln.verified else \
            ("" if ln.sure else "  [onzeker gelezen]")
        alts = f"  (ook gelezen als: {' | '.join(ln.alts)})" if ln.alts else ""
        L.append(f"  {ln.text}   gewicht {w:.2f}{extra}{alts}")
    L.append("")
    if s.verdict == "leeg":
        L.append("UITKOMST: niets om te zoeken (geen tekst op de ring gelezen).")
    elif s.verdict == "geen":
        L.append("UITKOMST: GEEN MATCH in deze dump.")
        L.append("Geen enkele uitgave heeft een van deze codes. Misschien staat deze persing (nog) niet op")
        L.append("Discogs, of zijn de matrixgegevens er niet ingevuld. De ringtekst blijft bewaard in")
        L.append("binnenring.txt; zoek later opnieuw met een nieuwere dump, of voer de gegevens zelf in.")
    elif s.verdict == "gevonden":
        L.append("UITKOMST: GEVONDEN \u2013 precies \u00e9\u00e9n uitgave past, zonder tegenspraak:")
        L.append(f"  {describe(s.winners[0].rel)}")
        L.append(f"  {url(s.winners[0].rel)}")
    elif s.verdict == "gelijk":
        L.append(f"UITKOMST: GEVONDEN, MAAR {len(s.winners)} UITGAVEN hebben precies dezelfde ringgegevens.")
        L.append("De ring alleen kan ze niet uit elkaar houden; kijk naar hoes, boekje of barcode:")
        for c in s.winners[:top]:
            L.append(f"  {describe(c.rel)}")
            L.append(f"    {url(c.rel)}")
    elif s.verdict == "waarschijnlijk":
        n = len(s.winners)
        L.append("UITKOMST: WAARSCHIJNLIJK " + ("deze uitgave" if n == 1 else f"een van deze {n} uitgaven") +
                 " \u2013 de matrix klopt, maar een mould-code staat er niet bij.")
        L.append("Dat is vaak een persing met een andere mal die (nog) niet op Discogs is ingevoerd.")
        for c in s.winners[:top]:
            L.append(f"  {describe(c.rel)}")
            L.append(f"    {url(c.rel)}")
    else:
        L.append("UITKOMST: MOGELIJKE KANDIDATEN \u2013 geen eenduidige match.")
        L.append("Lees per kandidaat wat klopt (\u2713), bijna klopt (\u2248) en wat tegenspreekt (\u2717).")
    if s.fuzzy_used:
        L.append("")
        L.append("Let op: voor minstens \u00e9\u00e9n regel is ook gezocht met \u00e9\u00e9n ander teken (mogelijke leesfout).")
    if s.candidates:
        L.append("")
        L.append("Ranglijst:")
        for i, c in enumerate(s.candidates[:top], 1):
            pct = 100 * c.score / s.total if s.total else 0
            L.append("")
            L.append(f" {i:>2}. {pct:5.0f}%  {describe(c.rel)}")
            L.append(f"            {url(c.rel)}")
            for r in c.results:
                L.append(f"       {MARK[r.outcome]} {r.line.text}: {r.note}")
        if len(s.candidates) > top:
            L.append("")
            L.append(f"(en nog {len(s.candidates) - top} uitgaven met een lagere score)")
    L.append("")
    L.append("Tekens: \u2713 gelijk, \u2248 gelijk op verwisselbare tekens na (O/0, I/1, B/8, S/5 ...),")
    L.append("~ gedeeltelijk, + woorden komen voor, \u00b7 niet ingevuld bij Discogs (telt niet mee),")
    L.append("\u2717 tegenspraak (Discogs heeft een bijna gelijke maar andere code; kost punten).")
    L.append("")
    L.append(f"(ringscan {__version__})")
    return "\r\n".join(L) + "\r\n"


def search_file(dump: Path, src: Path, progress=None, idx: Index | None = None) -> tuple[Search, Path]:
    """Zoekt een uitslag op (binnenring-N(-gecontroleerd).json of .txt, of een scanmap) en schrijft
    discogs-N(-gecontroleerd).txt ernaast."""
    src = Path(src)
    if src.is_dir():
        found = best_source(src)
        if found is None:
            raise FileNotFoundError(f"Geen binnenring-uitslag in {src}")
        src = found
    own = idx is None
    idx = idx or Index(dump)
    try:
        lines = load_ring(src)
        s = search(idx, lines, progress)
        info = idx.info
        dump_info = f"{info.source or dump} ({info.releases:_} cd-uitgaven)".replace("_", ".") if info else str(dump)
        out = output_for(src)
        out.write_text("\ufeff" + report(s, dump_info=dump_info, source=str(src)), encoding="utf-8", newline="")
        return s, out
    finally:
        if own:
            idx.close()
