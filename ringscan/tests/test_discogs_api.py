import io
import json

from ringscan import discogs_api, match, session


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def fake_opener(routes, log):
    def op(req, timeout=30):
        log.append((req.get_method(), req.full_url, dict(req.header_items())))
        for key, val in routes.items():
            if key in req.full_url:
                return FakeResp(json.dumps(val).encode())
        raise AssertionError("onverwachte url " + req.full_url)
    return op


RELEASE = {"id": 42, "title": "From Every Stage", "artists": [{"name": "Joan Baez"}],
           "labels": [{"name": "A&M", "catno": "394 506-2"}],
           "identifiers": [{"type": "Matrix / Runout", "value": "827 709-2 01"},
                           {"type": "Mould SID Code", "value": "IFPI 0164"}]}


def test_client_account_and_collection():
    log = []
    routes = {"/oauth/identity": {"username": "bas"},
              "/collection/folders/5/releases/42": {"instance_id": 1},
              "/collection/folders": {"folders": [{"id": 0, "name": "All"}, {"id": 1, "name": "Uncategorized"},
                                                  {"id": 5, "name": "Folk"}]},
              "/collection/releases/42": {"releases": [{"folder_id": 1}]}}
    c = discogs_api.Client("tok", opener=fake_opener(routes, log), pause=0)
    assert c.identity() == "bas"
    assert [f["name"] for f in c.folders()] == ["Uncategorized", "Folk"]
    assert c.in_collection(42) == [1]
    c.add(5, 42)
    assert log[-1][0] == "POST" and log[-1][1].endswith("/users/bas/collection/folders/5/releases/42")
    assert all(h.get("Authorization") == "Discogs token=tok" for _, _, h in log)


def test_online_search_and_judge():
    log = []
    routes = {"/database/search": {"results": [{"id": 42}]}, "/releases/42": RELEASE}
    c = discogs_api.Client("tok", opener=fake_opener(routes, log), pause=0)
    lines = [match.RingLine("827 709-2 01", True, [], "Matrix / Runout", True),
             match.RingLine("IFPI 0164", True, [], "Mould SID Code", True)]
    res = discogs_api.online_search(c, lines)
    assert res.candidates and res.candidates[0].rel["id"] == 42
    assert all(r.outcome in ("gelijk", "bijna") for r in res.candidates[0].results)


def test_set_mark_renames_safely(tmp_path):
    d = tmp_path / "2026-12-20 1553 joan baez"
    d.mkdir()
    (d / "scan-1.png").write_bytes(b"x")
    a = session.set_mark(d, "[geen discogs]")
    assert a.name == "2026-12-20 1553 joan baez [geen discogs]" and (a / "scan-1.png").exists()
    b = session.set_mark(a, "[meerdere discogs]")
    assert b.name == "2026-12-20 1553 joan baez [meerdere discogs]"
    c = session.set_mark(b, None)
    assert c.name == "2026-12-20 1553 joan baez" and (c / "scan-1.png").read_bytes() == b"x"
    (tmp_path / "2026-12-20 1553 joan baez [geen discogs]").mkdir()
    assert session.set_mark(c, "[geen discogs]") == c  # doel bestaat al: niets overschrijven


def test_discogs_url_survives_close_and_reopen(tmp_path):
    d = session.new(tmp_path, "test")
    session.set_discogs(d, "https://www.discogs.com/release/42")
    session.close(d)
    session.reopen(d)
    assert session.discogs_url(d) == "https://www.discogs.com/release/42"
    assert session.read(d)["discogs_release_id"] == 42
    assert (d / "discogs-release.txt").read_text().strip().endswith("/42")
