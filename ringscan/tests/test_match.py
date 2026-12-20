"""Zoeken in een kleine nep-dump: normaliseren, per regel scoren, tegenspraak en 'geen match'."""

import gzip
import json
from pathlib import Path

import pytest

from ringscan import discogs, match


def rel(id, title, ids=(), catno="X 1", notes="", companies=()):
    return {"id": id, "master_id": 0, "title": title, "artists": ["Artiest"], "country": "NL", "released": "1995",
            "labels": [{"name": "Label", "catno": catno}], "formats": [{"name": "CD", "qty": "1", "text": "", "descriptions": []}],
            "notes": notes, "tracklist": [], "companies": [{"name": c, "entity_type_name": "Pressed By"} for c in companies],
            "identifiers": [{"type": t, "value": v, "description": d} for t, v, d in ids]}


RELEASES = [
    rel(1, "Juist", [("Matrix / Runout", "64651AM-01 DTM-1240-2 063005-10", ""), ("Barcode", "123", "")]),
    rel(2, "Andere persing", [("Matrix / Runout", "64651AM-02 DTM-1240-2 063005-11", "")]),
    rel(3, "Zonder matrix", catno="DTM 1240"),
    rel(4, "Gesplitst", [("Matrix / Runout", "CDEPC-463390", ""), ("Matrix / Runout", "12 B9", ""),
                         ("Mastering SID Code", "IFPI L134", "")], catno="EPC 463390 2"),
    rel(5, "Ander mould", [("Matrix / Runout", "GRACD208 10373831 01", ""), ("Mould SID Code", "IFPI 0410", ""),
                           ("Mastering SID Code", "IFPI L134", "")], companies=["PDO"]),
    rel(6, "Goed mould", [("Matrix / Runout", "GRACD208 10373831 01 &", ""), ("Mould SID Code", "IFPI 0404", ""),
                          ("Mastering SID Code", "IFPI L134", "")], companies=["PDO"]),
    rel(7, "In de notes", notes="Matrix: 27XO2OOB made by Discovery Systems"),
    rel(8, "Kopie van 1", [("Matrix / Runout", "64651AM-01 DTM-1240-2 063005-10", "")]),
] + [rel(100 + i, f"Vulling {i}", [("Mastering SID Code", "IFPI L134", "")]) for i in range(40)]


@pytest.fixture(scope="module")
def dump(tmp_path_factory):
    d = tmp_path_factory.mktemp("discogs")
    with open(d / discogs.RELEASES, "w", encoding="utf-8", newline="\n") as f:
        for r in RELEASES:
            f.write(json.dumps(r) + "\n")
    discogs.build_index(d)
    return d


def run(dump, text):
    idx = discogs.Index(dump)
    try:
        return match.search(idx, match.parse_ring(text))
    finally:
        idx.close()


def test_norm_en_skelet():
    assert discogs.norm("dtm-1240 -2") == "DTM12402"
    assert discogs.norm("27XØ2ØØB") == "27X0200B"
    assert discogs.skeleton("IFPI LO4B") == discogs.skeleton("1FP1 1048")


def test_fuzzy_find():
    assert match.fuzzy_find("ABC", "XXABCXX")[0] == 0
    assert match.fuzzy_find("06300510", "06300511")[0] == 1
    assert match.fuzzy_find("0630O510", "06300510")[0] == 0.25


def test_index_status(dump):
    assert discogs.index_status(dump)[0] == "ok"
    (dump / discogs.RELEASES).touch()
    import os
    os.utime(dump / discogs.RELEASES, (1, 1))
    assert discogs.index_status(dump)[0] == "verouderd"
    discogs.build_index(dump)
    assert discogs.index_status(dump)[0] == "ok"


def test_precies_maar_twee_gelijke(dump):
    s = run(dump, "64651AM-01\nDTM-1240-2\n063005-10")
    assert s.verdict == "gelijk"
    assert {c.rel["id"] for c in s.winners} == {1, 8}
    andere = next(c for c in s.candidates if c.rel["id"] == 2)
    assert andere.contradictions == 2           # -02 en -11: andere persing
    zonder = next(c for c in s.candidates if c.rel["id"] == 3)
    assert zonder.contradictions == 0            # niets ingevuld: neutraal


def test_gesplitst_in_discogs(dump):
    s = run(dump, "MASTERED BY DADC AUSTRIA / CDEPC-463390 12 B9")
    assert s.verdict == "gevonden" and s.winners[0].rel["id"] == 4


def test_mould_tegenspraak(dump):
    s = run(dump, "IFPI L134 / GRACD208 10373831 01 & / MADE IN U.K. BY PDO / IFPI 0404")
    assert s.verdict == "gevonden" and s.winners[0].rel["id"] == 6
    c5 = next(c for c in s.candidates if c.rel["id"] == 5)
    assert c5.contradictions == 1


def test_notes_en_verwisselbare_tekens(dump):
    s = run(dump, "MADE BY DISCOVERY SYSTEMS - AN AMERICAN COMPANY 27X0200B")
    assert s.candidates and s.candidates[0].rel["id"] == 7
    assert s.candidates[0].results[0].outcome == "bijna"


def test_een_leesfout(dump):
    # OCR las 64651AN-01 / DTM-1Z4O-2: via buren en skelet toch gevonden
    s = run(dump, "64651AN-01")
    assert s.candidates and s.candidates[0].rel["id"] in (1, 8)
    assert s.fuzzy_used


def test_geen_match(dump):
    s = run(dump, "ZZQ-987654-3")
    assert s.verdict == "geen"
    assert "GEEN MATCH" in match.report(s)


