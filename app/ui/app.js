// CD-Ripper – schermlogica.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let settings = { image_dir: "", tracks_dir: "", drive: "", discogs_token: "", discogs_folder: 0, matrix_dir: "" };
let ident = null; // herkende cd uit de Discogs-collectie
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

/** Statusregel onderaan; kind = "ok", "busy", "err" of leeg. */
function status(msg, kind = "") {
  $("status-main").textContent = msg;
  $("status-dot").className = "dot " + kind;
}

function setTitle(t) {
  $("d-title").textContent = t;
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

// --- Bovenbalk ---
$("btn-settings").onclick = () => openSettings();
$("btn-about").onclick = async () => {
  try {
    $("about-version").textContent = "versie " + (await window.__TAURI__.app.getVersion());
  } catch (_) {}
  $("about").classList.remove("hidden");
};
$("btn-about-close").onclick = () => $("about").classList.add("hidden");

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
  $("matrix-dir").value = settings.matrix_dir;
  $("discogs-token").value = settings.discogs_token;
  $("discogs-folder").value = settings.discogs_folder || "";
  showCollectionInfo();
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
  settings.matrix_dir = $("matrix-dir").value.trim();
  settings.discogs_token = $("discogs-token").value.trim();
  settings.discogs_folder = Number($("discogs-folder").value.replace(/\D/g, "")) || 0;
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
  $("tracks-empty").classList.remove("hidden");
  $("t-title").textContent = "Nog niets ingelezen";
  setTitle("Geen cd");
  $("progress").classList.remove("done");
  $("progress-bar").style.width = "0";
  $("progress-text").textContent = "Gereed";
  $("result").classList.add("hidden");
  ident = null;
  renderIdent(null, "Nog geen cd ingelezen");
  status("Lade open. Plaats een cd.");
  updateButtons();
}

