//! Discogs-API (met persoonlijk token): uitgaven, cd-versies van een
//! master, zoeken, en de collectie (mappen, toevoegen, verplaatsen).

use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const API: &str = "https://api.discogs.com";
const AGENT: &str = concat!("CD-Ripper/", env!("CARGO_PKG_VERSION"), " +https://github.com/Popmarter/CD-Ripper");

pub struct Client {
    token: String,
    agent: ureq::Agent,
}

/// Samenvatting van een versie (uit de lijst met versies van een master).
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
pub struct Version {
    pub id: u64,
    pub title: String,
    pub label: String,
    pub catno: String,
    pub country: String,
    pub released: String,
    pub format: String,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
pub struct Track {
    pub position: String,
    pub title: String,
    pub duration: String,
    /// Leeg als de track geen eigen artiest heeft.
    pub artist: String,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
pub struct Identifier {
    pub kind: String,
    pub value: String,
    pub description: String,
}

/// Volledige gegevens van één uitgave.
#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
pub struct Release {
    pub id: u64,
    pub master_id: u64,
    pub artist: String,
    pub title: String,
    pub year: u32,
    pub released: String,
    pub country: String,
    pub labels: Vec<(String, String)>,
    pub formats: Vec<String>,
    pub identifiers: Vec<Identifier>,
    pub tracks: Vec<Track>,
    pub genres: Vec<String>,
    pub styles: Vec<String>,
    pub cover_url: Option<String>,
    pub thumb: Option<String>,
}

impl Release {
    pub fn barcodes(&self) -> Vec<String> {
        self.identifiers.iter().filter(|i| i.kind == "Barcode").map(|i| i.value.clone()).collect()
    }
    pub fn catno(&self) -> String {
        self.labels.first().map(|l| l.1.clone()).unwrap_or_default()
    }
    pub fn label(&self) -> String {
        self.labels.first().map(|l| l.0.clone()).unwrap_or_default()
    }
    /// `true` als het (deels) een cd is.
    pub fn is_cd(&self) -> bool {
        self.formats.iter().any(|f| is_cd_format(f))
    }
}

/// CD, CDr, hybride SACD e.d. (geen dvd/vinyl).
pub fn is_cd_format(f: &str) -> bool {
    let f = f.to_ascii_lowercase();
    f.split([',', ' ', '+', '×']).any(|w| matches!(w.trim(), "cd" | "cdr" | "hdcd" | "sacd" | "shm-cd" | "blu-spec" | "cd-r"))
        || f.contains("hybrid")
}

/// Haalt "(2)" e.d. van Discogs-artiestnamen af.
pub fn clean_artist(name: &str) -> String {
    let n = name.trim();
    if let Some(p) = n.rfind(" (") {
        if n.ends_with(')') && n[p + 2..n.len() - 1].chars().all(|c| c.is_ascii_digit()) {
            return n[..p].to_string();
        }
    }
    n.to_string()
}

/// Artiesten zoals Discogs ze toont: naam (of ANV) + join-tekst.
pub fn join_artists(v: &Value) -> String {
    let Some(list) = v.as_array() else { return String::new() };
    let mut s = String::new();
    for a in list {
        let anv = a["anv"].as_str().unwrap_or("");
        let name = if anv.is_empty() { a["name"].as_str().unwrap_or("") } else { anv };
        s.push_str(&clean_artist(name));
        let join = a["join"].as_str().unwrap_or("").trim();
        if !join.is_empty() {
            if join == "," {
                s.push_str(", ");
            } else {
                s.push_str(&format!(" {join} "));
            }
        }
    }
    s.trim().to_string()
}

fn str_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

pub fn parse_release(v: &Value) -> Release {
    let formats = v["formats"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|f| {
                    let mut parts = vec![str_of(&f["name"])];
                    if let Some(d) = f["descriptions"].as_array() {
                        parts.extend(d.iter().map(str_of));
                    }
                    let mut s = parts.join(", ");
                    let qty = str_of(&f["qty"]);
                    if !qty.is_empty() && qty != "1" {
                        s = format!("{qty}× {s}");
                    }
                    if let Some(t) = f["text"].as_str().filter(|t| !t.is_empty()) {
                        s.push_str(&format!(" ({t})"));
                    }
                    s
                })
                .collect()
        })
        .unwrap_or_default();
    let list = |key: &str| -> Vec<String> {
        v[key].as_array().map(|a| a.iter().map(str_of).collect()).unwrap_or_default()
    };
    let images = v["images"].as_array().cloned().unwrap_or_default();
    let cover = images
        .iter()
        .find(|i| i["type"] == "primary")
        .or_else(|| images.first())
        .and_then(|i| i["uri"].as_str())
        .filter(|u| !u.is_empty())
        .map(String::from);
    Release {
        id: v["id"].as_u64().unwrap_or(0),
        master_id: v["master_id"].as_u64().unwrap_or(0),
        artist: join_artists(&v["artists"]),
        title: str_of(&v["title"]),
        year: v["year"].as_u64().unwrap_or(0) as u32,
        released: str_of(&v["released"]),
        country: str_of(&v["country"]),
        labels: v["labels"]
            .as_array()
            .map(|a| a.iter().map(|l| (clean_artist(&str_of(&l["name"])), str_of(&l["catno"]))).collect())
            .unwrap_or_default(),
        formats,
        identifiers: v["identifiers"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|i| Identifier {
                        kind: str_of(&i["type"]),
                        value: str_of(&i["value"]),
                        description: str_of(&i["description"]),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        tracks: v["tracklist"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter(|t| t["type_"].as_str().unwrap_or("track") == "track")
                    .map(|t| Track {
                        position: str_of(&t["position"]),
                        title: str_of(&t["title"]),
                        duration: str_of(&t["duration"]),
                        artist: join_artists(&t["artists"]),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        genres: list("genres"),
        styles: list("styles"),
        cover_url: cover,
        thumb: v["thumb"].as_str().filter(|s| !s.is_empty()).map(String::from),
    }
}

pub fn parse_versions(v: &Value) -> Vec<Version> {
    v["versions"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|x| Version {
                    id: x["id"].as_u64().unwrap_or(0),
                    title: str_of(&x["title"]),
                    label: clean_artist(&str_of(&x["label"])),
                    catno: str_of(&x["catno"]),
                    country: str_of(&x["country"]),
                    released: str_of(&x["released"]),
                    format: str_of(&x["format"]),
                })
                .filter(|x| x.id != 0)
                .collect()
        })
        .unwrap_or_default()
}

/// Een map in de Discogs-collectie.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Folder {
    pub id: u64,
    pub name: String,
    pub count: u64,
}

impl Client {
    pub fn new(token: &str) -> Self {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(30)).user_agent(AGENT).build();
        Self { token: token.trim().to_string(), agent }
    }

    fn auth(&self) -> String {
        format!("Discogs token={}", self.token)
    }

    fn request(&self, method: &str, path: &str, body: Option<Value>) -> anyhow::Result<Value> {
        let url = if path.starts_with("http") { path.to_string() } else { format!("{API}{path}") };
        for attempt in 0..4 {
            let req = self.agent.request(method, &url).set("Authorization", &self.auth());
            let resp = match &body {
                Some(b) => req.send_json(b.clone()),
                None if method == "POST" => req.send_string(""),
                None => req.call(),
            };
            match resp {
                Ok(r) => {
                    let text = r.into_string()?;
                    return Ok(if text.trim().is_empty() { Value::Null } else { serde_json::from_str(&text)? });
                }
                // Te veel verzoeken: even wachten (Discogs staat 60 per minuut toe).
                Err(ureq::Error::Status(429, _)) if attempt < 3 => std::thread::sleep(Duration::from_secs(10)),
                Err(ureq::Error::Status(401, _)) => anyhow::bail!("Discogs weigert het token (controleer het in Instellingen)"),
                Err(ureq::Error::Status(404, _)) => anyhow::bail!("niet gevonden op Discogs ({path})"),
                Err(e) => anyhow::bail!("Discogs: {e}"),
            }
        }
        anyhow::bail!("Discogs: te veel verzoeken, probeer het zo opnieuw")
    }

    /// Ruwe GET op de API (pad als "/releases/1" of met zoekvraag).
    pub fn get(&self, path: &str) -> anyhow::Result<Value> {
        self.request("GET", path, None)
    }

    pub fn release(&self, id: u64) -> anyhow::Result<Release> {
        Ok(parse_release(&self.get(&format!("/releases/{id}"))?))
    }

    /// Hoofduitgave en jaar van een master.
    pub fn master(&self, master_id: u64) -> anyhow::Result<(u64, u32)> {
        let v = self.get(&format!("/masters/{master_id}"))?;
        Ok((v["main_release"].as_u64().unwrap_or(0), v["year"].as_u64().unwrap_or(0) as u32))
    }

    /// Alle cd-versies van een master (alle pagina's).
    pub fn master_cd_versions(&self, master_id: u64) -> anyhow::Result<Vec<Version>> {
        let mut out = Vec::new();
        for page in 1..=20 {
            let v = self.get(&format!("/masters/{master_id}/versions?per_page=100&page={page}"))?;
            out.extend(parse_versions(&v).into_iter().filter(|x| is_cd_format(&x.format)));
            let pages = v["pagination"]["pages"].as_u64().unwrap_or(1);
            if page >= pages as usize {
                break;
            }
        }
        Ok(out)
    }

    /// Zoekt uitgaven; geeft (release-id, master-id).
    pub fn search(&self, params: &[(&str, &str)]) -> anyhow::Result<Vec<(u64, u64)>> {
        let mut q = String::from("/database/search?type=release&format=CD&per_page=100");
        for (k, v) in params {
            q.push_str(&format!("&{k}={}", urlencode(v)));
        }
        let v = self.get(&q)?;
        Ok(v["results"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|r| (r["id"].as_u64().unwrap_or(0), r["master_id"].as_u64().unwrap_or(0)))
                    .filter(|r| r.0 != 0)
                    .collect()
            })
            .unwrap_or_default())
    }

    pub fn username(&self) -> anyhow::Result<String> {
        let v = self.get("/oauth/identity")?;
        v["username"].as_str().map(String::from).ok_or_else(|| anyhow::anyhow!("geen gebruikersnaam van Discogs"))
    }

    pub fn folders(&self, user: &str) -> anyhow::Result<Vec<Folder>> {
        let v = self.get(&format!("/users/{}/collection/folders", urlencode(user)))?;
        Ok(v["folders"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|f| Folder {
                        id: f["id"].as_u64().unwrap_or(0),
                        name: str_of(&f["name"]),
                        count: f["count"].as_u64().unwrap_or(0),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Exemplaren van een uitgave in de collectie: (map-id, instance-id).
    pub fn instances(&self, user: &str, release: u64) -> anyhow::Result<Vec<(u64, u64)>> {
        let v = self.get(&format!("/users/{}/collection/releases/{release}", urlencode(user)))?;
        Ok(v["releases"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|r| (r["folder_id"].as_u64().unwrap_or(0), r["instance_id"].as_u64().unwrap_or(0)))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Zet de uitgave in `folder`. Staat hij al in de collectie, dan wordt
    /// dat exemplaar verplaatst in plaats van een tweede toegevoegd.
    /// Geeft een korte omschrijving van wat er gebeurd is.
    pub fn put_in_folder(&self, user: &str, folder: u64, release: u64) -> anyhow::Result<String> {
        let u = urlencode(user);
        let existing = self.instances(user, release).unwrap_or_default();
        if existing.iter().any(|(f, _)| *f == folder) {
            return Ok("stond al in deze map".into());
        }
        if let Some((from, instance)) = existing.first() {
            self.request(
                "POST",
                &format!("/users/{u}/collection/folders/{from}/releases/{release}/instances/{instance}"),
                Some(serde_json::json!({ "folder_id": folder })),
            )?;
            return Ok("verplaatst naar deze map".into());
        }
        self.request("POST", &format!("/users/{u}/collection/folders/{folder}/releases/{release}"), None)?;
        Ok("toegevoegd".into())
    }

    /// Downloadt een afbeelding (hoes).
    pub fn image(&self, url: &str) -> anyhow::Result<Vec<u8>> {
        let r = self.agent.get(url).set("Authorization", &self.auth()).call()?;
        let mut data = Vec::new();
        std::io::Read::read_to_end(&mut r.into_reader().take(20 << 20), &mut data)?;
        Ok(data)
    }
}

use std::io::Read as _;

pub fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_release() {
        let v: Value = serde_json::from_str(
            r#"{"id": 3955589, "master_id": 99, "title": "Live In Europe", "year": 1989, "country": "Europe",
            "artists": [{"name": "Joan Baez", "anv": "", "join": ""}],
            "labels": [{"name": "Epic", "catno": "EPC 463390 2"}],
            "formats": [{"name": "CD", "qty": "1", "descriptions": ["Album"]}],
            "identifiers": [{"type": "Barcode", "value": "5 099746 339029"}, {"type": "Matrix / Runout", "value": "463390 2 01", "description": "Variant 1"}],
            "tracklist": [{"position": "", "type_": "heading", "title": "Side"}, {"position": "1", "type_": "track", "title": "Song", "duration": "3:20",
              "artists": [{"name": "Foo (2)", "anv": "", "join": "&"}, {"name": "Bar", "anv": "B.", "join": ""}]}],
            "images": [{"type": "secondary", "uri": "s"}, {"type": "primary", "uri": "p"}]}"#,
        )
        .unwrap();
        let r = parse_release(&v);
        assert_eq!(r.artist, "Joan Baez");
        assert_eq!(r.catno(), "EPC 463390 2");
        assert_eq!(r.tracks.len(), 1);
        assert_eq!(r.tracks[0].artist, "Foo & B.");
        assert_eq!(r.barcodes(), vec!["5 099746 339029"]);
        assert_eq!(r.cover_url.as_deref(), Some("p"));
        assert!(r.is_cd());
        assert_eq!(r.formats, vec!["CD, Album"]);
    }

    #[test]
    fn cd_formats() {
        assert!(is_cd_format("CD, Album"));
        assert!(is_cd_format("2×CD, Comp"));
        assert!(is_cd_format("CDr"));
        assert!(is_cd_format("SACD, Hybrid"));
        assert!(!is_cd_format("Vinyl, LP"));
        assert!(!is_cd_format("Cassette"));
        assert!(!is_cd_format("DVD"));
    }

    #[test]
    fn artist_cleanup() {
        assert_eq!(clean_artist("Prince (2)"), "Prince");
        assert_eq!(clean_artist("Earth, Wind & Fire"), "Earth, Wind & Fire");
        assert_eq!(clean_artist("Band (UK)"), "Band (UK)");
    }
}