def test_binnenring_txt(dump, tmp_path):
    txt = tmp_path / "binnenring.txt"
    txt.write_text("\ufeffCD-binnenring\r\n=============\r\n\r\nTekst op de ring (van buiten naar binnen):\r\n\r\n"
                   "  64651AM-01\r\n  DTM-1240-2   [bevestigd]\r\n\r\nOnzeker gelezen:\r\n\r\n  O63005-1O\r\n\r\n"
                   "Details (nummer):\r\n\r\n  1. 64651AM-01\r\n     straal\r\n     andere lezingen: 64651AM-0I\r\n"
                   "  3. O63005-1O\r\n     verschilt: scan 1: O63005-1O (80%); scan 2: 063005-10 (85%)\r\n\r\n(ringscan 0.1.4)\r\n",
                   encoding="utf-8")
    lines = match.parse_ring(txt.read_text(encoding="utf-8-sig"))
    assert [l.text for l in lines] == ["64651AM-01", "DTM-1240-2", "O63005-1O"]
    assert lines[2].sure is False and "063005-10" in lines[2].alts
    s, out = match.search_file(dump, txt)
    assert out.name == "discogs.txt" and "UITKOMST" in out.read_text(encoding="utf-8-sig")
    assert s.verdict == "gelijk"


def test_xml_naar_jsonl(tmp_path):
    xml = tmp_path / "discogs_20261201_releases.xml.gz"
    body = ("<releases><release id=\"5\" status=\"Accepted\"><artists><artist><id>1</id><name>A</name></artist></artists>"
            "<title>T</title><labels><label name=\"L\" catno=\"C 1\" id=\"1\"/></labels>"
            "<formats><format name=\"CD\" qty=\"1\" text=\"\"><descriptions><description>Album</description></descriptions></format></formats>"
            "<identifiers><identifier type=\"Matrix / Runout\" value=\"ABC-123\"/></identifiers>"
            "<notes>n</notes><master_id is_main_release=\"true\">9</master_id></release>"
            "<release id=\"6\"><title>Vinyl</title><formats><format name=\"Vinyl\" qty=\"1\"/></formats></release></releases>")
    with gzip.open(xml, "wt", encoding="utf-8") as f:
        f.write(body)
    info = discogs.build_index(tmp_path)
    assert info.releases == 1
    r = json.loads((tmp_path / discogs.RELEASES).read_text(encoding="utf-8").splitlines()[0])
    assert r["id"] == 5 and r["master_id"] == 9 and r["identifiers"][0]["value"] == "ABC-123"


def test_nagekeken_json_en_bestandsnamen(dump, tmp_path):
    ocr = {"versie": 1, "regels": [
        {"tekst": "GRACD208 10373831 01 &", "zekerheid": 0.99, "andere_lezingen": [], "per_scan": []},
        {"tekst": "IFPI O4O4", "zekerheid": 0.6, "andere_lezingen": ["IFPI 0404"], "per_scan": []}]}
    (tmp_path / "binnenring-1.json").write_text(json.dumps(ocr), encoding="utf-8")
    lines = match.load_ring(tmp_path / "binnenring-1.json")
    assert lines[1].sure is False and lines[1].alts == ["IFPI 0404"]
    assert match.best_source(tmp_path).name == "binnenring-1.json"
    checked = {"versie": 1, "velden": [
        {"soort": "Matrix / Runout", "tekst": "GRACD208 10373831 01 &"},
        {"soort": "Mould SID Code", "tekst": "IFPI 0404"},
        {"soort": "Mastering SID Code", "tekst": "IFPI L134"}]}
    (tmp_path / "binnenring-1-gecontroleerd.json").write_text(json.dumps(checked), encoding="utf-8")
    assert match.best_source(tmp_path).name == "binnenring-1-gecontroleerd.json"
    s, out = match.search_file(dump, tmp_path)
    assert out.name == "discogs-1-gecontroleerd.txt"
    assert s.verdict == "gevonden" and s.winners[0].rel["id"] == 6
    assert all(l.verified for l in s.lines)
    assert "nagekeken" in out.read_text(encoding="utf-8-sig")


def test_soort_bepaalt_tegenspraak(dump):
    # Een mould-code is geen tegenspraak met een mastering-code die er toevallig op lijkt.
    idx = discogs.Index(dump)
    try:
        s = match.search(idx, [match.RingLine("GRACD208 10373831 01", kind="Matrix / Runout", verified=True),
                               match.RingLine("IFPI L404", kind="Mould SID Code", verified=True)])
    finally:
        idx.close()
    c6 = next(c for c in s.candidates if c.rel["id"] == 6)
    assert c6.results[1].outcome != "verschilt" or "Mould" in c6.results[1].note


def test_catnr_alleen_vanaf_begin_van_een_woord_en_met_tikfout_achteraan(tmp_path):
    rels = [rel(1, "Goed", catno="827 709-2"), rel(2, "Fout", catno="EA 70920")] + \
        [rel(100 + i, f"Vulling {i}", catno=f"VUL {i}") for i in range(5)]
    with open(tmp_path / discogs.RELEASES, "w", encoding="utf-8", newline="\n") as f:
        for r in rels:
            f.write(json.dumps(r) + "\n")
    discogs.build_index(tmp_path)
    idx = discogs.Index(tmp_path)
    try:
        s = match.search(idx, [match.RingLine("827 709-20 01", True, [], "Matrix / Runout", True)])
    finally:
        idx.close()
    titles = [c.rel["title"] for c in s.candidates if any(r.points > 0 for r in c.results)]
    assert titles == ["Goed"]
