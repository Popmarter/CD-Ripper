// CD-Ripper – schermlogica.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let settings = { image_dir: "", tracks_dir: "", drive: "", discogs_token: "", folder_found: 0, folder_unsure: 0, scan_archive_dir: "", scanner_id: "", scan_dpi: 1200, scan_area_mm: 130 };
let disc = null; // ingelezen cd
let lastResult = null; // laatste rip
let saved = null; // na koppelen aan Discogs
let ripping = false;
let starting = false; // rip wacht nog op het inlezen
let reading = false;
let linkable = false; // rip wacht op een Discogs-keuze
let variantList = null;
let project = null; // lopend project: { id, discs, ripped: [...] }
let selectedVariant = null;

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

/** Sectoren (1/75 s) als m:ss. */
function dur(sectors) {
  const s = Math.round(sectors / 75);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function log(msg) {
  const t = new Date().toLocaleTimeString("nl-NL");
  const el = $("log");
  el.value += `[${t}] ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}

function status(msg) {
  $("status-main").textContent = msg;
}

function updateButtons() {
  // Tijdens inlezen, het starten van de rip en het rippen zelf alleen Stoppen aanbieden.
  const busy = ripping || starting || reading;
  $("btn-read").disabled = busy;
  $("btn-rip").disabled = busy;
  $("btn-cancel").disabled = !ripping;
  $("btn-eject").disabled = busy;
  $("drive").disabled = busy;
  $("btn-matrix").disabled = busy;
  $("btn-ripLog").disabled = !lastResult;
  $("btn-image-folder").disabled = !lastResult;
  $("btn-tracks-folder").disabled = !lastResult;
  $("btn-text-search").disabled = !linkable;
  $("btn-choose").disabled = !linkable || !selectedVariant;
  $("btn-not-found").disabled = !linkable || !(variantList && variantList.has_master);
  $("btn-discogs-page").disabled = !selectedVariant;
  for (const i of document.querySelectorAll("[data-filter], #ts-artist, #ts-title")) i.disabled = !linkable;
}

// --- Menu (native menubalk) ---
listen("menu", (e) => {
  switch (e.payload) {
    case "read": if (!$("btn-read").disabled) $("btn-read").onclick(); break;
    case "rip": if (!$("btn-rip").disabled) startRip(); break;
    case "eject": if (!$("btn-eject").disabled) eject(); break;
    case "view-rip": showPage("page-rip"); break;
    case "view-overview": showPage("page-overview"); break;
    case "view-scan": openScanPage(); break;
    case "view-cd": showPage("page-cd"); break;
    case "settings": openSettings(); break;
    case "cancel-project": cancelProject(); break;
    case "scan-only": scanWithoutRip(); break;
    case "about": log("CD-Ripper – bitperfect rippen met AccurateRip, CTDB en Discogs."); break;
  }
});

function showPage(id) {
  for (const p of document.querySelectorAll(".page")) p.classList.toggle("hidden", p.id !== id);
  if (id === "page-overview") loadOverview();
}

// --- Instellingen ---
async function loadSettings() {
  settings = await invoke("get_settings");
  const drives = await invoke("drives");
  $("drive").innerHTML = drives.length
    ? drives.map((d) => `<option ${d === settings.drive ? "selected" : ""}>${esc(d)}</option>`).join("")
    : `<option value="">(geen station)</option>`;
}

function folderOptions(folders, selected) {
  const opts = [`<option value="0">(geen)</option>`];
  for (const f of folders) {
    if (f.id === 0) continue; // "All" kan niet gekozen worden
    opts.push(`<option value="${f.id}" ${f.id === selected ? "selected" : ""}>${esc(f.name)} (${f.count})</option>`);
  }
  if (selected && !folders.some((f) => f.id === selected)) opts.push(`<option value="${selected}" selected>Map ${selected}</option>`);
  return opts.join("");
}

function openSettings() {
  $("image-dir").value = settings.image_dir;
  $("tracks-dir").value = settings.tracks_dir;
  $("scan-archive-dir").value = settings.scan_archive_dir;
  $("scanner-id").innerHTML = `<option value="">(de eerste die Windows kent)</option>` +
    (settings.scanner_id ? `<option value="${esc(settings.scanner_id)}" selected>${esc(settings.scanner_name || settings.scanner_id)}</option>` : "");
  $("scan-dpi").value = String(settings.scan_dpi || 1200);
  $("scan-area").value = settings.scan_area_mm || 130;
  $("ollama-model").value = settings.ollama_model || "";
  $("ollama-status").textContent = "";
  $("discogs-token").value = settings.discogs_token;
  $("folder-found").innerHTML = folderOptions([], settings.folder_found);
  $("folder-unsure").innerHTML = folderOptions([], settings.folder_unsure);
  $("settings-error").classList.add("hidden");
  $("settings").classList.remove("hidden");
  if (settings.discogs_token) fetchFolders();
}

async function fetchFolders() {
  $("settings-error").classList.add("hidden");
  $("btn-folders").disabled = true;
  try {
    const folders = await invoke("discogs_folders", { token: $("discogs-token").value.trim() });
    const keep = { found: Number($("folder-found").value), unsure: Number($("folder-unsure").value) };
    $("folder-found").innerHTML = folderOptions(folders, keep.found);
    $("folder-unsure").innerHTML = folderOptions(folders, keep.unsure);
  } catch (e) {
    $("settings-error").textContent = String(e);
    $("settings-error").classList.remove("hidden");
  }
  $("btn-folders").disabled = false;
}

$("btn-folders").onclick = fetchFolders;
$("btn-scanners").onclick = async () => {
  $("btn-scanners").disabled = true;
  try {
    const list = await invoke("scanner_list");
    const keep = $("scanner-id").value;
    $("scanner-id").innerHTML = `<option value="">(de eerste die Windows kent)</option>` +
      list.map((s) => `<option value="${esc(s.id)}" ${s.id === keep ? "selected" : ""}>${esc(s.name || s.id)}</option>`).join("");
    if (!list.length) {
      $("settings-error").textContent = "Windows kent geen scanner (WIA). Scannen kan dan alleen met 'Bestand kiezen…'.";
      $("settings-error").classList.remove("hidden");
    }
  } catch (e) {
    $("settings-error").textContent = String(e);
    $("settings-error").classList.remove("hidden");
  }
  $("btn-scanners").disabled = false;
};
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
  settings.scan_archive_dir = $("scan-archive-dir").value.trim();
  settings.scanner_id = $("scanner-id").value;
  settings.scanner_name = $("scanner-id").selectedOptions[0] ? $("scanner-id").selectedOptions[0].textContent : "";
  settings.scan_dpi = Number($("scan-dpi").value) || 1200;
  settings.scan_area_mm = Number($("scan-area").value) || 130;
  settings.ollama_model = $("ollama-model").value.trim();
  settings.discogs_token = $("discogs-token").value.trim();
  settings.folder_found = Number($("folder-found").value) || 0;
  settings.folder_unsure = Number($("folder-unsure").value) || 0;
  settings.drive = $("drive").value;
  await invoke("save_settings", { settings });
  $("settings").classList.add("hidden");
};
$("btn-ollama").onclick = async () => {
  settings.ollama_model = $("ollama-model").value.trim();
  await invoke("save_settings", { settings });
  $("ollama-status").textContent = "Controleren…";
  const st = await invoke("ollama_status").catch((e) => ({ message: String(e) }));
  $("ollama-status").textContent = st.message;
};
$("drive").onchange = async () => {
  present = false;
  settings.drive = $("drive").value;
  await invoke("save_settings", { settings });
};

// --- Inlezen ---
function clearDisc() {
  disc = null;
  for (const id of ["d-offset", "d-length", "d-tracks", "d-mcn", "d-arid"]) $(id).textContent = "–";
  $("tracks").innerHTML = "";
}

/** Lade open: alle velden leeg. */
function clearAll() {
  if (linkable) log("De rip is niet aan Discogs gekoppeld; hij staat als 'niet gekoppeld' in het overzicht.");
  clearDisc();
  clearVariants();
  lastResult = null;
  saved = null;
  linkable = false;
  $("progress-bar").style.width = "0";
  $("progress-text").textContent = "Gereed";
  $("log").value = "";
  status("Lade open. Plaats een cd.");
  updateButtons();
}

let readPromise = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Leest de cd in. Een net geplaatste cd draait vaak nog op: het station
 *  wacht dan zelf tot `waitSecs` seconden. Geeft true als het gelukt is. */
function readDisc(waitSecs = 0) {
  if (ripping) return Promise.resolve(false);
  if (readPromise) return readPromise;
  reading = true;
  updateButtons();
  disc = null;
  showPage("page-rip");
  clearAll();
  readingStatus("Cd gevonden, inlezen…");
  log(`Cd inlezen in station ${$("drive").value}…`);
  updateButtons();
  readPromise = (async () => {
    try {
      disc = await invoke("read_disc", { driveLetter: $("drive").value, waitSecs });
      renderDisc();
      log(`Cd ingelezen: ${disc.tracks.length} tracks, ${dur(disc.sectors)}, offset ${fmtOffset(disc.offset)} (${disc.offset_source}).`);
      if (!disc.subchannel_ok) log("Let op: het subkanaal was niet volledig leesbaar; pauzes zijn mogelijk onbekend.");
      readingStatus("Cd ingelezen.");
      status(project ? "Gereed om te rippen" : "Cd ingelezen. Kies hoeveel cd's het album heeft.");
      return true;
    } catch (e) {
      log(`Fout: ${e}`);
      readingStatus(`Inlezen mislukt: ${e}`);
      status(`Inlezen mislukt: ${e}. Klik op Start rip om het opnieuw te proberen.`);
      return false;
    } finally {
      reading = false;
      updateButtons();
      readPromise = null;
      updateButtons();
    }
  })();
  return readPromise;
}

/** Status in de statusbalk én in het venster "hoeveel cd's". */
function readingStatus(msg) {
  status(msg);
  $("project-reading").textContent = msg;
}
listen("disc-reading", (e) => reading && readingStatus(e.payload));

/** Cd erin: meteen inlezen. Bij een lopend project daarna direct rippen,
 *  anders tegelijk met het inlezen vragen hoeveel cd's het album heeft. */
function discInserted() {
  if (ripping) return;
  if (project) {
    readDisc(45).then((ok) => ok && startRip());
  } else {
    readDisc(45);
    openProjectDialog();
  }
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
      <td class="mono">${esc(t.isrc || "")}</td><td></td><td></td><td></td><td>${t.pre_emphasis ? "pre-emphasis" : ""}</td></tr>`,
    )
    .join("");
}

