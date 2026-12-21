import re
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
from synth import DEFAULT_TEXTS, RingText, make_scan  # noqa: E402

from ringscan import naps2, pipeline, ring  # noqa: E402


def _save(tmp_path, a, dpi, name="scan.png"):
    p = tmp_path / name
    Image.fromarray(a).save(p, dpi=(dpi, dpi))
    return p


def test_center_is_found_to_a_tenth_of_a_mm(tmp_path):
    a = make_scan(DEFAULT_TEXTS, dpi=1200, center_off_mm=(1.1, -0.8))
    s = ring.load(_save(tmp_path, a, 1200))
    cx, cy = ring.find_center(s)
    n = a.shape[0]
    assert abs(cx - (n / 2 + 1.1 * s.ppm)) < 0.1 * s.ppm
    assert abs(cy - (n / 2 - 0.8 * s.ppm)) < 0.1 * s.ppm


def test_hub_is_cut_from_a_corner_scan(tmp_path):
    dpi = 600
    ppm = dpi / 25.4
    hub = make_scan([], dpi=dpi, size_mm=56, center_off_mm=(0, 0))
    n = int(95 * ppm)
    big = np.full((n, n), 228, np.uint8)
    x0, y0 = int(33 * ppm), int(32 * ppm)
    big[y0:y0 + hub.shape[0], x0:x0 + hub.shape[1]] = hub
    s, (ox, oy) = ring.load_hub(_save(tmp_path, big, dpi))
    cx, cy = ring.find_center(s)
    assert abs(ox + cx - (x0 + hub.shape[0] / 2)) < 0.15 * ppm
    assert abs(oy + cy - (y0 + hub.shape[0] / 2)) < 0.15 * ppm


def test_reads_all_orientations_and_writes_txt(tmp_path):
    texts = [
        RingText("CDEPC 463390 2 B9", 20.6, 15),
        RingText("01 SONOPRESS", 19.5, 200, inward=True),
        RingText("IFPI 9452", 12.5, 40, mirrored=True, contrast=-30),
    ]
    a = make_scan(texts, dpi=1200)
    res = pipeline.process(_save(tmp_path, a, 1200, "in.png"), tmp_path / "uit", name="test")
    got = {r.text for r in res.lines}
    detail = [(r.text, round(r.score, 3), r.orientation, r.polarity, round(r.a0, 1), round(r.span, 1), r.alternatives)
              for r in res.lines]
    assert {"CDEPC 463390 2 B9", "01 SONOPRESS", "IFPI 9452"} <= got, detail
    txt = res.txt.read_text(encoding="utf-8-sig")
    assert "CDEPC 463390 2 B9" in txt
    for f in ("ring-ontrold-1.png", "ring-gelezen-1.png", "scan-1.png", "binnenring-1.txt"):
        assert (res.folder / f).is_file()
    # Nog een keer in dezelfde map: nummer 2, niets overschreven.
    res2 = pipeline.process(_save(tmp_path, a, 1200, "in.png"), tmp_path / "uit", name="test")
    assert res2.txt.name == "binnenring-2.txt" and (res.folder / "scan-2.png").is_file()
    # De scan zelf wordt elke keer weggeschreven, ook de nieuwe (niet een oude laten staan).
    assert (res.folder / "scan-2.png").stat().st_size > 0
    res3 = pipeline.add_scan(res2, _save(tmp_path, a, 1200, "in.png"))
    assert res3.txt.name == "binnenring-2+3.txt" and res3.image.name == "ring-gelezen-2+3.png"
    assert res.txt.read_text(encoding="utf-8-sig") == txt


def test_jpeg_scan_is_noticed(tmp_path):
    a = make_scan([], dpi=600)
    p = tmp_path / "s.jpg"
    Image.fromarray(a).save(p, quality=75, dpi=(600, 600))
    assert ring.jpeg_blockiness(ring.load(p).gray) > 1.25
    assert ring.jpeg_blockiness(ring.load(_save(tmp_path, a, 600)).gray) < 1.1


