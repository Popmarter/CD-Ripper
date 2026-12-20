// CD-Ripper – schermlogica.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let settings = { image_dir: "", tracks_dir: "", drive: "" };
let disc = null; // ingelezen cd
let lastResult = null; // laatste rip
let ripping = false;

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

/** Sectoren (1/75 s) als m:ss. */
function dur(sectors) {
  const s = Math.round(sectors / 75);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function status(msg) {
  $("status-main").textContent = msg;
}

const num = (v, d = 1) => (v === null || v === undefined || !isFinite(v) ? "–" : v.toFixed(d).replace(".", ","));

function updateButtons() {
  $("btn-read").disabled = ripping;
  $("btn-rip").disabled = ripping || !disc;
  $("btn-cancel").disabled = !ripping;
  $("btn-eject").disabled = ripping;
  $("drive").disabled = ripping;
  $("btn-open").disabled = !lastResult;
  $("btn-log").disabled = !lastResult;
}

// --- Menu (native menubalk) ---
listen("menu", (e) => {
  switch (e.payload) {
    case "read": if (!$("btn-read").disabled) readDisc(); break;
    case "rip": if (!$("btn-rip").disabled) startRip(); break;
    case "eject": if (!$("btn-eject").disabled) eject(); break;
    case "settings": openSettings(); break;
    case "about": status("CD-Ripper – bitperfect rippen met AccurateRip en CTDB, met DR- en LUFS-meting."); break;
  }
});

// --- Instellingen ---
async function loadSettings() {
  settings = await invoke("get_settings");
  const drives = await invoke("drives");
  $("drive").innerHTML = drives.length
    ? drives.map((d) => `<option ${d === settings.drive ? "selected" : ""}>${esc(d)}</option>`).join("")
    : `<option value="">(geen station)</option>`;
}

function openSettings() {
  $("image-dir").value = settings.image_dir;
  $("tracks-dir").value = settings.tracks_dir;
  $("settings").classList.remove("hidden");
}

$("btn-settings-close").onclick = () => $("settings").classList.add("hidden");
for (const btn of document.querySelectorAll("[data-pick]")) {
  btn.onclick = async () => {
    const input = $(btn.dataset.pick);
    const dir = await window.__TAURI__.dialog.open({ directory: true, defaultPath: input.value || undefined });
    if (dir) input.value = dir;
  };
}
$("btn-settings-save").onclick = async () => {
  settings.image_dir = $("image-dir").value.trim();
  settings.tracks_dir = $("tracks-dir").value.trim();
  settings.drive = $("drive").value;
  await invoke("save_settings", { settings });
  $("settings").classList.add("hidden");
};
$("drive").onchange = async () => {
  present = false;
  settings.drive = $("drive").value;
  await invoke("save_settings", { settings });
};

// --- Inlezen ---
/** Lade open of nieuwe cd: alle velden leeg. */
function clearAll() {
  disc = null;
  lastResult = null;
  for (const id of ["d-offset", "d-length", "d-tracks", "d-mcn", "d-arid", "a-dr", "a-lufs", "a-lra", "a-peak"]) $(id).textContent = "–";
  $("tracks").innerHTML = "";
  $("progress-bar").style.width = "0";
  $("progress-text").textContent = "Gereed";
  $("result").classList.add("hidden");
  status("Lade open. Plaats een cd.");
  updateButtons();
}

let reading = false;
async function readDisc() {
  if (reading || ripping) return;
  reading = true;
  clearAll();
  status("Cd inlezen…");
  updateButtons();
  try {
    disc = await invoke("read_disc", { driveLetter: $("drive").value });
    renderDisc();
    status(disc.subchannel_ok
      ? "Gereed om te rippen"
      : "Gereed om te rippen. Let op: subkanaal niet volledig leesbaar, pauzes mogelijk onbekend.");
  } catch (e) {
    status(`Inlezen mislukt: ${e}`);
  }
  reading = false;
  updateButtons();
}

function fmtOffset(o) {
  return (o > 0 ? "+" : "") + o;
}

function renderDisc() {
  $("d-offset").textContent = fmtOffset(disc.offset);
  $("d-length").textContent = dur(disc.sectors);
  $("d-tracks").textContent = disc.tracks.length;
  $("d-mcn").textContent = disc.mcn || "–";
  $("d-arid").textContent = disc.ids.id1.toString(16).padStart(8, "0");
  $("tracks").innerHTML = disc.tracks
    .map(
      (t) => `<tr><td class="num">${t.number}</td><td>${dur(t.sectors)}</td><td>${t.pregap ? dur(t.pregap) : ""}</td>
      <td class="mono">${esc(t.isrc || "")}</td><td></td><td></td><td></td><td>${t.pre_emphasis ? "pre-emphasis" : ""}</td>
      <td></td><td></td><td></td></tr>`,
    )
    .join("");
}

async function eject() {
  try {
    await invoke("eject", { driveLetter: $("drive").value });
    clearAll();
    present = false;
  } catch (e) {
    status(`Lade openen mislukt: ${e}`);
  }
}

// --- Lade bewaken: cd erin = meteen inlezen, cd eruit = alles leeg ---
// Begint op false: ligt er bij het starten al een cd in, dan wordt die ingelezen.
let present = false;
async function watchDrive() {
  if (!ripping && !reading && $("drive").value) {
    try {
      const now = await invoke("disc_present", { driveLetter: $("drive").value });
      if (present === true && !now) clearAll();
      if (present === false && now) readDisc();
      present = now;
    } catch (_) {}
  }
  setTimeout(watchDrive, 2000);
}

$("btn-read").onclick = readDisc;
$("btn-eject").onclick = eject;

// --- Rippen ---
async function startRip() {
  lastResult = null;
  ripping = true;
  updateButtons();
  setProgress({ stage: "Starten", done: 0, total: 1 });
  try {
    await invoke("start_rip", { driveLetter: $("drive").value });
  } catch (e) {
    ripFailed(String(e));
  }
}

$("btn-rip").onclick = startRip;
$("btn-cancel").onclick = () => {
  invoke("cancel_rip");
  status("Stoppen…");
};

function setProgress(p) {
  const pct = p.total ? (100 * p.done) / p.total : 0;
  $("progress-bar").style.width = `${pct.toFixed(1)}%`;
  $("progress-text").textContent = `${p.stage} ${pct.toFixed(0)}%`;
  status(`${p.stage}…`);
}

function ripFailed(msg) {
  ripping = false;
  status(msg === "Rip gestopt." ? msg : `Fout: ${msg}`);
  $("progress-bar").style.width = "0";
  $("progress-text").textContent = "Gereed";
  updateButtons();
}

function verdict(found, v) {
  if (!found) return "–";
  return v.confidence > 0 ? `<span class="ok">Accuraat (${v.confidence})</span>` : `<span class="err">Niet accuraat</span>`;
}

function ripDone(r) {
  ripping = false;
  lastResult = r;
  $("progress-bar").style.width = "100%";
  $("progress-text").textContent = "Klaar";
  $("tracks").innerHTML = r.tracks
    .map((t, i) => {
      const d = disc && disc.tracks[i];
      const l = t.levels;
      return `<tr><td class="num">${t.number}</td><td>${d ? dur(d.sectors) : ""}</td><td>${d && d.pregap ? dur(d.pregap) : ""}</td>
      <td class="mono">${esc((d && d.isrc) || "")}</td><td class="mono">${t.crc}</td>
      <td>${verdict(r.ar_found, t.ar)}</td><td>${verdict(r.ctdb_found, t.ctdb)}</td>
      <td>${t.suspicious ? `<span class="err">${t.suspicious}</span>` : "0"}</td>
      <td class="num">DR${l.dr}</td><td class="num">${num(l.lufs)}</td><td class="num">${num(l.peak_db, 2)}</td></tr>`;
    })
    .join("");
  const a = r.album;
  $("a-dr").textContent = `DR${a.dr}`;
  $("a-lufs").textContent = `${num(a.lufs)} LUFS`;
  $("a-lra").textContent = `${num(a.lra)} LU`;
  $("a-peak").textContent = `${num(a.peak_db, 2)} dBFS`;
  status(r.accurate ? "Accuraat geript" : "Geript, niet volledig bevestigd");
  updateButtons();
  showResult(r);
}

/** Melding over de kwaliteit van de rip. */
function showResult(r) {
  const n = r.tracks.length;
  const ar = r.tracks.filter((t) => t.ar.confidence > 0).length;
  const ct = r.tracks.filter((t) => t.ctdb.confidence > 0).length;
  let head;
  if (r.accurate) head = "✔ Alle tracks zijn accuraat geript.";
  else if (r.suspicious) head = `✖ Er zijn leesfouten (${r.suspicious} verdachte sector(en)). De rip is mogelijk niet exact.`;
  else if (!r.ar_found && !r.ctdb_found) head = "Geen leesfouten, maar deze cd staat niet in AccurateRip of CTDB. Controleren kon dus niet.";
  else head = "Geen leesfouten, maar niet elke track is door AccurateRip of CTDB bevestigd.";
  $("result-head").textContent = head;
  $("result-head").className = r.accurate ? "ok" : r.suspicious ? "err" : "";
  const min = Math.floor(r.seconds / 60);
  $("result-text").textContent = [
    `AccurateRip: ${r.ar_found ? `${ar} van ${n} tracks accuraat` : r.ar_status}`,
    `CTDB: ${r.ctdb_found ? `${ct} van ${n} tracks accuraat` : r.ctdb_status}`,
    `Leesfouten: ${r.suspicious ? `${r.suspicious} verdachte sector(en)` : "geen"}${r.corrected ? `, ${r.corrected} gecorrigeerd na herlezen` : ""}`,
    `Dynamic Range: DR${r.album.dr}`,
    `Loudness: ${num(r.album.lufs)} LUFS (LRA ${num(r.album.lra)} LU)`,
    `Duur: ${min}:${String(r.seconds % 60).padStart(2, "0")}`,
  ].join("\n");
  $("result").classList.remove("hidden");
}

const openImage = () => lastResult && invoke("open_folder", { path: lastResult.image_dir });
$("btn-open").onclick = openImage;
$("btn-result-open").onclick = openImage;
$("btn-result-tracks").onclick = () => lastResult && invoke("open_folder", { path: lastResult.tracks_dir });
$("btn-result-close").onclick = () => $("result").classList.add("hidden");
$("btn-log").onclick = () => lastResult && invoke("open_log", { dir: lastResult.image_dir });

listen("rip-progress", (e) => setProgress(e.payload));
listen("rip-done", (e) => ripDone(e.payload));
listen("rip-failed", (e) => ripFailed(e.payload));

loadSettings().then(() => {
  updateButtons();
  watchDrive();
});