async function eject() {
  try {
    await invoke("eject", { driveLetter: $("drive").value });
    present = false;
    log("Lade geopend.");
  } catch (e) {
    log(`Lade openen mislukt: ${e}`);
  }
}

// --- Lade bewaken: cd erin = meteen inlezen, cd eruit = alles leeg ---
// Begint op false: ligt er bij het starten al een cd in, dan wordt die ingelezen.
let present = false;
let slowDrive = false;
async function watchDrive() {
  try {
    if (!ripping && !reading && $("drive").value) {
      const letter = $("drive").value;
      // Een station dat niet antwoordt mag het bewaken niet stilzetten.
      const now = await Promise.race([
        invoke("disc_present", { driveLetter: letter }),
        sleep(15000).then(() => "timeout"),
      ]);
      if (now === "timeout") {
        if (!slowDrive) status(`Station ${letter} reageert niet. Klik op Start rip als er een cd in ligt.`);
        slowDrive = true;
      } else {
        if (slowDrive) status("Gereed. Leg een cd in de lade.");
        slowDrive = false;
        if (present === false && now) {
          log("Cd geplaatst.");
          discInserted();
        } else if (present === true && !now && !reading) {
          disc = null; // cd eruit: niet per ongeluk de vorige cd rippen
          $("project-dialog").classList.add("hidden");
        }
        present = now;
      }
    } else if (!$("drive").value && !ripping) {
      status("Geen cd-station gevonden. Kies het station bovenaan of sluit het aan.");
    }
  } catch (_) {
    // volgende ronde opnieuw
  }
  setTimeout(watchDrive, 1000);
}

