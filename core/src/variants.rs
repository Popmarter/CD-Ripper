//! Alle cd-varianten van een album verzamelen en filteren met gegevens die
//! de gebruiker van zijn eigen exemplaar invult.

use crate::discogs::{Client, Release, Version};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
pub struct Candidate {
    pub version: Version,
    /// Volledige gegevens, zodra opgehaald.
    pub detail: Option<Release>,
    /// Waarom deze variant extra waarschijnlijk is ("MusicBrainz",
    /// "barcode van de cd"), of leeg.
    pub hint: String,
}

/// Velden waarmee de gebruiker filtert. Lege velden tellen niet mee.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Filter {
    pub barcode: String,
    pub catno: String,
    pub matrix: String,
    pub country: String,
    pub year: String,
    pub label: String,
}

impl Filter {
    /// Filtert op velden die alleen in de volledige gegevens staan.
    pub fn needs_detail(&self) -> bool {
        !self.barcode.trim().is_empty() || !self.matrix.trim().is_empty()
    }
}

/// Alleen letters en cijfers, kleine letters.
pub fn norm(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Spaties en leestekens tellen niet mee. Een deel is genoeg: "463390"
/// vindt "EPC 463390 2". Meerdere woorden ("DADC 463390") vinden ook
/// "DADC AUSTRIA 463390-2 01": elk woord moet er dan in staan.
fn contains(hay: &str, needle: &str) -> bool {
    let n = norm(needle);
    if n.is_empty() {
        return true;
    }
    let h = norm(hay);
    h.contains(&n) || needle.split_whitespace().map(norm).filter(|w| !w.is_empty()).all(|w| h.contains(&w))
}

/// `Some(true/false)` als het te beslissen is, `None` als de volledige
/// gegevens nog nodig zijn.
pub fn matches(c: &Candidate, f: &Filter) -> Option<bool> {
    let v = &c.version;
    let catnos = match &c.detail {
        Some(d) => d.labels.iter().map(|l| l.1.clone()).collect::<Vec<_>>().join(" | "),
        None => v.catno.clone(),
    };
    let labels = match &c.detail {
        Some(d) => d.labels.iter().map(|l| l.0.clone()).collect::<Vec<_>>().join(" | "),
        None => v.label.clone(),
    };
    let summary_ok = contains(&catnos, &f.catno)
        && contains(&labels, &f.label)
        && contains(&v.country, &f.country)
        && (f.year.trim().is_empty() || v.released.starts_with(f.year.trim()));
    if !summary_ok {
        return Some(false);
    }
    if !f.needs_detail() {
        return Some(true);
    }
    let d = c.detail.as_ref()?;
    let barcode_ok = f.barcode.trim().is_empty()
        || d.identifiers
            .iter()
            .filter(|i| i.kind == "Barcode")
            .any(|i| contains(&i.value, &f.barcode) || contains(&f.barcode, &i.value) && norm(&i.value).len() >= 8);
    let matrix_ok = f.matrix.trim().is_empty()
        || {
            let all: Vec<&str> =
                d.identifiers.iter().filter(|i| i.kind.starts_with("Matrix")).map(|i| i.value.as_str()).collect();
            all.iter().any(|v| contains(v, &f.matrix)) || contains(&all.join(" "), &f.matrix)
        };
    Some(barcode_ok && matrix_ok)
}

/// De verzamelde varianten en de masters (albums) waar ze bij horen.
#[derive(Debug, Clone, Default)]
pub struct Search {
    pub candidates: Vec<Candidate>,
    pub masters: Vec<u64>,
}

impl Search {
    /// Voegt alle cd-versies van een master toe.
    pub fn add_master(&mut self, client: &Client, master_id: u64) -> anyhow::Result<()> {
        if master_id == 0 || self.masters.contains(&master_id) {
            return Ok(());
        }
        self.masters.push(master_id);
        for v in client.master_cd_versions(master_id)? {
            if !self.candidates.iter().any(|c| c.version.id == v.id) {
                self.candidates.push(Candidate { version: v, detail: None, hint: String::new() });
            }
        }
        Ok(())
    }

    /// Voegt een uitgave toe die bij deze cd hoort (plus alle cd-versies
    /// van zijn master) en markeert hem met `hint`.
    pub fn add_seed(&mut self, client: &Client, id: u64, hint: &str) -> anyhow::Result<()> {
        if let Some(c) = self.candidates.iter_mut().find(|c| c.version.id == id && c.detail.is_some()) {
            if c.hint.is_empty() {
                c.hint = hint.to_string();
            }
            return Ok(());
        }
        let rel = client.release(id)?;
        self.add_master(client, rel.master_id)?;
        match self.candidates.iter_mut().find(|c| c.version.id == id) {
            Some(c) => {
                if c.hint.is_empty() {
                    c.hint = hint.to_string();
                }
                c.detail = Some(rel);
            }
            None if rel.is_cd() => {
                self.candidates.push(Candidate { version: summary(&rel), detail: Some(rel), hint: hint.to_string() })
            }
            None => {}
        }
        Ok(())
    }

    pub fn sort(&mut self) {
        sort(&mut self.candidates);
    }
}

/// Versie-samenvatting uit volledige gegevens.
pub fn summary(r: &Release) -> Version {
    Version {
        id: r.id,
        title: r.title.clone(),
        label: r.label(),
        catno: r.catno(),
        country: r.country.clone(),
        released: if r.released.is_empty() { r.year.to_string() } else { r.released.clone() },
        format: r.formats.join(" + "),
    }
}

/// Waarschijnlijke varianten eerst, daarna op jaar en land.
pub fn sort(c: &mut [Candidate]) {
    c.sort_by(|a, b| {
        b.hint
            .is_empty()
            .cmp(&a.hint.is_empty())
            .reverse()
            .then(a.version.released.cmp(&b.version.released))
            .then(a.version.country.cmp(&b.version.country))
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn loose_text() {
        assert!(super::contains("DADC AUSTRIA 463390-2 01", "dadc 463390"));
        assert!(super::contains("DADC AUSTRIA 463390-2 01", "4633902"));
        assert!(super::contains("EPC 463390 2", "EPC4633902"));
        assert!(super::contains("5 099746 339029", "5099746339029"));
        assert!(super::contains("8712686022819", "8 712686 022819"));
        assert!(!super::contains("DADC AUSTRIA 463390-2 01", "sony 463390"));
    }
    use super::*;
    use crate::discogs::Identifier;

    fn cand(id: u64, catno: &str, country: &str, released: &str) -> Candidate {
        Candidate {
            version: Version {
                id,
                catno: catno.into(),
                country: country.into(),
                released: released.into(),
                label: "Epic".into(),
                ..Default::default()
            },
            detail: None,
            hint: String::new(),
        }
    }

    #[test]
    fn summary_filters() {
        let c = cand(1, "EPC 463390 2", "Europe", "1989");
        let f = Filter { catno: "463390".into(), ..Default::default() };
        assert_eq!(matches(&c, &f), Some(true));
        let f = Filter { catno: "epc4633902".into(), country: "eur".into(), year: "1989".into(), ..Default::default() };
        assert_eq!(matches(&c, &f), Some(true));
        let f = Filter { country: "Germany".into(), ..Default::default() };
        assert_eq!(matches(&c, &f), Some(false));
    }

    #[test]
    fn detail_filters() {
        let mut c = cand(1, "X", "Europe", "1989");
        let f = Filter { barcode: "5 099746 339029".into(), ..Default::default() };
        assert_eq!(matches(&c, &f), None);
        c.detail = Some(Release {
            identifiers: vec![
                Identifier { kind: "Barcode".into(), value: "5099746339029".into(), description: String::new() },
                Identifier { kind: "Matrix / Runout".into(), value: "DADC AUSTRIA 463390-2 01".into(), description: String::new() },
            ],
            ..Default::default()
        });
        assert_eq!(matches(&c, &f), Some(true));
        let f = Filter { matrix: "dadc austria".into(), ..Default::default() };
        assert_eq!(matches(&c, &f), Some(true));
        let f = Filter { matrix: "sonopress".into(), ..Default::default() };
        assert_eq!(matches(&c, &f), Some(false));
    }

    #[test]
    fn hinted_first() {
        let mut v = vec![cand(1, "", "US", "1985"), cand(2, "", "Europe", "1990"), cand(3, "", "UK", "1980")];
        v[1].hint = "MusicBrainz".into();
        sort(&mut v);
        assert_eq!(v.iter().map(|c| c.version.id).collect::<Vec<_>>(), vec![2, 3, 1]);
    }
}