let reading = false;
async function readDisc() {
  if (reading || ripping) return;
  reading = true;
  clearAll();
  status("Cd inlezen…", "busy");
  setTitle("Cd inlezen…");
  updateButtons();
  try {
    disc = await invoke("read_disc", { driveLetter: $("drive").value });
    renderDisc();
    setTitle("Klaar om te rippen");
    identifyDisc();
    status(disc.subchannel_ok
      ? "Gereed om te rippen"
      : "Gereed om te rippen. Let op: subkanaal niet volledig leesbaar, pauzes mogelijk onbekend.");
  } catch (e) {
    setTitle("Inlezen mislukt");
    status(`Inlezen mislukt: ${e}`, "err");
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
  $("t-title").textContent = `${disc.tracks.length} tracks · ${dur(disc.sectors)}`;
  $("tracks-empty").classList.add("hidden");
  $("tracks").innerHTML = disc.tracks
    .map(
      (t) => `<tr><td class="n">${t.number}</td><td>${dur(t.sectors)}</td><td class="dim">${t.pregap ? dur(t.pregap) : ""}</td>
      <td class="mono dim">${esc(t.isrc || "")}</td><td></td><td></td><td></td><td>${t.pre_emphasis ? "pre-emphasis" : ""}</td>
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
    status(`Lade openen mislukt: ${e}`, "err");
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
  setTitle("Rippen…");
  $("progress").classList.remove("done");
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
  status(`${p.stage}…`, "busy");
}

function ripFailed(msg) {
  ripping = false;
  setTitle(disc ? "Klaar om te rippen" : "Geen cd");
  status(msg === "Rip gestopt." ? msg : `Fout: ${msg}`, msg === "Rip gestopt." ? "" : "err");
  $("progress-bar").style.width = "0";
  $("progress-text").textContent = "Gereed";
  updateButtons();
}

function verdict(found, v) {
  if (!found) return "–";
  return v.confidence > 0 ? `<span class="badge ok">Accuraat · ${v.confidence}</span>` : `<span class="badge err">Niet accuraat</span>`;
}

function ripDone(r) {
  ripping = false;
  lastResult = r;
  $("progress").classList.add("done");
  $("progress-bar").style.width = "100%";
  $("progress-text").textContent = "Klaar";
  setTitle(r.accurate ? "Accuraat geript" : "Geript");
  $("tracks").innerHTML = r.tracks
    .map((t, i) => {
      const d = disc && disc.tracks[i];
      const l = t.levels;
      return `<tr><td class="n">${t.number}</td><td>${d ? dur(d.sectors) : ""}</td><td class="dim">${d && d.pregap ? dur(d.pregap) : ""}</td>
      <td class="mono dim">${esc((d && d.isrc) || "")}</td><td class="mono">${t.crc}</td>
      <td>${verdict(r.ar_found, t.ar)}</td><td>${verdict(r.ctdb_found, t.ctdb)}</td>
      <td>${t.suspicious ? `<span class="badge err">${t.suspicious}</span>` : '<span class="dim">0</span>'}</td>
      <td class="num strong">DR${l.dr}</td><td class="num">${num(l.lufs)}</td><td class="num dim">${num(l.peak_db, 2)}</td></tr>`;
    })
    .join("");
  const a = r.album;
  $("a-dr").textContent = `DR${a.dr}`;
  $("a-lufs").textContent = `${num(a.lufs)} LUFS`;
  $("a-lra").textContent = `${num(a.lra)} LU`;
  $("a-peak").textContent = `${num(a.peak_db, 2)} dBFS`;
  status(r.accurate ? "Accuraat geript" : "Geript, niet volledig bevestigd", r.accurate ? "ok" : r.suspicious ? "err" : "");
  updateButtons();
  showResult(r);
}

/** Melding over de kwaliteit van de rip. */
function showResult(r) {
  const n = r.tracks.length;
  const ar = r.tracks.filter((t) => t.ar.confidence > 0).length;
  const ct = r.tracks.filter((t) => t.ctdb.confidence > 0).length;
  let head, kind, icon;
  if (r.accurate) [head, kind, icon] = ["Alle tracks accuraat geript", "ok", "✓"];
  else if (r.suspicious) [head, kind, icon] = ["Er zijn leesfouten", "err", "!"];
  else if (!r.ar_found && !r.ctdb_found) [head, kind, icon] = ["Niet te controleren", "warn", "?"];
  else [head, kind, icon] = ["Niet elke track bevestigd", "warn", "!"];
  const min = Math.floor(r.seconds / 60);
  const time = `duur ${min}:${String(r.seconds % 60).padStart(2, "0")}`;
  let sub;
  if (r.suspicious) sub = `${r.suspicious} verdachte sector(en), de rip is mogelijk niet exact · ${time}`;
  else if (!r.ar_found && !r.ctdb_found) sub = `Geen leesfouten, maar de cd staat niet in AccurateRip of CTDB · ${time}`;
  else sub = `Geen leesfouten${r.corrected ? `, ${r.corrected} sector(en) gecorrigeerd` : ""} · ${time}`;
  $("result-band").className = "band " + kind;
  $("result-icon").textContent = icon;
  $("result-head").textContent = head;
  $("result-sub").textContent = sub;
  $("r-ar").textContent = r.ar_found ? `${ar} van ${n}` : r.ar_status;
  $("r-ar").title = r.ar_status;
  $("r-ctdb").textContent = r.ctdb_found ? `${ct} van ${n}` : r.ctdb_status;
  $("r-ctdb").title = r.ctdb_status;
  $("r-dr").textContent = `DR${r.album.dr}`;
  $("r-lufs").textContent = `${num(r.album.lufs)} LUFS · LRA ${num(r.album.lra)}`;
  $("result").classList.remove("hidden");
}

// --- Herkenning via de Discogs-collectie ---
function renderIdent(c, title, sub = "", kind = "") {
  $("ident").className = "ident " + kind;
  $("ident-icon").textContent = kind === "ok" ? "✓" : kind === "warn" ? "!" : "?";
  $("ident-title").textContent = title;
  $("ident-sub").textContent = sub;
  $("ident-sub").title = sub;
  $("btn-matrix").classList.toggle("hidden", !(c && c.matrix));
  $("btn-discogs").classList.toggle("hidden", !c);
}

async function identifyDisc() {
  if (!disc) return;
  try {
    const r = await invoke("identify_disc");
    const c = r.chosen;
    ident = c;
    if (!r.collection_size) {
      renderIdent(null, "Collectie nog niet opgehaald", settings.discogs_token ? "Wordt nu opgehaald…" : "Vul je Discogs-token in bij Instellingen.", "warn");
      return;
    }
    if (!c) {
      renderIdent(null, "Niet gevonden in je collectie", `Geen cd met ${disc.tracks.length} nummers en deze speelduren in de ${r.collection_size} cd's van je collectiemap.`, "warn");
      return;
    }
    const facts = [c.year || "", [c.label, c.catno].filter(Boolean).join(" "), c.country].filter(Boolean).join(" · ");
    const discNo = c.discs > 1 ? ` (cd ${c.disc} van ${c.discs})` : "";
    const parts = [facts + discNo];
    if (c.deviates) parts.unshift(`Speelduren wijken af (tot ${Math.round(c.max_diff)} s), controleer of dit de juiste cd is`);
    parts.push(c.matrix ? `Matrix-map: ${c.matrix.split(/[\\/]/).pop()}` : "Geen matrix-map met discogs-release.txt voor deze cd");
    if (!c.strong && !c.deviates) parts.push("let op: alleen het aantal nummers klopt, Discogs heeft geen speelduren");
    if (r.also.length) parts.push(`let op: ${r.also.length} andere cd in je collectie past precies even goed (${r.also.map((a) => a.release_id).join(", ")})`);
    const warn = !c.strong || r.also.length || !c.matrix;
    renderIdent(c, `${c.artist} – ${c.title}`, parts.join(" · "), warn ? "warn" : "ok");
  } catch (e) {
    renderIdent(null, "Herkennen mislukt", String(e), "warn");
  }
}