$("btn-read").onclick = () => (project ? readDisc(20) : discInserted());
$("btn-eject").onclick = eject;

// --- Rippen ---
async function startRip() {
  if (ripping || starting) return;
  showPage("page-rip");
  if (!project) {
    // Eerst vragen hoeveel cd's; het inlezen loopt intussen door.
    if (!disc && !reading) readDisc(20);
    openProjectDialog();
    return;
  }
  starting = true;
  updateButtons();
  if (!disc) status("De cd wordt ingelezen. Het rippen begint vanzelf.");
  try {
    if (readPromise) await readPromise;
    else if (!disc) await readDisc(20);
  } finally {
    starting = false;
    updateButtons();
  }
  if (!disc || ripping) return;
  if (linkable) log("Let op: de vorige rip is niet aan Discogs gekoppeld; hij staat als 'nog niet gekoppeld' in het overzicht.");
  linkable = false;
  lastResult = null;
  saved = null;
  clearVariants();
  ripping = true;
  updateButtons();
  setProgress({ stage: "Starten", done: 0, total: 1 });
  log(project.discs > 1
    ? `Rippen gestart: cd ${project.ripped.length + 1} van ${project.discs} (secure: twee volledige lezingen).`
    : "Rippen gestart (secure: twee volledige lezingen).");
  try {
    await invoke("start_rip", { driveLetter: $("drive").value });
  } catch (e) {
    ripFailed(String(e));
  }
}

$("btn-rip").onclick = startRip;
$("btn-cancel").onclick = () => {
  invoke("cancel_rip");
  log("Stoppen…");
};

let lastStage = "";
function setProgress(p) {
  const pct = p.total ? (100 * p.done) / p.total : 0;
  $("progress-bar").style.width = `${pct.toFixed(1)}%`;
  $("progress-text").textContent = `${p.stage} ${pct.toFixed(0)}%`;
  status(`${p.stage}…`);
  if (p.stage !== lastStage) {
    lastStage = p.stage;
    log(`${p.stage}…`);
  }
}

function ripFailed(msg) {
  if (msg.startsWith("Deze cd is al geript") || msg.startsWith("Geef eerst")) {
    window.__TAURI__.dialog.message(msg, { title: "CD-Ripper", kind: "info" }).catch(() => {});
  }
  ripping = false;
  lastStage = "";
  log(msg === "Rip gestopt." ? msg : `Fout: ${msg}`);
  status(msg);
  $("progress-bar").style.width = "0";
  $("progress-text").textContent = "Gereed";
  updateButtons();
}

function verdict(found, v) {
  if (!found) return "–";
  return v.confidence > 0 ? `<span class="ok">Accuraat (${v.confidence})</span>` : `<span class="err">Niet accuraat</span>`;
}

function ripDone(done) {
  const r = done.result;
  cdFacts[done.disc] = { disc, result: r, discs: done.discs };
  ripping = false;
  lastStage = "";
  lastResult = r;
  $("progress-bar").style.width = "100%";
  $("progress-text").textContent = "Klaar";
  const rows = r.tracks.map((t, i) => {
    const d = disc && disc.tracks[i];
    return `<tr><td class="num">${t.number}</td><td>${d ? dur(d.sectors) : ""}</td><td>${d && d.pregap ? dur(d.pregap) : ""}</td>
      <td class="mono">${esc((d && d.isrc) || "")}</td><td class="mono">${t.crc}</td>
      <td>${verdict(r.ar_found, t.ar)}</td><td>${verdict(r.ctdb_found, t.ctdb)}</td>
      <td>${t.suspicious ? `<span class="err">${t.suspicious}</span>` : "0"}</td></tr>`;
  });
  $("tracks").innerHTML = rows.join("");
  const min = Math.floor(r.seconds / 60);
  log(`Rip klaar in ${min}:${String(r.seconds % 60).padStart(2, "0")}. CRC hele cd: ${r.disc_crc}.`);
  log(`AccurateRip: ${r.ar_status}. CTDB: ${r.ctdb_status}.`);
  if (r.accurate) log("Uitslag: alle tracks accuraat geript.");
  else if (r.suspicious) log(`Uitslag: ${r.suspicious} verdachte sector(en); rip mogelijk niet exact.`);
  else log("Uitslag: geen leesfouten, maar niet elke track is bevestigd.");
  const L = r.loudness;
  if (L) log(`Dynamiek: DR${L.dr}. Luidheid: ${L.lufs.toFixed(1)} LUFS, loudness range ${L.lra.toFixed(1)} LU, true peak ${L.true_peak_db.toFixed(1)} dBTP (dr.txt en lufs.txt).`);
  log(`Image, cue en logboek: ${r.image_dir}`);
  log(`Losse tracks: ${r.tracks_dir}`);
  if (done.ejected) {
    present = false;
    log("Lade geopend.");
  }
  const quality = r.accurate ? "Accuraat geript" : "Geript, niet volledig bevestigd";
  if (done.disc < done.discs) {
    linkable = false;
    status(`${quality}: cd ${done.disc} van ${done.discs}. Leg cd ${done.disc + 1} erin.`);
    log(`Leg cd ${done.disc + 1} van ${done.discs} in de lade; het rippen begint vanzelf.`);
  } else if (done.discs > 1) {
    linkable = false;
    status(`${quality}. Alle ${done.discs} cd's van het album zijn geript.`);
    log(`Album klaar: ${done.discs} cd's geript. Nu scannen.`);
  } else {
    linkable = true;
    status(`${quality}. Nu scannen.`);
  }
  refreshProject();
  updateButtons();
  if (done.disc >= done.discs) openScanPage();
}

