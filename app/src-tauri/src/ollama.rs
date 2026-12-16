//! Codes lokaal lezen met Ollama (gratis, op de eigen pc): een visiemodel
//! zoals Qwen2.5-VL leest de matrixcodes en het label van de scans.

use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

type Res<T> = Result<T, String>;

pub const DEFAULT_URL: &str = "http://localhost:11434";

fn base(url: &str) -> String {
    let u = url.trim().trim_end_matches('/');
    if u.is_empty() { DEFAULT_URL.to_string() } else { u.to_string() }
}

/// Alleen een Ollama op deze pc: de scans gaan nooit naar buiten.
fn check_local(url: &str) -> Res<()> {
    let rest = url.split("://").nth(1).unwrap_or("");
    let host = rest.split(['/', ':']).next().unwrap_or("");
    if ["localhost", "127.0.0.1", "[::1]"].contains(&host) {
        Ok(())
    } else {
        Err("Ollama moet op deze pc draaien (localhost).".into())
    }
}

#[derive(Serialize)]
pub struct Status {
    pub running: bool,
    /// Geïnstalleerde modellen.
    pub models: Vec<String>,
    /// Het model dat gebruikt wordt (ingesteld of automatisch gekozen), leeg als er geen visiemodel is.
    pub model: String,
    pub message: String,
}

/// Kiest het visiemodel: het ingestelde, anders een Qwen-VL, anders een ander "vl"-model.
fn pick(models: &[String], wanted: &str) -> String {
    let wanted = wanted.trim();
    if !wanted.is_empty() {
        if let Some(m) = models.iter().find(|m| *m == wanted || m.split(':').next() == Some(wanted)) {
            return m.clone();
        }
    }
    let lower = |m: &String| m.to_lowercase();
    models
        .iter()
        .find(|m| lower(m).contains("qwen2.5vl") || lower(m).contains("qwen2.5-vl"))
        .or_else(|| models.iter().find(|m| lower(m).contains("qwen") && lower(m).contains("vl")))
        .or_else(|| models.iter().find(|m| lower(m).contains("vl") || lower(m).contains("vision")))
        .cloned()
        .unwrap_or_default()
}

/// Waar Ollama meestal staat.
fn ollama_exe() -> Vec<std::path::PathBuf> {
    let mut list = Vec::new();
    if let Ok(dir) = std::env::var("LOCALAPPDATA") {
        list.push(std::path::Path::new(&dir).join(r"Programs\Ollama\ollama.exe"));
    }
    for p in [r"D:\Ollama\ollama.exe", r"D:\Ollama\bin\ollama.exe", r"C:\Program Files\Ollama\ollama.exe"] {
        list.push(p.into());
    }
    list.retain(|p| p.is_file());
    list.push("ollama".into()); // via PATH
    list
}

fn tags(url: &str) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build();
    agent
        .get(&format!("{url}/api/tags"))
        .call()
        .map_err(|e| e.to_string())
        .and_then(|r| r.into_string().map_err(|e| e.to_string()))
}

/// Draait Ollama niet, dan start de app hem zelf (`ollama serve`, onzichtbaar)
/// en wacht tot hij antwoordt. Alleen voor Ollama op deze pc.
fn ensure_running(url: &str) -> bool {
    if tags(url).is_ok() {
        return true;
    }
    let mut started = false;
    for exe in ollama_exe() {
        let mut cmd = std::process::Command::new(&exe);
        cmd.arg("serve")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000 | 0x0000_0008); // CREATE_NO_WINDOW | DETACHED_PROCESS
        }
        if cmd.spawn().is_ok() {
            started = true;
            break;
        }
    }
    if !started {
        return false;
    }
    for _ in 0..30 {
        std::thread::sleep(Duration::from_secs(1));
        if tags(url).is_ok() {
            return true;
        }
    }
    false
}

pub fn status(url: &str, wanted: &str) -> Status {
    let url = base(url);
    if let Err(e) = check_local(&url) {
        return Status { running: false, models: vec![], model: String::new(), message: e };
    }
    ensure_running(&url);
    match tags(&url) {
        Err(_) => Status {
            running: false,
            models: vec![],
            model: String::new(),
            message: "Ollama draait niet en kon niet gestart worden. Start Ollama zelf en probeer opnieuw.".into(),
        },
        Ok(body) => {
            let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let models: Vec<String> = v["models"]
                .as_array()
                .map(|a| a.iter().filter_map(|m| m["name"].as_str().map(String::from)).collect())
                .unwrap_or_default();
            let model = pick(&models, wanted);
            let message = if model.is_empty() {
                "Ollama draait, maar er is geen visiemodel. Installeer er een met: ollama pull qwen2.5vl:7b".into()
            } else {
                format!("Ollama draait met {model}.")
            };
            Status { running: true, models, model, message }
        }
    }
}

/// Stelt één vraag over een of meer beelden (JPEG, base64) en geeft het
/// JSON-antwoord volgens `schema` terug. De eerste keer laadt Ollama het
/// model, dat kan een paar minuten duren.
pub fn ask(url: &str, wanted: &str, images: Vec<String>, prompt: &str, schema: Value) -> Res<Value> {
    let st = status(url, wanted);
    if !st.running || st.model.is_empty() {
        return Err(st.message);
    }
    let url = base(url);
    let body = json!({
        "model": st.model,
        "stream": false,
        "format": schema,
        "keep_alive": "15m",
        "options": { "temperature": 0, "num_ctx": 8192 },
        "messages": [{ "role": "user", "content": prompt, "images": images }],
    });
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(900)).build();
    let resp = agent
        .post(&format!("{url}/api/chat"))
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => {
                format!("Ollama gaf fout {code}: {}", r.into_string().unwrap_or_default().chars().take(300).collect::<String>())
            }
            other => format!("Ollama niet bereikbaar: {other}"),
        })?
        .into_string()
        .map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&resp).map_err(|e| format!("antwoord van Ollama onleesbaar: {e}"))?;
    let content = v["message"]["content"].as_str().unwrap_or("");
    serde_json::from_str(content).map_err(|_| {
        format!("Ollama gaf geen geldig antwoord: {}", content.chars().take(300).collect::<String>())
    })
}

/// Laadt het visiemodel in het geheugen (de eerste keer kan dat minuten duren),
/// zodat het lezen daarna meteen begint. Geeft de modelnaam terug.
pub fn load(url: &str, wanted: &str) -> Res<String> {
    let st = status(url, wanted);
    if !st.running || st.model.is_empty() {
        return Err(st.message);
    }
    let body = json!({ "model": st.model, "keep_alive": "15m" });
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(600)).build();
    agent
        .post(&format!("{}/api/generate", base(url)))
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
        .map_err(|e| format!("Het leesmodel laden lukte niet: {e}"))?;
    Ok(st.model)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_vision_model() {
        let m = vec!["llama3:8b".to_string(), "qwen2.5vl:7b".to_string()];
        assert_eq!(pick(&m, ""), "qwen2.5vl:7b");
        assert_eq!(pick(&m, "llama3"), "llama3:8b");
        assert_eq!(pick(&["llama3:8b".to_string()], ""), "");
    }

    #[test]
    fn only_local() {
        assert!(check_local("http://localhost:11434").is_ok());
        assert!(check_local("http://127.0.0.1:11434").is_ok());
        assert!(check_local("http://example.com:11434").is_err());
    }
}