def test_profile_check(tmp_path, monkeypatch):
    d = tmp_path / "NAPS2"
    d.mkdir()
    monkeypatch.setenv("APPDATA", str(tmp_path))
    monkeypatch.delenv("LOCALAPPDATA", raising=False)
    (d / "profiles.xml").write_text(
        "<ArrayOfScanProfile><ScanProfile><DisplayName>CD binnenring</DisplayName>"
        "<MaxQuality>false</MaxQuality></ScanProfile></ArrayOfScanProfile>", encoding="utf-8")
    pc = naps2.check_profile()
    assert pc.found and pc.max_quality is False
    (d / "profiles.xml").write_text(
        "<ArrayOfScanProfile><ScanProfile><DisplayName>Ander</DisplayName></ScanProfile></ArrayOfScanProfile>",
        encoding="utf-8")
    assert not naps2.check_profile().found


def test_stitch_and_noise_filter():
    from ringscan import ocr

    assert ocr._stitch("64651AM-01 DTM-12", "DTM-1240-2 063005") == "64651AM-01 DTM-1240-2 063005"
    assert ocr._stitch("ABC", "XYZ") is None
    for junk in ("1", "100", "mmmmom", "Il1|", "n"):
        assert ocr.clean(junk) == ""
    assert ocr.clean("DTM-1240-2") == "DTM-1240-2"


def test_spaces_from_gaps():
    from types import SimpleNamespace

    from ringscan import ocr

    # DTM-1240-2063005-10 als één woord, met een groot gat na de "2" (kolom 16 → 24).
    w = list("DTM-1240-2063005-10")
    cols = [1, 3, 5, 6, 8, 10, 11, 13, 15, 16, 24, 26, 27, 29, 31, 32, 34, 35, 37]
    info = SimpleNamespace(words=[w], word_cols=[cols])
    assert ocr.gap_spaces(info) == "DTM-1240-2 063005-10"


def _fake(n, readings):
    from ringscan.pipeline import Analysis

    return Analysis(n, Path(f"s{n}.png"), "", 2400, (0, 0), None, readings, [])


def _rd(text, score, a0, span=30, r=20.0):
    from ringscan.ocr import Reading

    return Reading(text, score, r, a0, (a0 + span) % 360, "rechtop", "licht op donker", 1.0)


def test_combine_two_scans():
    from ringscan import pipeline

    # Scan 2 ligt 90° met de klok mee gedraaid: alles staat daar 90° verder.
    s1 = _fake(1, [_rd("CDEPC-463390 12 B9", 0.99, 10), _rd("IFPI L04I", 0.62, 200, 10),
                   _rd("MASTERED BY DADC", 0.95, 100)])
    s2 = _fake(2, [_rd("CDEPC-463390", 0.97, 100, 18), _rd("12 B9", 0.95, 120, 10),
                   _rd("IFPI L041", 0.96, 290, 10), _rd("IFPI 9452", 0.9, 320, 10, r=12.0)])
    lines = {ln.text: ln for ln in pipeline.combine(s1, s2, -90.0)}
    assert lines["CDEPC-463390 12 B9"].status == "bevestigd"
    assert lines["CDEPC-463390 12 B9"].score > 0.99
    assert lines["IFPI L041"].status == "verbeterd door scan 2"
    assert lines["MASTERED BY DADC"].status == "alleen op scan 1"
    assert lines["IFPI 9452"].status == "alleen op scan 2"


def test_rotation_between_scans_of_a_real_like_disc():
    from dataclasses import replace

    t2 = [replace(t, start_deg=(t.start_deg + 37) % 360) for t in DEFAULT_TEXTS]
    a = ring.Scan(make_scan(DEFAULT_TEXTS, dpi=600, seed=1).astype(np.float32), 600)
    b = ring.Scan(make_scan(t2, dpi=600, seed=2, center_off_mm=(-0.5, 0.9)).astype(np.float32), 600)
    ta = ring.thumbnail(a, *ring.find_center(a))
    tb = ring.thumbnail(b, *ring.find_center(b))
    shift, _ = ring.rotation_between(ta, tb)
    assert abs(((shift + 37 + 180) % 360) - 180) < 1.0