// --- Scannen: één cd per keer, beide kanten, kant herkennen zonder AI ---
let scanProj = null;
let scanDisc = 1;
let scanBusy = false;
const firstScan = {}; // cd -> { path, score, preview } (eerste van twee scans)
const previews = {}; // cd -> { play, label } (dataURL's)
const redo = new Set(); // cd's die opnieuw gescand worden

function scanState(d) {
  if (firstScan[d.disc]) return "half";
  if (d.play && d.label && !redo.has(d.disc)) return "done";
  return "none";
}

/** Scannen en codes lezen zonder te rippen (bijvoorbeeld om te testen). */
async function scanWithoutRip() {
  if (ripping) return;
  try {
    await invoke("scan_only_project");
    for (const k of Object.keys(firstScan)) delete firstScan[k];
    for (const k of Object.keys(previews)) delete previews[k];
    for (const k of Object.keys(cdFacts)) delete cdFacts[k];
    for (const k of Object.keys(cdInfo)) delete cdInfo[k];
    scanDisc = 1;
    log("Scannen zonder rip: de scans komen in het scanarchief.");
    await openScanPage();
  } catch (e) {
    log(`Fout: ${e}`);
  }
}

async function openScanPage() {
  showPage("page-scan");
  await loadScanProject();
}

async function loadScanProject() {
  scanProj = await invoke("scan_project").catch(() => null);
  if (scanProj) {
    const cur = scanProj.list.find((d) => d.disc === scanDisc);
    if (!cur || scanState(cur) === "done") {
      const next = scanProj.list.find((d) => scanState(d) !== "done");
      if (next) scanDisc = next.disc;
    }
  }
  renderScan();
}

function scanStatus(msg, err = false) {
  $("scan-status").textContent = msg;
  $("scan-status").classList.toggle("err", err);
}

function renderScan() {
  const p = scanProj;
  $("scan-project").textContent = p ? `– album van ${p.discs} cd's` : "";
  const cur = p && p.list.find((d) => d.disc === scanDisc);
  const st = cur ? scanState(cur) : null;
  let text = "";
  if (!p || !p.list.length) text = "Rip eerst een cd, of kies Bestand > Scannen zonder rip.";
  else if (st === "none") text = `Cd ${scanDisc}: leg de cd met de speelkant (de glimmende kant) naar beneden ergens op de glasplaat en klik op Scan now.`;
  else if (st === "half") text = `Cd ${scanDisc}: draai de cd om op dezelfde plek (bedrukte kant naar beneden) en klik op Scan now.`;
  else if (p.list.every((d) => scanState(d) === "done") && p.ripped_all) text = `Alle cd's zijn gescand. De codes worden gelezen; kijk op de cd-pagina.`;
  else if (p.list.every((d) => scanState(d) === "done")) text = `Cd ${scanDisc} is gescand. Leg cd ${p.list.length + 1} in de lade om verder te rippen.`;
  else text = `Cd ${scanDisc} is gescand.`;
  $("scan-instruction").textContent = text;
  $("scan-discs").innerHTML = (p ? p.list : [])
    .map((d) => {
      const s = scanState(d);
      const play = s === "done" ? "✓" : s === "half" ? "scan 1" : "–";
      const label = s === "done" ? "✓" : "–";
      return `<tr data-disc="${d.disc}" class="${d.disc === scanDisc ? "sel" : ""}"><td>Cd ${d.disc}</td><td>${play}</td><td>${label}</td></tr>`;
    })
    .join("");
  for (const tr of document.querySelectorAll("#scan-discs tr")) {
    tr.onclick = () => {
      if (scanBusy) return;
      scanDisc = Number(tr.dataset.disc);
      renderScan();
    };
  }
  const can = !!cur && !scanBusy;
  $("btn-scan").disabled = !can || st === "done";
  $("btn-scan-file").disabled = !can || st === "done";
  $("btn-scan-swap").disabled = !can || st !== "done";
  $("btn-scan-redo").disabled = !can || st === "none";
  $("btn-scan-stop").disabled = !scanBusy;
  drawScanPreviews(cur, st);
}

function drawDataUrl(canvas, url) {
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#222";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!url) return;
  const img = new Image();
  img.onload = () => ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  img.src = url;
}

async function drawScanPreviews(cur, st) {
  const a = $("prev-a"), b = $("prev-b");
  if (!cur) { drawDataUrl(a, null); drawDataUrl(b, null); return; }
  if (st === "half") {
    $("cap-a").textContent = "Scan 1";
    $("cap-b").textContent = "Scan 2 (nog niet)";
    drawDataUrl(a, firstScan[cur.disc].preview);
    drawDataUrl(b, null);
    return;
  }
  $("cap-a").textContent = "Speelkant";
  $("cap-b").textContent = "Labelkant";
  if (st === "done" && !previews[cur.disc] && cur.play && cur.label) {
    try {
      previews[cur.disc] = { play: (await analyseScan(cur.play, 0)).preview, label: (await analyseScan(cur.label, 0)).preview };
    } catch (_) { previews[cur.disc] = {}; }
  }
  const pv = st === "done" ? previews[cur.disc] || {} : {};
  drawDataUrl(a, pv.play);
  drawDataUrl(b, pv.label);
}

/** Laadt een scan, zoekt de cd en meet hoe "bedrukt" hij is. */
/** Laadt een scanbestand. maxSide > 0: het beeld verkleind tot die maat (scale geeft de
 *  factor), voor snelle stappen als kant herkennen en voorbeelden. */
