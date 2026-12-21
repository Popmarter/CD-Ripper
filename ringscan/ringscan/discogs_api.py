"""Discogs online (api.discogs.com) met een persoonlijk token uit Instellingen.

- wie ben ik (gebruikersnaam), collectiemappen ophalen;
- uitgaven zoeken op ringcodes en ophalen (om ze met dezelfde regels als de dump te vergelijken);
- een uitgave aan een collectiemap toevoegen, en kijken of hij er al in staat.

Alleen de standaardbibliotheek. Discogs staat 60 verzoeken per minuut toe; we wachten daarom
tussen verzoeken en bij een 429 even langer."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request

from . import __version__

API = "https://api.discogs.com"
UA = f"CD-Matrix-Scanner/{__version__}"


class DiscogsError(RuntimeError):
    pass


class Client:
    def __init__(self, token: str, opener=None, pause: float = 1.05):
        self.token = (token or "").strip()
        self.open = opener or urllib.request.urlopen
        self.pause = pause
        self._last = 0.0
        self.username = ""

    def _req(self, method: str, path: str, params: dict | None = None, body: dict | None = None):
        if not self.token:
            raise DiscogsError("Geen Discogs-token. Vul het in bij ⚙ Instellingen.")
        url = API + path + ("?" + urllib.parse.urlencode(params) if params else "")
        data = json.dumps(body).encode() if body is not None else (b"" if method == "POST" else None)
        for attempt in range(3):
            wait = self._last + self.pause - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            req = urllib.request.Request(url, data=data, method=method, headers={
                "Authorization": f"Discogs token={self.token}", "User-Agent": UA,
                "Accept": "application/vnd.discogs.v2.discogs+json",
                **({"Content-Type": "application/json"} if body is not None else {})})
            self._last = time.monotonic()
            try:
                with self.open(req, timeout=30) as r:
                    raw = r.read()
                return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as e:
                if e.code == 429 and attempt < 2:
                    time.sleep(10)
                    continue
                if e.code == 401:
                    raise DiscogsError("Discogs weigert het token (401). Kijk het token na bij ⚙ Instellingen.") from e
                if e.code == 404:
                    raise DiscogsError("Niet gevonden op Discogs (404).") from e
                raise DiscogsError(f"Discogs gaf fout {e.code}.") from e
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                raise DiscogsError(f"Discogs is niet bereikbaar: {e}") from e
        raise DiscogsError("Discogs: te veel verzoeken, probeer het zo nog eens.")

    # ---- account en collectie
    def identity(self) -> str:
        self.username = self._req("GET", "/oauth/identity").get("username", "")
        if not self.username:
            raise DiscogsError("Discogs gaf geen gebruikersnaam terug.")
        return self.username

    def _user(self) -> str:
        return urllib.parse.quote(self.username or self.identity())

    def folders(self) -> list[dict]:
        """[{id, name, count}], zonder map 0 ('All'): daar kun je niets aan toevoegen."""
        d = self._req("GET", f"/users/{self._user()}/collection/folders")
        return [{"id": f["id"], "name": f["name"], "count": f.get("count", 0)}
                for f in d.get("folders", []) if f.get("id") != 0]

    def in_collection(self, release_id: int) -> list[int]:
        """Mappen waarin deze uitgave al staat (leeg = nog niet in je collectie)."""
        d = self._req("GET", f"/users/{self._user()}/collection/releases/{int(release_id)}")
        return [r.get("folder_id") for r in d.get("releases", [])]

    def add(self, folder_id: int, release_id: int) -> dict:
        return self._req("POST", f"/users/{self._user()}/collection/folders/{int(folder_id)}/releases/{int(release_id)}")

    # ---- zoeken
    def search_ids(self, query: str, limit: int = 10) -> list[int]:
        d = self._req("GET", "/database/search", {"q": query, "type": "release", "format": "CD",
                                                  "per_page": limit, "page": 1})
        return [r["id"] for r in d.get("results", []) if r.get("id")]

    def release(self, release_id: int) -> dict:
        return as_dump(self._req("GET", f"/releases/{int(release_id)}"))


def as_dump(r: dict) -> dict:
    """Uitgave van de API in dezelfde vorm als een regel uit cd_releases.jsonl."""
    return {
        "id": r.get("id"), "master_id": r.get("master_id") or 0, "title": r.get("title", ""),
        "artists": [a.get("name", "") for a in r.get("artists") or []],
        "country": r.get("country") or "", "released": r.get("released") or "",
        "labels": [{"name": l.get("name", ""), "catno": l.get("catno", "")} for l in r.get("labels") or []],
        "formats": [{"name": f.get("name", ""), "qty": f.get("qty", ""), "text": f.get("text", ""),
                     "descriptions": f.get("descriptions") or []} for f in r.get("formats") or []],
        "notes": r.get("notes") or "",
        "companies": [{"name": c.get("name", ""), "entity_type_name": c.get("entity_type_name", "")}
                      for c in r.get("companies") or []],
        "identifiers": [{"type": i.get("type", ""), "value": i.get("value", ""), "description": i.get("description") or ""}
                        for i in r.get("identifiers") or []],
    }


def online_search(client: Client, lines, progress=None, max_releases: int = 15):
    """Zoekt met de codes (matrix eerst) en vergelijkt de gevonden uitgaven met de ring."""
    from . import match
    progress = progress or (lambda m, f: None)
    order = sorted(lines, key=lambda ln: (0 if ln.kind == "Matrix / Runout" else 1, -len(ln.text)))
    ids: list[int] = []
    for k, ln in enumerate([ln for ln in order if any(c.isdigit() for c in ln.text)][:3]):
        progress(f"Online zoeken op {ln.text}", 0.05 + 0.1 * k)
        for i in client.search_ids(ln.text):
            if i not in ids:
                ids.append(i)
        if len(ids) >= max_releases:
            break
    rels = []
    for k, i in enumerate(ids[:max_releases]):
        progress(f"Uitgave {k + 1} van {min(len(ids), max_releases)} ophalen", 0.35 + 0.6 * k / max(1, len(ids)))
        rels.append(client.release(i))
    return match.judge_releases(rels, lines)