def test_same_font_pieces_become_one_line():
    from ringscan import ocr
    from ringscan.ocr import Reading

    # Gespiegeld (leesrichting tegen de klok in), om de ring heen, met overlap op "AN".
    a = Reading("MADE BY DISCOVERY SYSTEMS - AN", 0.98, 21.2, 0, 141, "gespiegeld", "donker op licht", 2.3)
    b = Reading("AN AMERICAN COMPANY 27X0200B", 0.96, 21.2, 225, 12, "gespiegeld", "licht op donker", 2.4)
    out = ocr.merge([a, b])
    assert [r.text for r in out] == ["MADE BY DISCOVERY SYSTEMS - AN AMERICAN COMPANY 27X0200B"]
    # Gewone spatie (~3 mm) tussen even grote letters: één regel. Ver weg (aparte velden) of
    # kleinere letters: niet.
    c = Reading("CDEPC-463390", 0.99, 20.0, 10, 40, "rechtop", "licht op donker", 1.5)
    d = Reading("12 B9", 0.99, 20.0, 48, 56, "rechtop", "licht op donker", 1.5)
    e = Reading("IFPI L041", 0.99, 20.0, 66, 78, "rechtop", "licht op donker", 0.8)
    f = Reading("MADE IN U.K. BY PDO", 0.99, 20.0, 200, 260, "rechtop", "licht op donker", 1.5)
    texts = sorted(r.text for r in ocr.merge([c, d, e, f]))
    assert texts == ["CDEPC-463390 12 B9", "IFPI L041", "MADE IN U.K. BY PDO"]


def test_review_save_format(tmp_path):
    import json

    from ringscan import review

    data = {"scans": [{"bestand": "scan-1.png", "dpi": 4800, "nummer": 1}], "ring_ontrold": "ring-ontrold-1.png",
            "regels": [{"tekst": "827 705-2 01", "zekerheid": 0.89, "status": "", "straal_mm": 19.4,
                        "hoek_begin": 47.0, "hoek_lengte": 60.0, "regelhoogte_mm": 3.5, "stand": "rechtop"},
                       {"tekst": "IFPI 0164", "zekerheid": 0.7, "status": "", "straal_mm": 15.3,
                        "hoek_begin": 204.0, "hoek_lengte": 26.0, "regelhoogte_mm": 1.9, "stand": "rechtop"}]}
    src = tmp_path / "binnenring-1.json"
    src.write_text(json.dumps(data), encoding="utf-8")
    fields = review.load_fields(data)
    assert [f["soort"] for f in fields] == ["Matrix / Runout", "Mould SID Code"]
    assert review.guess_kind("IFPI L134") == "Mastering SID Code"
    fields[0]["tekst"] = "827 709-2 01 >"
    fields.append({"soort": "Matrix / Runout", "tekst": "MADE IN GERMANY BY PMDC", "ocr_tekst": "",
                   "ocr_zekerheid": 0.0, "straal_mm": None, "hoek_begin": None, "hoek_lengte": None,
                   "toegevoegd": True})
    fields[1]["gecontroleerd"] = True
    jp, tp = review.save(src, data, fields)
    doc = json.loads(jp.read_text(encoding="utf-8"))
    assert jp.name == "binnenring-1-gecontroleerd.json" and doc["bron"] == "binnenring-1.json"
    v = doc["velden"]
    assert v[0]["tekst"] == "827 709-2 01 >" and v[0]["ocr_tekst"] == "827 705-2 01" and v[0]["gewijzigd"]
    assert v[2]["toegevoegd"] and not v[1]["gewijzigd"]
    txt = tp.read_text(encoding="utf-8-sig")
    assert re.search(r"^Mould SID Code: +IFPI 0164$", txt, re.M)
    # Vaste lijst zoals op Discogs: lege soorten staan er ook, meerdere waarden per soort mogen.
    assert re.search(r"^Pressing Plant ID:$", txt, re.M) and re.search(r"^Mastering SID Code:$", txt, re.M)
    assert len(re.findall(r"^Matrix / Runout: ", txt, re.M)) == 2
    assert "(niet gecontroleerd)" in txt