async function loadScan(path, maxSide = 0) {
  const raw = await invoke("scan_read", { path });
  let bytes;
  if (typeof raw === "string") {
    const s = atob(raw);
    bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  } else bytes = new Uint8Array(raw);
  let bmp = await createImageBitmap(new Blob([bytes]));
  let scale = 1;
  const big = Math.max(bmp.width, bmp.height);
  if (maxSide && big > maxSide) {
    scale = maxSide / big;
    const small = await createImageBitmap(bmp, {
      resizeWidth: Math.round(bmp.width * scale), resizeHeight: Math.round(bmp.height * scale), resizeQuality: "high",
    });
    bmp.close();
    bmp = small;
  }
  return { bytes, bmp, scale };
}

/** Overzichtsscan van de hele glasplaat; geeft het gebied (mm) rond de cd terug. */
async function findDiscOnGlass() {
  scanStatus("Overzichtsscan van de glasplaat (de cd zoeken)…");
  scanSteps.step("pre");
  const pre = await invoke("scan_now", { disc: scanDisc, preview: true });
  scanSteps.step("find");
  const { bmp } = await loadScan(pre.path);
  try {
    const pxPerMm = pre.dpi / 25.4;
    let found = [];
    try { found = locateDiscs(bmp, pxPerMm); } catch { found = []; }
    if (!found.length) throw "Geen cd gevonden op de glasplaat. Ligt de cd erop en is de klep dicht?";
    if (found.length > 1) log(`Er liggen ${found.length} cd's op de glasplaat; de duidelijkste wordt gescand.`);
    const side = settings.scan_area_mm || 130;
    const cx = found[0].x / pxPerMm, cy = found[0].y / pxPerMm;
    const glassW = bmp.width / pxPerMm, glassH = bmp.height / pxPerMm;
    const x = Math.max(0, Math.min(cx - side / 2, glassW - side));
    const y = Math.max(0, Math.min(cy - side / 2, glassH - side));
    return { x: Math.round(x), y: Math.round(y), w: side, h: side };
  } finally {
    bmp.close();
  }
}

async function analyseScan(path, dpi) {
  // Verkleind (max. 2000 px): kant herkennen en het voorbeeld hebben geen 1200 dpi nodig.
  const { bytes, bmp, scale } = await loadScan(path, 2000);
  try {
    const fileDpi = readDpi(bytes);
    const useDpi = dpi || (fileDpi >= 150 ? fileDpi : settings.scan_dpi || 600);
    const pxPerMm = (useDpi / 25.4) * scale;
    const disc = singleDisc(bmp, pxPerMm);
    const score = printedScore(bmp, pxPerMm, disc.x, disc.y);
    const half = (CD_GEOM.outerR + 2) * pxPerMm;
    const c = document.createElement("canvas");
    c.width = c.height = 300;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 300, 300);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, disc.x - half, disc.y - half, 2 * half, 2 * half, 0, 0, 300, 300);
    return { path, score, found: disc.found, preview: c.toDataURL("image/jpeg", 0.85) };
  } finally {
    bmp.close();
  }
}

async function handleScan(res) {
  const k = scanDisc;
  scanStatus("Scan bekijken…");
  const cur = await analyseScan(res.path, res.dpi);
  const warn = cur.found ? "" : " Let op: er is geen cd herkend op de scan. Klik op Cd opnieuw als de scan niet goed is.";
  const first = firstScan[k];
  if (!first) {
    firstScan[k] = cur;
    scanStatus("Eerste kant binnen. Draai de cd om en klik op Scan now, of kies met Bestand… de andere kant." + warn, !cur.found);
    return { first: true, found: cur.found };
  }
  let play = first, label = cur;
  const ratio = Math.max(first.score, cur.score) / Math.max(1e-6, Math.min(first.score, cur.score));
  let note;
  if (ratio < 1.25) note = "De kanten waren niet duidelijk te onderscheiden: de eerste scan geldt als speelkant. Klopt dat niet, klik dan op Wissel kanten.";
  else {
    if (cur.score < first.score) { play = cur; label = first; }
    note = play === first ? "Kanten herkend." : "Kanten herkend (de labelkant was als eerste gescand).";
  }
  await invoke("scan_assign", { disc: k, play: play.path, label: label.path });
  delete firstScan[k];
  redo.delete(k);
  previews[k] = { play: play.preview, label: label.preview };
  log(`Cd ${k} gescand: speelkant en labelkant opgeslagen in de map Scans van de cd.`);
  scanStatus(note + warn, !cur.found);
  await loadScanProject();
  return { first: false, disc: k };
}

async function doScan(fromFile) {
  if (scanBusy) return;
  let source = null, after = null;
  if (fromFile) {
    source = await window.__TAURI__.dialog.open({ multiple: false, filters: [{ name: "Scans", extensions: ["jpg", "jpeg", "png"] }] });
    if (!source) return;
  }
  scanBusy = true;
  renderScan();
  try {
    let res;
    const dpi = settings.scan_dpi || 1200;
    scanSteps.start(fromFile
      ? [{ id: "import", label: "Bestand overnemen", secs: 2 }, { id: "check", label: "Scan bekijken", secs: 5 }]
      : [
          { id: "pre", label: "Overzichtsscan (lamp warmt op)", secs: 60 },
          { id: "find", label: "Cd zoeken", secs: 3 },
          { id: "scan" + dpi, label: `Scherpe scan op ${dpi} dpi`, secs: dpi >= 1200 ? 120 : 45 },
          { id: "check", label: "Scan bekijken", secs: 5 },
        ]);
    if (fromFile) {
      scanStatus("Bestand overnemen…");
      scanSteps.step("import");
      res = await invoke("scan_import", { disc: scanDisc, source });
    } else {
      await ensureScanner();
      const region = await findDiscOnGlass();
      scanStatus(`Cd gevonden. Scannen op ${dpi} dpi… (dat duurt even)`);
      scanSteps.step("scan" + dpi);
      res = await invoke("scan_now", { disc: scanDisc, preview: false, region });
    }
    scanSteps.step("check");
    const h = await handleScan(res);
    await scanSteps.done("Scan klaar");
    after = h;
  } catch (e) {
    scanSteps.fail("Scannen mislukt");
    const noCd = String(e).startsWith("Geen cd gevonden");
    scanStatus(noCd ? String(e) : `${e} Geen scanner beschikbaar? Gebruik 'Bestand…' of kies de scanner bij Opties > Instellingen.`, true);
  }
  scanBusy = false;
  renderScan();
  if (after && after.first && after.found) {
    try {
      await window.__TAURI__.dialog.message(fromFile
        ? "Kant 1 is overgenomen.\n\nKies nu met Bestand… de scan van de andere kant."
        : "Kant 1 is gescand.\n\nDraai de cd om op dezelfde plek en klik op Scan now.", { title: fromFile ? "Andere kant" : "Cd omdraaien", kind: "info" });
    } catch (_) { /* melding staat ook in de statusregel */ }
  } else if (after && !after.first) {
    // Beide kanten gescand (balk is vol): codes lezen en de uitgave zoeken.
    identifyDisc(after.disc);
  }
}