$("btn-matrix").onclick = () => ident && ident.matrix && invoke("open_folder", { path: ident.matrix });
$("btn-discogs").onclick = () => ident && invoke("open_release", { id: ident.release_id });

// Collectie bijwerken (op de achtergrond).
async function showCollectionInfo() {
  try {
    const i = await invoke("collection_info");
    $("coll-info").textContent = i.syncing
      ? "Bezig met bijwerken…"
      : i.count
        ? `${i.count} cd's van ${i.user}, bijgewerkt ${new Date(i.updated).toLocaleString("nl-NL")}`
        : "Nog niet opgehaald.";
    return i;
  } catch (_) {
    return null;
  }
}

async function syncCollection() {
  try {
    await invoke("sync_collection");
    status("Discogs-collectie bijwerken…", "busy");
    $("coll-info").textContent = "Bezig met bijwerken…";
  } catch (e) {
    $("coll-info").textContent = String(e);
  }
}
$("btn-sync").onclick = async () => {
  // Eerst de ingevulde gegevens bewaren, zodat het juiste token wordt gebruikt.
  settings.discogs_token = $("discogs-token").value.trim();
  settings.discogs_folder = Number($("discogs-folder").value.replace(/\D/g, "")) || 0;
  settings.matrix_dir = $("matrix-dir").value.trim();
  await invoke("save_settings", { settings });
  syncCollection();
};

listen("sync-progress", (e) => {
  const [done, total] = e.payload;
  const t = total ? `Discogs-collectie bijwerken: ${done} van ${total} nieuwe cd's…` : "Discogs-collectie bijwerken…";
  $("coll-info").textContent = t;
  if (!ripping) status(t, "busy");
});
listen("sync-done", (e) => {
  $("coll-info").textContent = `${e.payload} cd's in je collectiemap.`;
  if (!ripping) status(`Discogs-collectie bijgewerkt: ${e.payload} cd's.`, "ok");
  showCollectionInfo();
  if (disc) identifyDisc();
});
listen("sync-failed", (e) => {
  $("coll-info").textContent = String(e.payload);
  if (!ripping) status(`Discogs-collectie bijwerken mislukt: ${e.payload}`, "err");
});

/** Bij het starten: bijwerken als de collectie ouder is dan een dag. */
async function autoSync() {
  if (!settings.discogs_token) return;
  const i = await showCollectionInfo();
  if (!i || i.syncing) return;
  const age = i.updated ? Date.now() - new Date(i.updated).getTime() : Infinity;
  if (!i.count || age > 24 * 3600 * 1000 || i.folder !== settings.discogs_folder) syncCollection();
}

const openImage = () => lastResult && invoke("open_folder", { path: lastResult.image_dir });
$("btn-open").onclick = openImage;
$("btn-result-open").onclick = openImage;
$("btn-result-tracks").onclick = () => lastResult && invoke("open_folder", { path: lastResult.tracks_dir });
// Sluiten: lade open en het scherm leeg, klaar voor de volgende cd.
$("btn-result-close").onclick = () => {
  $("result").classList.add("hidden");
  eject();
};
$("btn-log").onclick = () => lastResult && invoke("open_log", { dir: lastResult.image_dir });

listen("rip-progress", (e) => setProgress(e.payload));
listen("rip-done", (e) => ripDone(e.payload));
listen("rip-failed", (e) => ripFailed(e.payload));
listen("rename-failed", (e) => status(String(e.payload), "err"));

loadSettings().then(() => {
  updateButtons();
  watchDrive();
  autoSync();
});
