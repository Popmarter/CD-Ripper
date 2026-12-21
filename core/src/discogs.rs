//! Discogs-API met persoonlijk token: gebruikersnaam, de uitgaven in een
//! collectiemap en de volledige gegevens (tracklist met speelduren) per
//! uitgave.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{Duration, Instant};

const API: &str = "https://api.discogs.com";
const AGENT: &str = concat!("CD-Ripper/", env!("CARGO_PKG_VERSION"), " +https://github.com/Popmarter/CD-Ripper");

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct Track {
    pub position: String,
    pub title: String,
    pub duration: String,
    /// Leeg als de track geen eigen artiest heeft.
    #[serde(default)]
    pub artist: String,
}

/// De gegevens van één uitgave die de app nodig heeft.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct Release {
    pub id: u64,
    pub artist: String,
    pub title: String,
    pub year: u32,
    pub country: String,
    pub label: String,
    pub catno: String,
    pub formats: Vec<String>,
    /// Barcodes van de uitgave (alleen cijfers).
    #[serde(default)]
    pub barcodes: Vec<String>,
    pub tracks: Vec<Track>,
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
                    let qty = str_of(&f["qty"]);
                    let name = str_of(&f["name"]);
                    if qty.is_empty() || qty == "1" { name } else { format!("{qty}× {name}") }
                })
                .collect()
        })
        .unwrap_or_default();
    let label = &v["labels"][0];
    Release {
        id: v["id"].as_u64().unwrap_or(0),
        artist: join_artists(&v["artists"]),
        title: str_of(&v["title"]),
        year: v["year"].as_u64().unwrap_or(0) as u32,
        country: str_of(&v["country"]),
        label: clean_artist(&str_of(&label["name"])),
        catno: str_of(&label["catno"]),
        formats,
        barcodes: v["identifiers"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter(|i| i["type"] == "Barcode")
                    .map(|i| str_of(&i["value"]).chars().filter(char::is_ascii_digit).collect::<String>())
                    .filter(|b| b.len() >= 8)
                    .collect()
            })
            .unwrap_or_default(),
        tracks: v["tracklist"]
            .as_array()
            .map(|a| {
                let mut out = Vec::new();
                for t in a {
                    let kind = t["type_"].as_str().unwrap_or("track");
                    if kind == "track" {
                        out.push(track_of(t));
                    } else if kind == "index" {
                        // Indextrack met subtracks: de subtracks staan samen op één cd-track.
                        let subs = t["sub_tracks"].as_array().cloned().unwrap_or_default();
                        if !str_of(&t["position"]).is_empty() || subs.is_empty() {
                            out.push(track_of(t));
                        } else {
                            out.extend(subs.iter().map(track_of));
                        }
                    }
                }
                out
            })
            .unwrap_or_default(),
    }
}

fn track_of(t: &Value) -> Track {
    Track {
        position: str_of(&t["position"]),
        title: str_of(&t["title"]),
        duration: str_of(&t["duration"]),
        artist: join_artists(&t["artists"]),
    }
}

/// Release-ID's in een collectiemap uit één pagina van het antwoord.
pub fn parse_collection_page(v: &Value) -> (Vec<u64>, u64) {
    let ids = v["releases"]
        .as_array()
        .map(|a| a.iter().filter_map(|r| r["id"].as_u64()).collect())
        .unwrap_or_default();
    (ids, v["pagination"]["pages"].as_u64().unwrap_or(1))
}

pub struct Client {
    token: String,
    agent: ureq::Agent,
    last: std::cell::Cell<Option<Instant>>,
}