/** Nog geen scanner gekozen: zelf zoeken. Eén scanner (of één Epson/Perfection): die
 *  kiezen en onthouden. Anders vragen. */
async function ensureScanner() {
  if (settings.scanner_id) return;
  scanStatus("Scanner zoeken…");
  const list = await invoke("scanner_list");
  if (!list.length) throw "Windows kent geen scanner (WIA). Staat de scanner aan en aangesloten?";
  const pick = list.length === 1 ? list[0] : list.filter((x) => /perfection|epson|scan/i.test(x.name)).length === 1 ? list.find((x) => /perfection|epson|scan/i.test(x.name)) : null;
  if (!pick) {
    openSettings();
    throw "Er zijn meerdere scanners. Kies je scanner bij Instellingen (knop Zoeken) en klik op OK.";
  }
  settings.scanner_id = pick.id;
  settings.scanner_name = pick.name;
  await invoke("save_settings", { settings });
  log(`Scanner gekozen en onthouden: ${pick.name || pick.id}.`);
}

$("btn-scan").onclick = () => doScan(false);
$("btn-scan-stop").onclick = () => {
  invoke("scan_cancel");
  scanStatus("Stoppen…");
};
$("btn-scan-file").onclick = () => doScan(true);
$("btn-scan-swap").onclick = async () => {
  const cur = scanProj && scanProj.list.find((d) => d.disc === scanDisc);
  if (!cur || !cur.play || !cur.label) return;
  try {
    await invoke("scan_assign", { disc: cur.disc, play: cur.label, label: cur.play });
    const pv = previews[cur.disc];
    if (pv) previews[cur.disc] = { play: pv.label, label: pv.play };
    scanStatus("Kanten gewisseld.");
    await loadScanProject();
  } catch (e) {
    scanStatus(String(e), true);
  }
};
$("btn-scan-redo").onclick = () => {
  delete firstScan[scanDisc];
  delete previews[scanDisc];
  redo.add(scanDisc);
  scanStatus("Scan deze cd opnieuw; de nieuwe scans vervangen de oude.");
  renderScan();
};

// --- Project: een album van één of meer cd's ---
async function refreshProject() {
  project = await invoke("project_status").catch(() => null);
  $("project-info").textContent = project
    ? `– album van ${project.discs} cd's, ${project.ripped.length ? `${project.ripped.length} geript, ` : ""}nu cd ${project.ripped.length + 1}`
    : "";
}

function openProjectDialog() {
  if (ripping) return;
  if (!reading) $("project-reading").textContent = disc ? "Cd ingelezen." : "";
  $("project-other").value = "";
  $("project-dialog").classList.remove("hidden");
  $("project-dialog").querySelector("[data-discs='1']").focus();
}

async function chooseDiscs(n) {
  $("project-dialog").classList.add("hidden");
  try {
    project = await invoke("new_project", { discs: n });
    log(n > 1 ? `Nieuw project: album van ${n} cd's.` : "Nieuw project: album van 1 cd.");
    await refreshProject();
    startRip();
  } catch (e) {
    log(`Fout: ${e}`);
  }
}

for (const b of document.querySelectorAll("[data-discs]")) b.onclick = () => chooseDiscs(Number(b.dataset.discs));
$("project-other-ok").onclick = () => {
  const n = Number($("project-other").value);
  if (n >= 1 && n <= 20) chooseDiscs(n);
};
$("project-cancel").onclick = () => {
  $("project-dialog").classList.add("hidden");
  status("Niet geript. Kies Rippen om alsnog te beginnen.");
};

async function cancelProject() {
  if (!project) {
    log("Er loopt geen project.");
    return;
  }
  const ok = await window.__TAURI__.dialog.ask(
    `Het project (album van ${project.discs} cd's) afbreken?\nDe cd's die al geript zijn blijven staan.`,
    { title: "Project afbreken", kind: "warning", okLabel: "Ja", cancelLabel: "Nee" },
  );
  if (!ok) return;
  try {
    await invoke("cancel_project");
    log("Project afgebroken.");
  } catch (e) {
    log(`Fout: ${e}`);
  }
  refreshProject();
}

$("btn-ripLog").onclick = () => {
  if (!lastResult) return;
  $("log").value += "\n" + lastResult.log + "\n";
  $("log").scrollTop = $("log").scrollHeight;
};
$("btn-image-folder").onclick = () => invoke("open_folder", { path: (saved || lastResult).image_dir });
$("btn-tracks-folder").onclick = () => invoke("open_folder", { path: (saved || lastResult).tracks_dir });

// --- Discogs ---
function clearVariants() {
  variantList = null;
  selectedVariant = null;
  $("variants").innerHTML = "";
  $("variant-detail").value = "";
  $("variant-count").textContent = "";
  for (const i of document.querySelectorAll("[data-filter], #ts-artist, #ts-title")) i.value = "";
}

function currentFilter() {
  const f = {};
  for (const i of document.querySelectorAll("[data-filter]")) f[i.dataset.filter] = i.value.trim();
  return f;
}

