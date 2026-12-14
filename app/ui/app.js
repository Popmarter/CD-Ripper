// CD-Ripper – schermlogica.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const views = ["view-empty", "view-reading", "view-disc", "view-ripping", "view-result"];
let settings = { image_dir: "", tracks_dir: "", drive: "" };
let lastResult = null;

function show(view) {
  for (const v of views) $(v).classList.toggle("hidden", v !== view);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

/** Sectoren (1/75 s) als m:ss. */
function dur(sectors) {
  const s = Math.round(sectors / 75);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function stat(label, value, mono = false) {
  return `<div class="stat"><span class="label">${esc(label)}</span><span class="value${mono ? " mono" : ""}">${esc(value)}</span></div>`;
}

async function loadSettings() {
  settings = await invoke("get_settings");
  const drives = await invoke("drives");
  $("drive").innerHTML = drives.length
    ? drives.map((d) => `<option ${d === settings.drive ? "selected" : ""}>${esc(d)}</option>`).join("")
    : `<option value="">Geen station</option>`;
  fillDirs();
}

function fillDirs() {
  $("image-dir").value = settings.image_dir;
  $("tracks-dir").value = settings.tracks_dir;
}

function currentDrive() {
  return $("drive").value;
}

// --- Instellingen ---
$("btn-settings").onclick = () => $("settings").classList.toggle("hidden");
$("btn-settings-close").onclick = () => {
  fillDirs();
  $("settings").classList.add("hidden");
};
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
  settings.drive = currentDrive();
  await invoke("save_settings", { settings });
  $("settings").classList.add("hidden");
};
$("drive").onchange = async () => {
  settings.drive = currentDrive();
  await invoke("save_settings", { settings });
};

// --- Inlezen ---
async function readDisc() {
  $("empty-error").classList.add("hidden");
  show("view-reading");
  try {
    const info = await invoke("read_disc", { driveLetter: currentDrive() });
    renderDisc(info);
    show("view-disc");
  } catch (e) {
    $("empty-error").textContent = String(e);
    $("empty-error").classList.remove("hidden");
    show("view-empty");
  }
}

function renderDisc(info) {
  const n = info.tracks.length;
  $("disc-title").textContent = `${n} ${n === 1 ? "track" : "tracks"}`;
  const badge = $("disc-badge");
  badge.textContent = info.subchannel_ok ? "Klaar om te rippen" : "Pauzes niet leesbaar";
  badge.className = "badge " + (info.subchannel_ok ? "ok" : "warn");
  $("disc-stats").innerHTML =
    stat("Speelduur", dur(info.sectors)) +
    stat("Offset", (info.offset > 0 ? "+" : "") + info.offset) +
    stat("Barcode", info.mcn || "–", true) +
    stat("AccurateRip-ID", `${info.ids.id1.toString(16).padStart(8, "0")}`, true);
  $("disc-tracks").innerHTML = info.tracks
    .map((t) => {
      const flags = [t.pre_emphasis ? `<span class="badge warn">Pre-emphasis</span>` : ""].join("");
      return `<tr><td class="num">${t.number}</td><td>${dur(t.sectors)}</td><td>${t.pregap ? dur(t.pregap) : "–"}</td><td class="mono">${esc(t.isrc || "–")}</td><td>${flags}</td></tr>`;
    })
    .join("");
}

$("btn-read").onclick = readDisc;
$("btn-reread").onclick = readDisc;
$("btn-eject").onclick = async () => {
  try {
    await invoke("eject", { driveLetter: currentDrive() });
  } catch (_) {}
  show("view-empty");
};

// --- Rippen ---
$("btn-rip").onclick = async () => {
  setProgress({ stage: "Starten", done: 0, total: 1 });
  show("view-ripping");
  try {
    await invoke("start_rip", { driveLetter: currentDrive() });
  } catch (e) {
    showFailure(String(e));
  }
};
$("btn-cancel").onclick = () => invoke("cancel_rip");

function setProgress(p) {
  const pct = p.total ? (100 * p.done) / p.total : 0;
  $("progress-bar").style.width = `${pct.toFixed(1)}%`;
  $("progress-stage").textContent = p.stage;
  $("progress-pct").textContent = `${pct.toFixed(0)}%`;
}

function showFailure(msg) {
  $("empty-error").textContent = msg;
  $("empty-error").classList.remove("hidden");
  show("view-empty");
}

function renderResult(r) {
  lastResult = r;
  const badge = $("result-badge");
  const notice = $("result-notice");
  if (r.accurate) {
    badge.textContent = "Accuraat";
    badge.className = "badge ok";
    notice.className = "notice ok";
    notice.innerHTML = `<strong>Alle tracks accuraat geript.</strong>`;
  } else if (r.suspicious > 0) {
    badge.textContent = "Leesfouten";
    badge.className = "badge err";
    notice.className = "notice err";
    notice.innerHTML = `<strong>${r.suspicious} verdachte sector(en).</strong>`;
  } else {
    badge.textContent = "Niet bevestigd";
    badge.className = "badge warn";
    notice.className = "notice warn";
    notice.innerHTML = `<strong>Geen leesfouten.</strong> AccurateRip: ${esc(r.ar_status)}. CTDB: ${esc(r.ctdb_status)}.`;
  }
  const min = Math.floor(r.seconds / 60);
  $("result-stats").innerHTML =
    stat("CRC hele cd", r.disc_crc, true) +
    stat("Duur", `${min}:${String(r.seconds % 60).padStart(2, "0")}`) +
    stat("Herlezen", `${r.corrected} sector(en)`);
  $("result-tracks").innerHTML = r.tracks
    .map((t) => {
      let ar;
      if (!r.ar_found) ar = `<span class="badge">–</span>`;
      else if (t.ar.confidence > 0) ar = `<span class="badge ok">Accuraat (${t.ar.confidence})</span>`;
      else ar = `<span class="badge err">Niet accuraat</span>`;
      let ct;
      if (!r.ctdb_found) ct = `<span class="badge">–</span>`;
      else if (t.ctdb.confidence > 0) ct = `<span class="badge ok">Accuraat (${t.ctdb.confidence})</span>`;
      else ct = `<span class="badge err">Niet accuraat</span>`;
      const err = t.suspicious ? `<span class="badge err">${t.suspicious}</span>` : `<span class="muted">0</span>`;
      return `<tr><td class="num">${t.number}</td><td class="mono">${t.crc}</td><td>${ar}</td><td>${ct}</td><td>${err}</td></tr>`;
    })
    .join("");
  $("result-log").textContent = r.log;
  $("result-log").classList.add("hidden");
  show("view-result");
}

$("btn-log").onclick = () => $("result-log").classList.toggle("hidden");
$("btn-image-folder").onclick = () => lastResult && invoke("open_folder", { path: lastResult.image_dir });
$("btn-tracks-folder").onclick = () => lastResult && invoke("open_folder", { path: lastResult.tracks_dir });
$("btn-next").onclick = () => show("view-empty");

listen("rip-progress", (e) => setProgress(e.payload));
listen("rip-done", (e) => renderResult(e.payload));
listen("rip-failed", (e) => showFailure(e.payload));

loadSettings();
