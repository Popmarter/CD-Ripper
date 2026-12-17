// Scantest: herkent bestaande scans (speelkant + labelkant) met precies de code van de
// app (app/ui), maar zonder de app te hoeven bedienen. Echte PaddleOCR, echte Ollama,
// echte Discogs. Geen npm-pakketten nodig: Node 22+ en Edge of Chrome.
//
//   node tools/scantest/run.mjs <map> [<map> ...] [--max 10] [--browser "C:\...\msedge.exe"]
//
// Elke map (ook submappen) met een speelkant.* en labelkant.* is één cd. Het rapport komt
// in tools/scantest/rapport.txt en op het scherm.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.resolve(here, "../../app/ui");
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const max = Number(opt("--max", "10"));
const perDisc = Number(opt("--minuten", "10")) * 60 * 1000;
let browser = opt("--browser", "");
const roots = args;
if (!roots.length) { console.log("Gebruik: node tools/scantest/run.mjs <map> [...] [--max 10]"); process.exit(1); }

// Instellingen van de app (Discogs-token, Ollama).
const appdata = process.env.APPDATA || path.join(os.homedir(), ".config");
let settings = {};
try { settings = JSON.parse(fs.readFileSync(path.join(appdata, "nl.popmarter.cd-ripper", "settings.json"), "utf8")); } catch { /* geen instellingen */ }
if (process.env.DISCOGS_TOKEN) settings.discogs_token = process.env.DISCOGS_TOKEN;
if (!settings.discogs_token) { console.log("Geen Discogs-token gevonden (instellingen van CD-Ripper of DISCOGS_TOKEN)."); process.exit(1); }
const ollamaUrl = (settings.ollama_url || "http://localhost:11434").replace(/\/$/, "");

// Cd's zoeken.
const side = (dir, name) => {
  for (const f of [`${name}.png`, `${name}.jpg`, `${name}.jpeg`, `${name}-origineel.png`]) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
  return null;
};
const discs = [];
const walk = (dir, depth) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const play = side(dir, "speelkant"), label = side(dir, "labelkant");
  if (play && label) {
    let known = "";
    for (const g of [path.join(dir, "gegevens.json"), path.join(dir, "..", "gegevens.json"), path.join(dir, "Scans", "gegevens.json")]) {
      try { const j = JSON.parse(fs.readFileSync(g, "utf8")); if (j.release_id) { known = String(j.release_id); break; } } catch { /* geen */ }
    }
    if (!known) { const m = dir.match(/\[r?(\d{4,})\]/); if (m) known = m[1]; }
    discs.push({ dir, play, label, known });
  }
  if (depth < 4) for (const e of entries) if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
};
for (const r of roots) walk(path.resolve(r), 0);
console.log(`${discs.length} cd('s) met beide kanten gevonden${discs.length > max ? `, de eerste ${max} worden getest` : ""}.`);
if (!discs.length) process.exit(1);
discs.splice(max);