impl Client {
    pub fn new(token: &str) -> Self {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(30)).user_agent(AGENT).build();
        Self { token: token.trim().to_string(), agent, last: std::cell::Cell::new(None) }
    }

    fn get(&self, path: &str) -> anyhow::Result<Value> {
        let url = format!("{API}{path}");
        for attempt in 0..5 {
            // Discogs staat 60 verzoeken per minuut toe: houd ruim 1 s afstand.
            if let Some(t) = self.last.get() {
                let wait = Duration::from_millis(1100).saturating_sub(t.elapsed());
                std::thread::sleep(wait);
            }
            self.last.set(Some(Instant::now()));
            let resp = self.agent.get(&url).set("Authorization", &format!("Discogs token={}", self.token)).call();
            match resp {
                Ok(r) => return Ok(serde_json::from_str(&r.into_string()?)?),
                Err(ureq::Error::Status(429, _)) if attempt < 4 => std::thread::sleep(Duration::from_secs(15)),
                Err(ureq::Error::Status(401, _)) => anyhow::bail!("Discogs weigert het token (controleer het in Instellingen)"),
                Err(ureq::Error::Status(404, _)) => anyhow::bail!("niet gevonden op Discogs ({path})"),
                Err(e) => anyhow::bail!("Discogs: {e}"),
            }
        }
        anyhow::bail!("Discogs: te veel verzoeken, probeer het zo opnieuw")
    }

    /// Gebruikersnaam bij het token.
    pub fn username(&self) -> anyhow::Result<String> {
        let v = self.get("/oauth/identity")?;
        v["username"].as_str().map(String::from).ok_or_else(|| anyhow::anyhow!("geen gebruikersnaam van Discogs"))
    }

    /// Alle release-ID's in een collectiemap.
    pub fn folder_releases(&self, user: &str, folder: u64) -> anyhow::Result<Vec<u64>> {
        let mut out = Vec::new();
        for page in 1..=200 {
            let v = self.get(&format!("/users/{user}/collection/folders/{folder}/releases?per_page=100&page={page}"))?;
            let (ids, pages) = parse_collection_page(&v);
            for id in ids {
                if !out.contains(&id) {
                    out.push(id);
                }
            }
            if page >= pages {
                break;
            }
        }
        Ok(out)
    }

    pub fn release(&self, id: u64) -> anyhow::Result<Release> {
        Ok(parse_release(&self.get(&format!("/releases/{id}"))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_with_index_track() {
        let v: Value = serde_json::from_str(
            r#"{"id":864054,"title":"Sick & Tired","year":1995,"country":"Europe",
            "artists":[{"name":"The Cardigans","anv":"","join":""}],
            "labels":[{"name":"Stockholm Records","catno":"577 825-2"}],
            "formats":[{"name":"CD","qty":"1"}],
            "identifiers":[{"type":"Barcode","value":"7 31457 78252 2"},{"type":"Matrix / Runout","value":"DADC"}],
            "tracklist":[
              {"position":"1","type_":"track","title":"Sick & Tired","duration":"3:26"},
              {"position":"","type_":"heading","title":"Bonus"},
              {"position":"","type_":"index","title":"Medley","sub_tracks":[
                 {"position":"2","type_":"track","title":"A","duration":"3:14"},
                 {"position":"3","type_":"track","title":"B","duration":"4:04"}]},
              {"position":"4","type_":"track","title":"Pikebubbles","duration":"2:51",
               "artists":[{"name":"Nina Persson (2)","anv":"","join":""}]}]}"#,
        )
        .unwrap();
        let r = parse_release(&v);
        assert_eq!(r.artist, "The Cardigans");
        assert_eq!(r.catno, "577 825-2");
        assert_eq!(r.tracks.len(), 4);
        assert_eq!(r.barcodes, vec!["731457782522"]);
        assert_eq!(r.tracks[1].title, "A");
        assert_eq!(r.tracks[3].artist, "Nina Persson");
    }

    #[test]
    fn collection_page() {
        let v: Value =
            serde_json::from_str(r#"{"pagination":{"pages":3},"releases":[{"id":1},{"id":864054}]}"#).unwrap();
        assert_eq!(parse_collection_page(&v), (vec![1, 864054], 3));
    }
}