async function startDiscogs() {
  clearVariants();
  log("Discogs doorzoeken (MusicBrainz-disc-ID en barcode van de cd)…");
  status("Zoeken op Discogs…");
  try {
    const list = await invoke("variant_search");
    renderVariants(list);
    if (list.artist && !$("ts-artist").value) $("ts-artist").value = list.artist;
    if (list.album && !$("ts-title").value) $("ts-title").value = list.album;
    for (const n of list.notes) log(n);
    if (list.variants.length) {
      log(`${list.variants.length} cd-varianten gevonden. Vul gegevens van je eigen cd in om te filteren.`);
      status(`${list.variants.length} varianten gevonden. Kies de juiste uitgave.`);
    } else {
      log("Geen varianten gevonden. Zoek op artiest en album.");
      status("Niets gevonden" + (list.notes.length ? ` (${list.notes[0]})` : "") + ". Vul artiest/album of barcode in en druk op Enter.");
    }
  } catch (e) {
    log(`Discogs: ${e}`);
    status(`Discogs: ${e}`);
  }
  updateButtons();
}

let filterTimer = null;
for (const input of document.querySelectorAll("[data-filter]")) {
  input.oninput = () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(applyFilter, 400);
  };
}

async function applyFilter() {
  if (!variantList) return;
  const f = currentFilter();
  try {
    let list = await invoke("variant_filter", { filter: f });
    renderVariants(list);
    while (list.pending > 0 && JSON.stringify(f) === JSON.stringify(currentFilter())) {
      status(`Gegevens ophalen van Discogs… (nog ${list.pending})`);
      list = await invoke("variant_filter", { filter: f });
      renderVariants(list);
    }
    status("Kies de juiste uitgave");
  } catch (e) {
    log(`Discogs: ${e}`);
  }
}

async function textSearch() {
  if (!linkable) return;
  const f = currentFilter();
  if (!$("ts-artist").value.trim() && !$("ts-title").value.trim() && !f.barcode && !f.catno) {
    if (!variantList) await startDiscogs();
    else await applyFilter();
    return;
  }
  status("Zoeken op Discogs…");
  try {
    const list = await invoke("variant_text_search", {
      artist: $("ts-artist").value, title: $("ts-title").value,
      barcode: f.barcode || "", catno: f.catno || "",
    });
    renderVariants(list);
    for (const n of list.notes) log(n);
    log(`Gezocht: ${variantList.variants.length} varianten.`);
    status(`${variantList.variants.length} varianten` + (list.notes.length ? ` (${list.notes[0]})` : ""));
    if (Object.values(currentFilter()).some((v) => v)) await applyFilter();
  } catch (e) {
    log(`Discogs: ${e}`);
    status(`Discogs: ${e}`);
  }
  updateButtons();
}

// Enter in een zoekveld: meteen zoeken (Discogs + filter).
for (const input of document.querySelectorAll("[data-filter], #ts-artist, #ts-title")) {
  input.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    clearTimeout(filterTimer);
    textSearch();
  });
}

$("btn-text-search").onclick = () => textSearch();

function renderVariants(list) {
  variantList = list;
  const shown = list.variants.filter((v) => v.matches !== false);
  if (selectedVariant && !shown.some((v) => v.id === selectedVariant)) {
    selectedVariant = null;
    $("variant-detail").value = "";
  }
  $("variant-count").textContent = list.variants.length ? `${shown.length} van ${list.variants.length} varianten passen` : "";
  $("variants").innerHTML = shown
    .map((v) => {
      const note = [v.hint, v.matches === null ? "nog te controleren" : ""].filter(Boolean).join(", ");
      return `<tr data-id="${v.id}" class="${v.id === selectedVariant ? "sel" : ""}${v.matches === null ? " dim" : ""}">
        <td>${esc(v.country)}</td><td>${v.released && v.released !== "0" ? esc(v.released) : ""}</td><td>${esc(v.label)}</td>
        <td class="mono">${esc(v.catno)}</td><td>${esc(v.format)}</td><td>${esc(note)}</td></tr>`;
    })
    .join("");
  for (const tr of document.querySelectorAll("#variants tr")) {
    tr.onclick = () => selectVariant(Number(tr.dataset.id));
    tr.ondblclick = () => selectVariant(Number(tr.dataset.id));
  }
  updateButtons();
}

async function selectVariant(id) {
  selectedVariant = id;
  for (const tr of document.querySelectorAll("#variants tr")) tr.classList.toggle("sel", Number(tr.dataset.id) === id);
  updateButtons();
  $("variant-detail").value = "Gegevens ophalen…";
  try {
    const r = await invoke("variant_detail", { id });
    if (selectedVariant !== id) return;
    const lines = [`${r.artist} – ${r.title}`, `${r.country} ${r.released || r.year}`];
    for (const [label, catno] of r.labels) lines.push(`${label} – ${catno}`);
    lines.push(r.formats.join(" + "), "");
    for (const i of r.identifiers) lines.push(`${i.kind}: ${i.value}${i.description ? ` (${i.description})` : ""}`);
    const cd = lastResult ? lastResult.tracks.length : 0;
    lines.push("", `Tracks: ${r.tracks.length}${cd && r.tracks.length !== cd ? `  (jouw cd: ${cd}!)` : ""}`);
    $("variant-detail").value = lines.join("\n");
  } catch (e) {
    $("variant-detail").value = String(e);
  }
}

$("btn-discogs-page").onclick = () =>
  selectedVariant && invoke("open_url", { url: `https://www.discogs.com/release/${selectedVariant}` });
$("btn-choose").onclick = () => selectedVariant && choose(selectedVariant);
$("btn-not-found").onclick = async () => {
  const ok = await window.__TAURI__.dialog.ask(
    "De juiste uitgave staat er niet tussen?\n\nDe hoofduitgave van het album komt dan in je collectiemap voor niet gevonden cd's, en de tracks krijgen alleen de algemene gegevens.",
    { title: "Niet gevonden", kind: "warning", okLabel: "Ja", cancelLabel: "Nee" },
  );
  if (ok) choose(null);
};