// Ollama zoals app/src-tauri/src/ollama.rs.
async function ollamaStatus() {
  try {
    const j = await (await fetch(`${ollamaUrl}/api/tags`)).json();
    const models = (j.models || []).map((m) => m.name);
    const wanted = settings.ollama_model || "";
    const model = models.find((m) => m === wanted || m.split(":")[0] === wanted) || models.find((m) => /qwen/i.test(m) && /vl/i.test(m)) || models.find((m) => /vl|vision/i.test(m)) || "";
    return { running: true, models, model, message: model ? `Ollama draait met ${model}.` : "geen visiemodel" };
  } catch (e) {
    return { running: false, models: [], model: "", message: `Ollama niet bereikbaar: ${e.message}` };
  }
}
async function ollamaRead({ images, prompt, schema }) {
  const st = await ollamaStatus();
  if (!st.model) throw new Error(st.message);
  const body = { model: st.model, stream: false, format: schema, keep_alive: "15m", options: { temperature: 0, num_ctx: 8192, num_predict: 600, repeat_penalty: 1.15, repeat_last_n: 128 }, messages: [{ role: "user", content: prompt, images }] };
  const j = await (await fetch(`${ollamaUrl}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
  return JSON.parse(j.message.content);
}

// Kleine server: de app-pagina's, de scans en de "invoke"-aanroepen.
let current = null;
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".txt": "text/plain", ".png": "image/png", ".jpg": "image/jpeg" };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname.startsWith("/rpc/")) {
      const cmd = u.pathname.slice(5);
      const a = JSON.parse((await new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); })) || "{}");
      if (cmd === "scan_read") {
        const p = a.path === "PLAY" ? current.play : a.path === "LABEL" ? current.label : null;
        if (!p) throw new Error("onbekend scanbestand");
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        return res.end(fs.readFileSync(p));
      }
      let out = null;
      if (cmd === "get_settings") out = { ...settings, scan_dpi: settings.scan_dpi || 1200 };
      else if (cmd === "scan_project") out = { id: "test", discs: 1, ripped_all: true, list: [{ disc: 1, image_dir: "", play: "PLAY", label: "LABEL" }] };
      else if (cmd === "ollama_status") out = await ollamaStatus();
      else if (cmd === "ollama_load") out = (await ollamaRead({ images: [], prompt: "ok", schema: { type: "object", properties: { ok: { type: "string" } } } }).catch(() => null), "geladen");
      else if (cmd === "ollama_read") out = await ollamaRead(a);
      else if (cmd === "drives" || cmd === "rips") out = [];
      // De test verandert nooit iets aan de scans in je archief.
      else if (cmd === "scan_write") throw new Error("de scantest slaat niets op");
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: out }));
    }
    const f = path.join(ui, decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname));
    if (!f.startsWith(ui) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": types[path.extname(f)] || "application/octet-stream" });
    res.end(fs.readFileSync(f));
  } catch (e) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ err: String(e.message || e) }));
  }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const port = server.address().port;

// Browser (Edge of Chrome) zonder venster, bediend via het DevTools-protocol.
if (!browser) {
  const cands = process.platform === "win32"
    ? ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
    : ["/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"];
  browser = cands.find((c) => fs.existsSync(c));
}
if (!browser) { console.log("Geen Edge of Chrome gevonden; geef het pad met --browser."); process.exit(1); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "scantest-"));
const proc = spawn(browser, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1300,900", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise((ok, bad) => {
  let buf = "";
  proc.stderr.on("data", (d) => { buf += d; const m = buf.match(/ws:\/\/[^\s]+/); if (m) ok(m[0]); });
  setTimeout(() => bad(new Error("browser start niet")), 30000);
});
const browserWs = new WebSocket(wsUrl);
await new Promise((ok) => (browserWs.onopen = ok));
let seq = 0;
const pending = new Map();
let sessionId = null;
browserWs.onmessage = (m) => {
  const j = JSON.parse(m.data);
  if (j.id && pending.has(j.id)) { const p = pending.get(j.id); pending.delete(j.id); j.error ? p.bad(new Error(j.error.message)) : p.ok(j.result); }
};
const send = (method, params = {}, sid = sessionId) => new Promise((ok, bad) => { const id = ++seq; pending.set(id, { ok, bad }); browserWs.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) })); });
const { targetId } = await send("Target.createTarget", { url: "about:blank" }, null);
sessionId = (await send("Target.attachToTarget", { targetId, flatten: true }, null)).sessionId;
await send("Page.enable");
await send("Runtime.enable");
const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
// De Tauri-brug vervangen door de server hierboven.
await send("Page.addScriptToEvaluateOnNewDocument", { source: `
  window.__TAURI__ = {
    core: { invoke: async (cmd, a) => {
      const r = await fetch('/rpc/' + cmd, { method: 'POST', body: JSON.stringify(a || {}) });
      if (cmd === 'scan_read') { const ct = r.headers.get('Content-Type') || ''; if (ct.includes('json')) throw (await r.json()).err; return r.arrayBuffer(); }
      const j = await r.json(); if (j.err) throw j.err; return j.ok;
    } },
    event: { listen: async () => () => {} },
    dialog: { ask: async () => true, open: async () => null, message: async () => null },
  };` });

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const report = [`Scantest CD-Ripper ${new Date().toLocaleString("nl-NL")}`, ""];
for (const [i, d] of discs.entries()) {
  current = d;
  console.log(`\n[${i + 1}/${discs.length}] ${d.dir}`);
  const t0 = Date.now();
  let r;
  try {
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/index.html` });
  // Wachten tot de pagina en de app-code geladen zijn.
  for (let n = 0; n < 60; n++) {
    await sleep(500);
    if (await evaluate(`typeof identifyDisc === 'function' && typeof invoke === 'function' && !!document.querySelector('#log')`).catch(() => false)) break;
  }
  await evaluate(`(async () => { scanProj = await invoke('scan_project'); identifyDisc(1); })()`);
  let state = "";
  while (Date.now() - t0 < perDisc) {
    await sleep(3000);
    state = await evaluate(`(cdInfo[1] || {}).state || ''`).catch(() => "");
    if (state === "done") break;
  }
  r = await evaluate(`(() => {
    const info = cdInfo[1] || {};
    const rows = (info.results || []).slice(0, 5).map((x) => ({ id: x.rel.id, title: (x.rel.artists || []).map(a => a.name).join(', ') + ' – ' + x.rel.title, label: (x.rel.labels || []).map(l => l.catno).join(' / '), country: x.rel.country, score: x.score, points: Math.round(x.points * 10) / 10, why: document.createElement('div').appendChild(Object.assign(document.createElement('span'), { innerHTML: candidateWhy(x) })).textContent }));
    return { certainty: info.certainty, margin: info.margin, rows, summary: document.querySelector('#cd-summary').textContent, doubts: info.doubts || [], codes: (info.codes || []).map(c => (c.unconfirmed ? 'aanwijzing ' : 'feit ') + (c.type) + ': ' + c.text), log: document.querySelector('#log').value.split('\\n').slice(-60) };
  })()`);
  } catch (e) {
    r = { certainty: "", margin: 0, rows: [], summary: `Testfout: ${e.message || e}`, doubts: [], codes: [], log: [] };
  }
  const secs = Math.round((Date.now() - t0) / 1000);
  const top = r.rows[0];
  const verdict = !d.known ? "onbekend (geen eerdere koppeling)" : top && String(top.id) === d.known ? "KLOPT" : `FOUT (eerder gekoppeld: ${d.known})`;
  const lines = [
    `== ${d.dir}`,
    `Tijd: ${secs} s. Zekerheid: ${r.certainty || "?"}, voorsprong ${(r.margin || 0).toFixed(1)} punt. Bovenaan: ${top ? `${top.title} (${top.label}, ${top.country}) [${top.id}] ${top.score}%` : "niets"}. Oordeel: ${verdict}`,
    `Samenvatting: ${r.summary}`,
    ...r.rows.map((x, n) => `  ${n + 1}. ${x.score}% (${x.points} pt) ${x.title} | ${x.label} | ${x.country} [${x.id}]\n     ${x.why}`),
    `Gelezen: ${r.codes.join(" | ")}`,
    ...(r.doubts.length ? [`Twijfels: ${r.doubts.join(" / ")}`] : []),
    `Logboek (laatste regels):`, ...r.log.map((l) => "   " + l),
    "",
  ];
  console.log(lines.slice(0, 3 + r.rows.length).join("\n"));
  report.push(...lines);
  fs.writeFileSync(path.join(here, "rapport.txt"), report.join("\n"), "utf8");
}
console.log(`\nRapport: ${path.join(here, "rapport.txt")}`);
browserWs.close();
proc.kill();
server.close();
process.exit(0);