def test_overview_rects_follow_the_quarters():
    # Een regel van 80° tot 100° valt in kwart 0 (−5..95) en kwart 1 (85..185).
    r = ring.overview_rects(2000, 20.0, 1.0, 80.0, 20.0)
    assert len(r) == 2 and r[0][3] < r[1][1]


def test_sid_codes_are_completed():
    from ringscan.review import normalize

    assert normalize("Mould SID Code", "0164") == "IFPI 0164"
    assert normalize("Mould SID Code", "ipfi 944a") == "IFPI 944A"
    assert normalize("Mould SID Code", "IFPI0164") == "IFPI 0164"
    assert normalize("Mastering SID Code", "L134") == "IFPI L134"
    assert normalize("Mastering SID Code", "ifpi l134") == "IFPI L134"
    assert normalize("Mastering SID Code", "134") == "IFPI L134"
    assert normalize("Matrix / Runout", "827  709-2 01") == "827 709-2 01"


def test_strip_is_the_whole_ring_side_by_side():
    from PIL import Image

    from ringscan import review

    W, H = 1000, 200
    ov = Image.new("L", (W, 4 * H + 3 * ring.OV_GAP), 0)
    for k in range(4):  # elk kwart een eigen grijswaarde
        ov.paste(40 * (k + 1), (0, k * (H + ring.OV_GAP), W, k * (H + ring.OV_GAP) + H))
    strip, h = review.strip_from_overview(ov)
    w90 = round(W * 0.95) - round(W * 0.05)
    assert h == H and strip.width == 4 * w90 + round(w90 * review.STRIP_WRAP / 90)
    assert [strip.getpixel((k * w90 + 5, 10)) for k in range(4)] == [40, 80, 120, 160]
    assert strip.getpixel((strip.width - 2, 10)) == 40  # na 360° weer het begin
    # Een regel over 12 uur (350°–10°) staat aan het eind heel in beeld.
    r = review.strip_rects(strip.width, H, W, 20.0, 1.0, 350.0, 20.0)
    assert any(x1 - x0 > 0.9 * 20 / 380 * strip.width for x0, _, x1, _ in r)


def test_sessions_never_reuse_a_folder(tmp_path):
    from ringscan import session

    a = session.new(tmp_path, "Joan Baez / Diamonds")
    b = session.new(tmp_path, "Joan Baez / Diamonds")
    assert a != b and a.is_dir() and b.is_dir() and "/" not in a.name[16:]
    assert session.read(a)["status"] == "open"
    session.close(a)
    d = session.read(a)
    assert d["status"] == "afgesloten" and d["einde"]
    (a / "scan-1.png").write_bytes(b"x")
    session.reopen(a)
    d = session.read(a)
    assert d["status"] == "open" and d["einde"] is None and len(d["heropend"]) == 1
    assert (a / "scan-1.png").read_bytes() == b"x"
    old = tmp_path / "matrix"  # een map van voor de sessies
    old.mkdir()
    (old / "scan-1.png").write_bytes(b"y")
    session.reopen(old)
    assert session.read(old)["naam"] == "matrix" and (old / "scan-1.png").read_bytes() == b"y"


def test_edge_echo_is_not_glued_in_front():
    from ringscan.ocr import Reading, merge

    main = Reading("CDEPC 463390 2 B9", 0.99, 20.6, 14.5, 47.8, "rechtop", "donker op licht", 1.7)
    echo = Reading("CDD", 0.98, 20.6, 1.2, 20.0, "rechtop", "donker op licht", 1.55)
    assert [r.text for r in merge([main, echo])] == ["CDEPC 463390 2 B9"]


def test_strip_without_wrap_is_exactly_360():
    from PIL import Image

    from ringscan import review, ring

    H, W = 50, 1000
    img = Image.new("L", (W, 4 * H + 3 * ring.OV_GAP))
    strip, h = review.strip_from_overview(img, wrap_deg=0)
    w90 = round(W * 95 / 100) - round(W * 5 / 100)
    assert strip.size == (4 * w90, H) and h == H