let choosingHere = false;
async function choose(id) {
  choosingHere = true;
  linkable = false;
  updateButtons();
  status("Taggen, opslaan en toevoegen aan Discogs…");
  log(id ? `Gekozen: Discogs-uitgave ${id}. Taggen en opslaan…` : "Niet gevonden: hoofduitgave van het album gebruiken…");
  try {
    saved = await invoke("choose_variant", { id });
    log(`Opgeslagen als ${saved.artist} – ${saved.album}.`);
    log(`Image: ${saved.image_dir}`);
    log(`Tracks: ${saved.tracks_dir}`);
    log(saved.discogs);
    status("Klaar. Plaats de volgende cd.");
  } catch (e) {
    linkable = true;
    log(`Fout: ${e}`);
    status("Koppelen mislukt");
  }
  choosingHere = false;
  updateButtons();
}

// --- Matrix Reader ---
$("btn-matrix").onclick = () => invoke("open_matrix");
// The Matrix Reader linked the rip to the release it found from the scans.
listen("rip-linked", (e) => {
  if (choosingHere) return;
  const [id, chosen] = e.payload;
  saved = chosen;
  linkable = false;
  log(`Matrix Reader koos Discogs-uitgave ${id}.`);
  log(`Opgeslagen als ${chosen.artist} – ${chosen.album}.`);
  log(`Image: ${chosen.image_dir}`);
  log(`Tracks: ${chosen.tracks_dir}`);
  log(chosen.discogs);
  status("Klaar (via Matrix Reader). Plaats de volgende cd.");
  updateButtons();
});

// --- Overzicht ---
let overview = [];
let ovSelected = null;

async function loadOverview() {
  overview = await invoke("rips");
  renderOverview();
}

function renderOverview() {
  const q = $("ov-search").value.trim().toLowerCase();
  const rows = overview.filter((e) => !q || `${e.artist} ${e.album} ${e.catno}`.toLowerCase().includes(q));
  const total = overview.length;
  const accurate = overview.filter((e) => e.accurate).length;
  const found = overview.filter((e) => e.discogs_status === "gevonden").length;
  const notFound = overview.filter((e) => e.discogs_status === "niet gevonden").length;
  $("status-count").textContent = `${total} cd's · ${accurate} accuraat · ${total - accurate} niet accuraat · Discogs: ${found} gevonden, ${notFound} niet gevonden, ${total - found - notFound} niet gekoppeld`;
  $("ov-rows").innerHTML = rows
    .map((e) => {
      const rip = e.accurate ? `<span class="ok">Accuraat</span>` : e.suspicious ? `<span class="err">Leesfouten</span>` : `<span class="warn">Niet bevestigd</span>`;
      const dc = e.discogs_status === "gevonden" ? "Gevonden" : e.discogs_status === "niet gevonden" ? `<span class="warn">Niet gevonden</span>` : `<span class="err">Niet gekoppeld</span>`;
      return `<tr data-id="${esc(e.id)}" class="${e.id === ovSelected ? "sel" : ""}"><td>${esc(e.date)}</td><td>${esc(e.artist)}</td><td>${esc(e.album)}</td>
        <td>${e.year || ""}</td><td class="mono">${esc(e.catno)}</td><td>${e.discs > 1 ? `${e.disc}/${e.discs}` : ""}</td>
        <td>${e.dr ? `DR${e.dr}` : ""}</td><td>${e.dr ? e.lufs.toFixed(1) : ""}</td><td>${rip}</td><td>${esc(e.verification)}</td><td>${dc}</td><td>${esc(e.discogs_folder)}</td></tr>`;
    })
    .join("");
  for (const tr of document.querySelectorAll("#ov-rows tr")) {
    tr.onclick = () => {
      ovSelected = tr.dataset.id;
      renderOverview();
    };
    tr.ondblclick = () => {
      const e = overview.find((x) => x.id === tr.dataset.id);
      if (e) invoke("open_folder", { path: e.image_dir });
    };
  }
  const sel = overview.find((x) => x.id === ovSelected);
  $("ov-open").disabled = !sel;
  $("ov-open-tracks").disabled = !sel;
  $("ov-discogs").disabled = !sel || !sel.discogs_release;
  $("ov-remove").disabled = !sel;
}

function ovSel() {
  return overview.find((x) => x.id === ovSelected);
}
$("ov-search").oninput = renderOverview;
$("ov-open").onclick = () => ovSel() && invoke("open_folder", { path: ovSel().image_dir });
$("ov-open-tracks").onclick = () => ovSel() && invoke("open_folder", { path: ovSel().tracks_dir });
$("ov-discogs").onclick = () => ovSel() && invoke("open_url", { url: `https://www.discogs.com/release/${ovSel().discogs_release}` });
$("ov-remove").onclick = async () => {
  const e = ovSel();
  if (!e) return;
  const ok = await window.__TAURI__.dialog.ask(`"${e.artist} – ${e.album}" uit het overzicht halen?\nDe bestanden blijven staan.`, {
    title: "Uit lijst",
    kind: "warning",
    okLabel: "Ja",
    cancelLabel: "Nee",
  });
  if (!ok) return;
  await invoke("remove_rip", { id: e.id });
  ovSelected = null;
  loadOverview();
};

listen("rip-progress", (e) => setProgress(e.payload));
listen("rip-done", (e) => ripDone(e.payload));
listen("rip-failed", (e) => ripFailed(e.payload));

loadSettings().then(async () => {
  await refreshProject();
  log("CD-Ripper gestart. Plaats een cd en kies Inlezen.");
  status("Gereed. Leg een cd in de lade.");
  if (!settings.discogs_token) log("Tip: vul je Discogs-token in via Opties > Instellingen.");
  updateButtons();
  watchDrive();
});
