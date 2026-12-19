// CD-Ripper – schermlogica.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let settings = { image_dir: "", tracks_dir: "", drive: "", scan_archive_dir: "", scanner_id: "", scan_dpi: 1200, scan_area_mm: 130, discogs_token: "" };
let disc = null; // ingelezen cd
let lastResult = null; // laatste rip
let ripping = false;
let starting = false; // rip wacht nog op het inlezen
let reading = false;
let project = null; // lopend project: { id, discs, ripped: [...] }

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
  $("btn-load-rip").disabled = busy;
  $("btn-rip").disabled = busy;
  $("btn-cancel").disabled = !ripping;
  $("btn-eject").disabled = busy;
  $("drive").disabled = busy;
  $("btn-ripLog").disabled = !lastResult;
  $("btn-image-folder").disabled = !lastResult;
  $("btn-tracks-folder").disabled = !lastResult;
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
    case "view-read": showPage("page-read"); renderRead(); break;
    case "settings": openSettings(); break;
    case "cancel-project": cancelProject(); break;
    case "scan-only": scanWithoutRip(); break;
    case "about": log("CD-Ripper – bitperfect rippen met AccurateRip en CTDB, en cd's scannen."); break;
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

function openSettings() {
  $("image-dir").value = settings.image_dir;
  $("tracks-dir").value = settings.tracks_dir;
  $("scan-archive-dir").value = settings.scan_archive_dir;
  $("scanner-id").innerHTML = `<option value="">(de eerste die Windows kent)</option>` +
    (settings.scanner_id ? `<option value="${esc(settings.scanner_id)}" selected>${esc(settings.scanner_name || settings.scanner_id)}</option>` : "");
  $("scan-dpi").value = String(settings.scan_dpi || 1200);
  $("scan-area").value = settings.scan_area_mm || 130;
  $("discogs-token").value = settings.discogs_token || "";
  $("discogs-data-dir").value = settings.discogs_data_dir || "";
  $("mb-data-dir").value = settings.mb_data_dir || "";
  if (typeof dumpShowStatus === "function") dumpShowStatus();
  if (typeof mbdumpShowStatus === "function") mbdumpShowStatus();
  $("settings-error").classList.add("hidden");
  $("settings").classList.remove("hidden");
}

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
  settings.discogs_token = $("discogs-token").value.trim();
  settings.discogs_data_dir = $("discogs-data-dir").value.trim();
  settings.mb_data_dir = $("mb-data-dir").value.trim();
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
function clearDisc() {
  disc = null;
  for (const id of ["d-offset", "d-length", "d-tracks", "d-mcn", "d-arid"]) $(id).textContent = "–";
  $("tracks").innerHTML = "";
}

/** Lade open: alle velden leeg. */
function clearAll() {
  clearDisc();
  lastResult = null;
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
  // MusicBrainz moet na de rip bereikbaar zijn; anders eerst vragen.
  if (!(await mbPreflight())) { status("Rip niet gestart."); return; }
  if (ripping) return;
  lastResult = null;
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

async function ripDone(done) {
  const r = done.result;
  if (disc) ripInfo[done.disc] = disc;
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
    status(`${quality}: cd ${done.disc} van ${done.discs}. Leg cd ${done.disc + 1} erin.`);
    log(`Leg cd ${done.disc + 1} van ${done.discs} in de lade; het rippen begint vanzelf.`);
  } else if (done.discs > 1) {
    status(`${quality}. Alle ${done.discs} cd's van het album zijn geript.`);
    log(`Album klaar: ${done.discs} cd's geript. Nu scannen.`);
  } else {
    status(`${quality}. Nu scannen.`);
  }
  refreshProject();
  updateButtons();
  // MusicBrainz raadplegen en laten bevestigen, daarna pas verder naar het scannen.
  if (!(done.loaded && (await mbRestore(done)))) await mbAfterRip(done);
  if (done.disc >= done.discs) openScanPage();
}

// --- Scannen: één cd per keer, beide kanten, kant herkennen zonder AI ---
let scanProj = null;
let scanDisc = 1;
let scanBusy = false;
// Per cd vier scans: 2× labelkant (tussendoor rondgedraaid), dan 2× speelkant.
const SCANS_PER_DISC = 4;
const firstScan = {}; // cd -> [{ path, score, preview }, …] (scans tot nu toe)
const previews = {}; // cd -> { play, label } (dataURL's)
const redo = new Set(); // cd's die opnieuw gescand worden
const inlayWait = new Set(); // cd's waarvan de vier cd-scans binnen zijn; nu nog de inlay (scan 5)
const hubWait = new Set(); // cd's waarvan de inlay binnen (of overgeslagen) is; nu nog de binnenring (scan 6)
const hubLabelWait = new Set(); // cd's waarbij je ook de binnenring van de labelkant wilt (scan 7)
const scanSrc = {}; // pad van een nieuwe scan -> { bron, bestand, tijd }
let scanRowSel = null; // aangeklikte rij in de tabel Scans: { disc, slot }

/** Legt per scan vast waar hij vandaan kwam en wat erop lag (Scans/scans.json). */
async function noteScans(disc, slots) {
  const cur = scanProj && scanProj.list.find((d) => d.disc === disc);
  const notes = { ...((cur && cur.notes && typeof cur.notes === "object") ? cur.notes : {}) };
  for (const [slot, v] of Object.entries(slots)) notes[slot] = { ...(notes[slot] || {}), ...v };
  try { await invoke("scan_note", { disc, notes }); } catch (e) { log(`Aantekeningen bij de scans opslaan lukte niet: ${e}`); }
}
const srcOf = (path, what) => ({ ...(scanSrc[path] || { bron: "scanner" }), wat: what });

function scanState(d) {
  if (inlayWait.has(d.disc)) return "inlay";
  if (hubWait.has(d.disc)) return "hub";
  if (firstScan[d.disc] && firstScan[d.disc].length) return "half";
  if (d.play && d.label && !redo.has(d.disc)) return "done";
  return "none";
}

/** Een eerdere rip van deze app laden: alsof hij net geript is (niets wordt overschreven). */
async function loadEarlierRip() {
  if (ripping || starting || reading) return;
  const dir = await window.__TAURI__.dialog.open({ directory: true, title: "Kies de map met Images en Tracks, de map van één rip, of een album (CD1, CD2…)" });
  if (!dir) return;
  let list;
  try {
    list = await invoke("find_rips", { path: dir });
  } catch (e) {
    status(String(e));
    log(`Eerdere rip laden: ${e}`);
    return;
  }
  const pick = list.length === 1 ? list[0] : await new Promise((res) => {
    const sel = $("rip-pick-list");
    sel.innerHTML = list.map((r, i) => `<option value="${i}">${esc(r.label)}</option>`).join("");
    sel.selectedIndex = list.length - 1;
    const dlg = $("rip-pick-dialog");
    const done = (v) => { dlg.classList.add("hidden"); res(v); };
    $("rip-pick-ok").onclick = () => done(list[sel.selectedIndex] || null);
    sel.ondblclick = () => done(list[sel.selectedIndex] || null);
    $("rip-pick-cancel").onclick = () => done(null);
    dlg.classList.remove("hidden");
    sel.focus();
  });
  if (!pick) return;
  let loaded;
  try {
    loaded = await invoke("load_rip", { discs: pick.discs });
  } catch (e) {
    status(String(e));
    log(`Eerdere rip laden: ${e}`);
    return;
  }
  for (const o of [firstScan, previews, ripInfo, mbInfo, readInfo]) for (const k of Object.keys(o)) delete o[k];
  scanDisc = 1;
  log(`Eerdere rip geladen: ${pick.label} (${loaded.length} cd${loaded.length > 1 ? "'s" : ""}). Er is niets opnieuw geript of overschreven.`);
  for (const l of loaded) {
    disc = l.info;
    renderDisc();
    await ripDone({ ...l.done, loaded: true });
  }
}
$("btn-load-rip").onclick = loadEarlierRip;

/** Scannen zonder te rippen. */
async function scanWithoutRip() {
  if (ripping) return;
  try {
    await invoke("scan_only_project");
    for (const k of Object.keys(firstScan)) delete firstScan[k];
    for (const k of Object.keys(previews)) delete previews[k];
    for (const k of Object.keys(ripInfo)) delete ripInfo[k];
    for (const k of Object.keys(mbInfo)) delete mbInfo[k];
    for (const k of Object.keys(readInfo)) delete readInfo[k];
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
  const n = cur && firstScan[cur.disc] ? firstScan[cur.disc].length : 0;
  const steps = [
    "leg de cd met de labelkant (bedrukte kant) naar beneden ergens op de glasplaat en klik op Scan now (scan 1 van 4).",
    "draai de cd een stuk rond, labelkant nog steeds naar beneden (precies een kwartslag hoeft niet), en klik op Scan now (scan 2 van 4).",
    "draai de cd om: speelkant (de glimmende kant) naar beneden, en klik op Scan now (scan 3 van 4).",
    "draai de cd een stuk rond, speelkant nog steeds naar beneden, en klik op Scan now (scan 4 van 4).",
  ];
  if (st === "inlay") text = `Cd ${scanDisc}: leg nu het inlaykaartje (de achterkant uit het doosje) met de bedrukte kant naar beneden op de glasplaat en klik op Scan now (scan 5 van 6). Geen inlay? Klik op Zonder inlay.`;
  else if (st === "hub" && hubLabelWait.has(scanDisc)) text = `Cd ${scanDisc}: draai de cd om (labelkant naar beneden), weer strak in de hoek met het pijltje, en klik op Scan now: de binnenring van de labelkant op 3200 dpi (scan 7). Toch niet? Klik op Zonder binnenring.`;
  else if (st === "hub") text = `Cd ${scanDisc}: leg de cd met de speelkant (glimmend) naar beneden strak in de hoek van de glasplaat met het pijltje en klik op Scan now: de binnenring op 3200 dpi (scan 6 van 6, een paar minuten). Overslaan? Klik op Zonder binnenring.`;
  else if (cur && n > 0) text = `Cd ${scanDisc}: ${steps[n]}`;
  else if (!p || !p.list.length) text = "Rip eerst een cd, of kies Bestand > Scannen zonder rip.";
  else if (st === "none") text = `Cd ${scanDisc}: ${steps[0]}`;
  else if (p.list.every((d) => scanState(d) === "done") && p.ripped_all) text = `Alle cd's zijn aan beide kanten gescand en opgeslagen.`;
  else if (p.list.every((d) => scanState(d) === "done")) text = `Cd ${scanDisc} is gescand. Leg cd ${p.list.length + 1} in de lade om verder te rippen.`;
  else text = `Cd ${scanDisc} is gescand.`;
  $("scan-instruction").textContent = text;
  renderScanTable(p, cur, st);
  const can = !!cur && !scanBusy;
  $("btn-scan").disabled = !can || st === "done";
  $("btn-scan-file").disabled = !can || st === "done" || st === "hub";
  $("btn-scan-swap").disabled = !can || st !== "done";
  $("btn-scan-redo").disabled = !can || st === "none";
  $("btn-scan-stop").disabled = !scanBusy;
  $("btn-scan-noinlay").disabled = !can || st !== "inlay";
  $("btn-scan-nohub").disabled = !can || st !== "hub";
  $("btn-scan-hub").disabled = !can;
  drawScanPreviews(cur, st);
}

const SLOTS = [["label", "Labelkant 1"], ["label2", "Labelkant 2"], ["play", "Speelkant 1"], ["play2", "Speelkant 2"], ["inlay", "Inlay"],
  ["hub_play", "Binnenring speelkant"], ["hub_play2", "Binnenring speelkant 2"], ["hub_label", "Binnenring labelkant"], ["hub_label2", "Binnenring labelkant 2"]];
const HUB_SLOTS = new Set(["hub_play", "hub_play2", "hub_label", "hub_label2"]);

/** De tabel Scans: alles van het scanproject dat nu loopt, per cd één rij per scan. */
function renderScanTable(p, cur, st) {
  const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const info = $("scan-info");
  if (!p || !p.list.length) { info.innerHTML = ""; $("scan-discs").innerHTML = ""; return; }
  const m = typeof mbInfo === "object" ? mbInfo[cur ? cur.disc : 1] : null;
  const rel = m && m.choice === "ja" && m.releases && m.releases[0];
  const dirOf = (f) => String(f || "").replace(/[\\/][^\\/]*$/, "");
  const first = p.list[0];
  const album = rel ? `${rel.artist} – ${rel.title}` : String(first.image_dir).split(/[\\/]/).filter(Boolean).pop();
  const scanned = p.list.reduce((a, d) => a + SLOTS.slice(0, 6).filter(([k]) => d[k]).length, 0);
  info.innerHTML = `<div><b>Album</b>${esc(album)}${rel ? "" : " <span class=\"muted\">(mapnaam)</span>"}</div>` +
    `<div><b>Cd's</b>${p.discs} (${p.list.length} geript${p.ripped_all ? ", alles geript" : ""}) · ${scanned} van ${p.list.length * 6} scans binnen · scanresolutie ${settings.scan_dpi || 1200} dpi</div>` +
    `<div><b>Rip</b>${esc(first.image_dir)}</div>` +
    `<div><b>Scans</b>${esc(first.image_dir)}${String(first.image_dir).includes("\\") ? "\\" : "/"}Scans · <b style="min-width:0">Artwork</b> ${esc(first.artwork_dir)}</div>`;
  const rows = [];
  for (const d of p.list) {
    const s2 = scanState(d);
    const k = (firstScan[d.disc] || []).length;
    rows.push(`<tr class="grp${d.disc === scanDisc ? " sel" : ""}" data-disc="${d.disc}"><td colspan="9">Cd ${d.disc}${s2 === "done" ? " – klaar" : s2 === "inlay" ? " – nu de inlay" : s2 === "hub" ? " – nu de binnenring" : k ? ` – ${k} van 4 cd-scans binnen` : ""}</td></tr>`);
    // Welke rij is nu aan de beurt?
    const busyNow = d.disc === scanDisc && s2 !== "done";
    const nowSlot = !busyNow ? null : s2 === "inlay" ? "inlay" : s2 === "hub" ? (hubLabelWait.has(d.disc) ? "hub_label" : "hub_play") : ["label", "label2", "play", "play2"][k] || null;
    SLOTS.forEach(([slot, name], i) => {
      const file = d[slot];
      const pending = i < 4 && !file && (firstScan[d.disc] || [])[i];
      const fi = (d.info && d.info[slot]) || null;
      const note = (d.notes && d.notes[slot]) || (pending ? scanSrc[pending.path] : null) || {};
      // Binnenring: de eerste van de speelkant is scan 6; de rest is een losse, optionele actie.
      if (HUB_SLOTS.has(slot) && !file && !(slot === "hub_play" && (s2 === "hub" || s2 === "done")) && !(slot === "hub_label" && hubLabelWait.has(d.disc))) return;
      let status = file ? "gescand" : pending ? "gescand (nog niet ingedeeld)" : "wacht";
      if (nowSlot === slot) status = scanBusy ? "bezig" : "nu aan de beurt";
      if (!file && (slot === "inlay" || slot === "hub_play") && s2 === "done") status = "overgeslagen";
      const w = note.wia || null;
      const wiaTxt = w ? ` (${w.via ? `${esc(w.via)}, ` : ""}${esc(w.format || "?")}${w.fallback ? `, teruggevallen; geprobeerd: ${esc(w.tried || "")}` : ""}${w.bits ? `, ${w.bits} bit` : ""}${w.device ? `, ${esc(w.device)}` : ""}${w.requested_dpi && w.dpi && w.dpi < w.requested_dpi * 0.97 ? `, <b>gevraagd ${w.requested_dpi} dpi, gekregen ${w.dpi}</b>` : ""})` : "";
      const bron = note.bron === "bestand" ? `bestand${note.bestand ? `: ${esc(String(note.bestand).split(/[\\/]/).pop())}` : ""}` : file || pending ? `scanner${wiaTxt}` : "";
      const dpi = fi && fi.dpi ? `${fi.dpi} dpi` : "";
      const px = fi && fi.w ? `${fi.w} × ${fi.h}` : "";
      const mmv = fi && fi.w && fi.dpi ? `${Math.round((fi.w / fi.dpi) * 25.4)} × ${Math.round((fi.h / fi.dpi) * 25.4)}` : "";
      const time = fi ? fi.time : note.tijd || "";
      const wat = note.wat || (file ? (slot === "inlay" ? "inlay" : "cd") : "");
      const artName = slot === "inlay" ? "inlay" : slot === "label" ? "labelkant" : slot === "play" ? "speelkant" : null;
      const art = !artName ? "" : (d.artwork || []).includes(artName) ? "✓" : file ? "nog niet" : "";
      const sel = scanRowSel && scanRowSel.disc === d.disc && scanRowSel.slot === slot;
      rows.push(`<tr data-disc="${d.disc}" data-slot="${slot}" class="${nowSlot === slot ? "now" : ""}${sel ? " sel" : ""}"><td>${name}</td><td class="${file ? "ok" : ""}">${status}</td><td>${bron}</td><td>${dpi}</td><td>${px}</td><td>${mmv}</td><td>${esc(time)}</td><td>${esc(wat)}</td><td>${art}</td></tr>`);
    });
  }
  $("scan-discs").innerHTML = rows.join("");
  for (const tr of document.querySelectorAll("#scan-discs tr")) {
    tr.onclick = () => {
      if (scanBusy) return;
      scanDisc = Number(tr.dataset.disc);
      scanRowSel = tr.dataset.slot ? { disc: scanDisc, slot: tr.dataset.slot } : null;
      renderScan();
    };
  }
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

const rowPreview = {}; // pad -> dataURL
/** De binnenring-scans (Scan Binnenring) klein in beeld, met dpi en hoe gescand. Klik = openen. */
function drawHubPreviews(cur) {
  for (const side of ["play", "label"]) {
    const c = $(`prev-hub-${side}`), cap = $(`cap-hub-${side}`);
    const path = cur && cur[`hub_${side}`];
    c.onclick = path ? () => invoke("open_folder", { path }).catch((e) => scanStatus(String(e), true)) : null;
    if (side === "label") {
      const b = $("btn-hub-label");
      b.classList.toggle("hidden", !!path || !cur || !cur.play || !cur.label || hubWait.has(cur.disc));
      b.disabled = scanBusy;
      b.onclick = () => scanHub({ side: "label" });
    }
    if (!path) {
      drawDataUrl(c, null);
      cap.textContent = cur && hubWait.has(cur.disc) && side === "play" ? "nu aan de beurt (scan 6)" : "nog niet gescand";
      continue;
    }
    const fi = (cur.info && cur.info[`hub_${side}`]) || null, note = (cur.notes && cur.notes[`hub_${side}`]) || {};
    const w = note.wia || {};
    const how = w.via || (w.format ? "WIA" : note.bron === "bestand" ? "bestand" : "");
    const extra = cur[`hub_${side}2`] ? " · plus een tweede scan" : "";
    cap.textContent = [fi && fi.dpi ? `${fi.dpi} dpi` : "", how ? `via ${how}` : "", fi && fi.w ? `${fi.w} × ${fi.h} px` : "", fi ? fi.time : note.tijd || ""].filter(Boolean).join(" · ") + extra;
    if (rowPreview[path] === undefined) {
      rowPreview[path] = null;
      scanThumb(path).then((u) => { rowPreview[path] = u; drawDataUrl(c, u); }).catch(() => {});
    }
    drawDataUrl(c, rowPreview[path]);
  }
}

async function drawScanPreviews(cur, st) {
  drawHubPreviews(cur);
  const a = $("prev-a"), b = $("prev-b");
  if (!cur) { drawDataUrl(a, null); drawDataUrl(b, null); return; }
  if (scanRowSel && scanRowSel.disc === cur.disc && cur[scanRowSel.slot]) {
    // Een aangeklikte scan: die links, de Artwork-versie (als die er is) niet; rechts leeg.
    const path = cur[scanRowSel.slot];
    $("cap-a").textContent = (SLOTS.find(([k]) => k === scanRowSel.slot) || [])[1] || "Scan";
    $("cap-b").textContent = "";
    drawDataUrl(b, null);
    if (!rowPreview[path]) {
      try { rowPreview[path] = await scanThumb(path); } catch (_) { rowPreview[path] = null; }
    }
    drawDataUrl(a, rowPreview[path]);
    return;
  }
  if (st === "inlay") st = "done";
  if (st === "half") {
    const list = firstScan[cur.disc];
    const last = list.length - 1;
    $("cap-a").textContent = `Scan ${last + 1}`;
    $("cap-b").textContent = last ? `Scan ${last}` : "";
    drawDataUrl(a, list[last].preview);
    drawDataUrl(b, last ? list[last - 1].preview : null);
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

/** Een klein voorbeeld van een hele scan (ook de inlay), voor de tabel Scans. */
async function scanThumb(path) {
  const { bmp } = await loadScan(path, 600);
  try {
    const c = document.createElement("canvas"); c.width = c.height = 300;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 300, 300);
    const f = Math.min(300 / bmp.width, 300 / bmp.height);
    ctx.drawImage(bmp, (300 - bmp.width * f) / 2, (300 - bmp.height * f) / 2, bmp.width * f, bmp.height * f);
    return c.toDataURL("image/jpeg", 0.85);
  } finally {
    bmp.close();
  }
}

/** Overzichtsscan van de hele glasplaat; geeft het gebied (mm) rond de cd terug, of
 *  { inlay: true } als er een inlay op het glas ligt en de gebruiker die als inlay wil. */
async function findDiscOnGlass() {
  scanStatus("Overzichtsscan van de glasplaat (de cd zoeken)…");
  scanSteps.step("pre");
  const pre = await invoke("scan_now", { disc: scanDisc, preview: true });
  scanSteps.step("find");
  const { bmp } = await loadScan(pre.path);
  try {
    const pxPerMm = pre.dpi / 25.4;
    // Ligt er een inlay (rechthoek, breder dan een cd) in plaats van een cd? Dan vragen.
    let inl = null;
    try { inl = await inlayOnPreview(bmp, pxPerMm); } catch { inl = null; }
    if (inl) {
      const yes = await window.__TAURI__.dialog.ask(`Op de glasplaat ligt geen cd maar een rechthoek van ongeveer ${inl.w} × ${inl.h} mm. Dit lijkt de inlay (het kaartje uit de achterkant van het doosje).\n\nAls inlay opslaan? Alleen de inlay wordt dan scherp gescand.`, { title: "Inlay op de glasplaat?", kind: "info", okLabel: "Ja, als inlay", cancelLabel: "Nee, het is een cd" }).catch(() => false);
      if (yes) {
        const region = inlayRegion(bmp, pxPerMm);
        if (!region) throw "Geen inlay gevonden op de glasplaat.";
        return { inlay: true, region };
      }
    }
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
    return { path, score, found: disc.found, wMm: bmp.width / pxPerMm, hMm: bmp.height / pxPerMm, ratio: Math.max(bmp.width, bmp.height) / Math.min(bmp.width, bmp.height), sure: !!dpi || fileDpi >= 150, preview: c.toDataURL("image/jpeg", 0.85) };
  } finally {
    bmp.close();
  }
}

async function handleScan(res) {
  const k = scanDisc;
  if (inlayWait.has(k) || res.inlay) {
    // Scan 5 (of een inlay die bij een cd-scan op het glas lag): rechtzetten, bijsnijden en
    // opslaan in de map Scans en de map Artwork.
    scanStatus("Inlay rechtzetten en bijsnijden…");
    await saveInlay(k, res.path);
    await noteScans(k, { inlay: srcOf(res.path, "inlay") });
    const wasWaiting = inlayWait.has(k);
    inlayWait.delete(k);
    await loadScanProject();
    if (!wasWaiting) {
      // De cd-scans lopen gewoon door.
      scanStatus("Inlay opgeslagen. Ga verder met de cd-scans.");
      return { inlayOnly: true, disc: k };
    }
    // Nu nog de binnenring (scan 6), of Zonder binnenring.
    hubWait.add(k);
    await loadScanProject();
    return { hubNext: true, disc: k };
  }
  scanStatus("Scan bekijken…");
  const cur = await analyseScan(res.path, res.dpi);
  const warn = cur.found ? "" : " Let op: er is geen cd herkend op de scan. Klik op Cd opnieuw als de scan niet goed is.";
  const list = (firstScan[k] = firstScan[k] || []);
  list.push(cur);
  if (list.length < SCANS_PER_DISC) {
    scanStatus(`Scan ${list.length} van ${SCANS_PER_DISC} binnen.` + warn, !cur.found);
    return { first: true, n: list.length, found: cur.found };
  }
  // Vier scans: 1–2 labelkant, 3–4 speelkant. Wijst de bedrukking duidelijk de andere kant
  // op (meer bedrukking = labelkant), dan geldt die.
  const avg = (a) => (a[0].score + a[1].score) / 2;
  let label = list.slice(0, 2), play = list.slice(2, 4);
  let note = "Kanten volgens de volgorde: scan 1–2 labelkant, scan 3–4 speelkant.";
  if (avg(play) > avg(label) * 1.25) { [label, play] = [play, label]; note = "Kanten herkend: scan 1–2 bleken de speelkant."; }
  await invoke("scan_assign", { disc: k, play: play[0].path, label: label[0].path, extra: false });
  await invoke("scan_assign", { disc: k, play: play[1].path, label: label[1].path, extra: true });
  await noteScans(k, { label: srcOf(label[0].path, "cd (labelkant)"), label2: srcOf(label[1].path, "cd (labelkant)"), play: srcOf(play[0].path, "cd (speelkant)"), play2: srcOf(play[1].path, "cd (speelkant)") });
  delete firstScan[k];
  redo.delete(k);
  previews[k] = { play: play[0].preview, label: label[0].preview };
  log(`Cd ${k} gescand: 2× labelkant en 2× speelkant opgeslagen in de map Scans van de cd.`);
  scanStatus(note + warn, !cur.found);
  // Nu nog de inlay (scan 5), of Zonder inlay.
  inlayWait.add(k);
  await loadScanProject();
  return { first: true, n: SCANS_PER_DISC, found: true, inlayNext: true };
}

async function doScan(fromFile) {
  if (scanBusy) return;
  if (!fromFile && hubWait.has(scanDisc)) return scanHub({ auto: true, side: hubLabelWait.has(scanDisc) ? "label" : "play" });
  let source = null, after = null;
  if (fromFile) {
    source = await window.__TAURI__.dialog.open({ title: "Kies 1 tot 5 bestanden (Ctrl-klik voor meer): labelkant, speelkant, inlay", multiple: true, filters: [{ name: "Scans", extensions: ["jpg", "jpeg", "png"] }] });
    if (Array.isArray(source)) {
      if (!source.length) return;
      if (source.length > 1) return importMany(source);
      source = source[0];
    }
    if (!source) return;
  }
  scanBusy = true;
  renderScan();
  try {
    let res;
    const dpi = settings.scan_dpi || 1200;
    const glass = !fromFile && inlayWait.has(scanDisc);
    scanSteps.start(fromFile
      ? [{ id: "import", label: "Bestand overnemen", secs: 2 }, { id: "check", label: "Scan bekijken", secs: 5 }]
      : glass
      ? [
          { id: "pre", label: "Prescan hele glasplaat (lamp warmt op)", secs: 60 },
          { id: "find", label: "Inlay zoeken", secs: 3 },
          { id: "glass", label: `Inlay scherp scannen op ${dpi} dpi`, secs: dpi >= 1200 ? 200 : 70 },
          { id: "check", label: "Inlay rechtzetten en bijsnijden", secs: 20 },
        ]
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
      scanSrc[res.path] = { bron: "bestand", bestand: source, tijd: new Date().toLocaleString("nl-NL") };
    } else {
      await ensureScanner();
      const inlayScan = async (region) => {
        scanStatus(`Inlay gevonden (${region.w} × ${region.h} mm met de rand erbij). Scherp scannen op ${dpi} dpi…`);
        return invoke("scan_now", { disc: scanDisc, preview: false, region });
      };
      if (glass) {
        const region = await findInlayOnGlass();
        scanSteps.step("glass");
        res = await inlayScan(region);
      } else {
        const region = await findDiscOnGlass();
        if (region && region.inlay) {
          scanSteps.step("scan" + dpi);
          res = { ...(await inlayScan(region.region)), inlay: true };
        } else {
          scanStatus(`Cd gevonden. Scannen op ${dpi} dpi… (dat duurt even)`);
          scanSteps.step("scan" + dpi);
          res = await invoke("scan_now", { disc: scanDisc, preview: false, region });
        }
      }
      scanSrc[res.path] = { bron: "scanner", tijd: new Date().toLocaleString("nl-NL"), wia: res.wia || null };
      if (!res.inlay) { const w = dpiWarning(res, dpi); if (w) log(`Cd ${scanDisc}: ${w}`); }
    }
    scanSteps.step("check");
    const h = await handleScan(res);
    await scanSteps.done("Scan klaar");
    after = h;
  } catch (e) {
    scanSteps.fail("Scannen mislukt");
    const noCd = /^Geen (cd|inlay) gevonden/.test(String(e));
    scanStatus(noCd ? String(e) : `${e} Geen scanner beschikbaar? Gebruik 'Bestand…' of kies de scanner bij Opties > Instellingen.`, true);
  }
  scanBusy = false;
  renderScan();
  if (after && after.inlayOnly) {
    try {
      await window.__TAURI__.dialog.message("De inlay is opgeslagen (rechtgezet en bijgesneden in de map Artwork).\n\nLeg nu de cd op de glasplaat en klik op Scan now.", { title: "Inlay opgeslagen", kind: "info" });
    } catch (_) { /* staat ook in de statusregel */ }
  } else if (after && after.inlayNext) {
    try {
      await window.__TAURI__.dialog.message(fromFile
        ? "De vier scans van de cd zijn binnen.\n\nKies nu met Bestand… de scan van het inlaykaartje, of klik op Zonder inlay."
        : "De vier scans van de cd zijn binnen.\n\nLeg nu het inlaykaartje (achterkant uit het doosje) met de bedrukte kant naar beneden op de glasplaat en klik op Scan now. Geen inlay? Klik op Zonder inlay.", { title: "Scan 5 van 5: inlay", kind: "info" });
    } catch (_) { /* melding staat ook in de instructie */ }
  } else if (after && after.first && after.found) {
    const next = [null, "Draai de cd een stuk rond (labelkant blijft beneden)", "Draai de cd om: speelkant naar beneden", "Draai de cd een stuk rond (speelkant blijft beneden)"][after.n];
    try {
      await window.__TAURI__.dialog.message(fromFile
        ? `Scan ${after.n} van ${SCANS_PER_DISC} is overgenomen.\n\nKies nu met Bestand… de volgende scan.`
        : `Scan ${after.n} van ${SCANS_PER_DISC} is klaar.\n\n${next} en klik op Scan now.`, { title: `Scan ${after.n + 1} van ${SCANS_PER_DISC}`, kind: "info" });
    } catch (_) { /* melding staat ook in de statusregel */ }
  } else if (after && after.hubNext) {
    try {
      await window.__TAURI__.dialog.message("De inlay is opgeslagen.\n\nNu de binnenring (scan 6 van 6): leg de cd met de speelkant naar beneden strak in de hoek van de glasplaat met het pijltje en klik op Scan now. Overslaan? Klik op Zonder binnenring.", { title: "Scan 6 van 6: binnenring", kind: "info" });
    } catch (_) { /* staat ook in de instructie */ }
  }
}

/** Prescan van de hele glasplaat; geeft het gebied (mm) van de inlay met 5 mm extra. */
async function findInlayOnGlass() {
  scanStatus("Prescan van de hele glasplaat (de inlay zoeken)…");
  scanSteps.step("pre");
  const pre = await invoke("scan_now", { disc: scanDisc, preview: true });
  scanSteps.step("find");
  const { bmp } = await loadScan(pre.path);
  try {
    const region = inlayRegion(bmp, pre.dpi / 25.4);
    if (!region) throw "Geen inlay gevonden op de glasplaat. Ligt het kaartje erop, met de bedrukte kant naar beneden, en is de klep dicht?";
    return region;
  } finally {
    bmp.close();
  }
}

/** De inlay rechtzetten en bijsnijden (map Scans en map Artwork) en vastleggen als inlay. */
async function saveInlay(k, path) {
  let p = path;
  try {
    const r = await inlayArtwork(k, path);
    p = r.path || path;
    log(`Cd ${k}: inlay ${Math.abs(r.deg) >= 0.05 ? `${r.deg.toFixed(2)}° rechtgezet en ` : ""}bijgesneden tot ${r.w} × ${r.h} pixels (3 pixels rand), opgeslagen in de map Artwork.`);
  } catch (e) {
    log(`Cd ${k}: inlay rechtzetten en bijsnijden lukte niet (${e.message || e}); de scan is ongewijzigd opgeslagen.`);
  }
  if (scanSrc[path] && p !== path) scanSrc[p] = scanSrc[path];
  await invoke("scan_assign", { disc: k, inlay: p });
}

/** Meerdere scanbestanden in één keer (tot 5 per cd). De app herkent zelf welk bestand de
 *  labelkant, de speelkant of de inlay is: een inlay heeft geen cd en is ongeveer 151×118 mm;
 *  de labelkant is het meest bedrukt. Twee scans van dezelfde kant: de tweede is de gedraaide
 *  (bij het lezen wordt de draaiing gemeten; is die niet duidelijk, dan telt hij niet mee). */
async function importMany(paths) {
  if (scanBusy) return;
  if (paths.length > 5) { scanStatus("Kies hoogstens 5 bestanden per cd (2× labelkant, 2× speelkant, inlay).", true); return; }
  scanBusy = true;
  renderScan();
  const k = scanDisc;
  let ok = false;
  try {
    scanSteps.start([{ id: "import", label: `${paths.length} bestanden overnemen`, secs: paths.length * 2 }, { id: "check", label: "Bekijken welke kant wat is", secs: paths.length * 5 }]);
    scanSteps.step("import");
    const got = [];
    for (const source of paths) {
      const r = await invoke("scan_import", { disc: k, source });
      scanSrc[r.path] = { bron: "bestand", bestand: source, tijd: new Date().toLocaleString("nl-NL") };
      got.push(r);
    }
    scanSteps.step("check");
    const all = [];
    for (const r of got) all.push(await analyseScan(r.path, r.dpi));
    const near = (a, b) => Math.abs(a - b) <= 20;
    // Een cd-scan is (bijna) vierkant. Een inlay is ongeveer 151×118 mm (verhouding 1,28); met
    // een bekende resolutie in het bestand telt de maat, anders alleen de verhouding.
    const isInlay = (a) => {
      if (!a.found) return true;
      if (a.ratio < 1.12) return false;
      if (a.sure) return near(Math.max(a.wMm, a.hMm), 151) && near(Math.min(a.wMm, a.hMm), 118);
      return a.ratio >= 1.15 && a.ratio <= 1.45;
    };
    const inlays = all.filter(isInlay), discs = all.filter((a) => !isInlay(a)).sort((a, b) => b.score - a.score);
    if (inlays.length > 1) throw `${inlays.length} bestanden zonder cd erop (inlay?). Kies er hoogstens één.`;
    if (discs.length < 2) throw "Kies minstens één scan van de labelkant en één van de speelkant.";
    // Splitsen waar het verschil in bedrukking het grootst is.
    let cut = 1, gap = -Infinity;
    for (let i = 1; i < discs.length; i++) { const g = discs[i - 1].score / Math.max(1e-6, discs[i].score); if (g > gap) { gap = g; cut = i; } }
    const label = discs.slice(0, cut), play = discs.slice(cut);
    if (label.length > 2 || play.length > 2) throw "Meer dan twee scans van één kant gevonden. Kies per kant hoogstens twee scans.";
    if (gap < 1.25) log("Let op: de kanten verschillen weinig in bedrukking; controleer of labelkant en speelkant goed herkend zijn (anders Wissel kanten).");
    await invoke("scan_assign", { disc: k, play: play[0].path, label: label[0].path, extra: false });
    if (play[1] || label[1]) await invoke("scan_assign", { disc: k, play: play[1] ? play[1].path : null, label: label[1] ? label[1].path : null, extra: true });
    if (inlays[0]) await saveInlay(k, inlays[0].path);
    const notes = { label: srcOf(label[0].path, "cd (labelkant)"), play: srcOf(play[0].path, "cd (speelkant)") };
    if (label[1]) notes.label2 = srcOf(label[1].path, "cd (labelkant)");
    if (play[1]) notes.play2 = srcOf(play[1].path, "cd (speelkant)");
    if (inlays[0]) notes.inlay = srcOf(inlays[0].path, "inlay");
    await noteScans(k, notes);
    delete firstScan[k];
    inlayWait.delete(k);
    redo.delete(k);
    previews[k] = { play: play[0].preview, label: label[0].preview };
    const what = `${label.length}× labelkant, ${play.length}× speelkant${inlays.length ? ", inlay" : ""}`;
    log(`Cd ${k}: bestanden herkend als ${what}.`);
    scanStatus(`Herkend: ${what}.`);
    await scanSteps.done("Bestanden overgenomen");
    ok = true;
  } catch (e) {
    scanSteps.fail("Overnemen mislukt");
    scanStatus(String(e), true);
  }
  scanBusy = false;
  await loadScanProject();
  if (ok) askRead(k);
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
$("btn-scan-hub").onclick = () => scanHub();

const HUB_DPI = 3200, HUB_HALF_MM = 30; // binnenring tot 24,5 mm + ruim 5 mm rand
// Via NAPS2 scant de scanner vanaf zijn hoek; boven deze maat (mm) wordt het vlak groot en traag.
const HUB_MAX_MM = 100, HUB_SECS_PER_MM = 2.4; // V800: 90 mm hoog op 3200 dpi ≈ 210 s

/** Melding als de scanner minder dpi gaf dan gevraagd (WIA kiest stil de dichtstbijzijnde). */
function dpiWarning(res, want) {
  const got = Number(res && res.dpi) || 0;
  if (!got || !want || got >= want * 0.97) return "";
  return `Let op: de scanner gaf ${got} dpi in plaats van de gevraagde ${want} dpi.`;
}

/** Scan Binnenring: prescan van de glasplaat, het midden van de cd zoeken, dan alleen een
 *  vierkant van 60 × 60 mm rond het midden op 3200 dpi. Opgeslagen als
 *  binnenring-speelkant(-2) of binnenring-labelkant(-2); bij het lezen gaat die voor. */
async function scanHub(opts = {}) {
  if (scanBusy) return;
  const k = scanDisc;
  const cur = scanProj && scanProj.list.find((d) => d.disc === k);
  if (!cur) return;
  const dlg = window.__TAURI__.dialog;
  // Scan 6 van de vaste volgorde: speelkant, de instructie zegt al waar de cd moet liggen.
  const auto = !!opts.auto;
  // Losse knop: de kant die nog ontbreekt staat voorop (meestal eerst de speelkant).
  const askSide = () => (cur.hub_play && !cur.hub_label
    ? dlg.ask("De binnenring van de speelkant is er al. Nu de labelkant (bedrukte kant naar beneden)?", { title: "Scan Binnenring", kind: "info", okLabel: "Labelkant (bedrukt)", cancelLabel: "Speelkant (glimmend)" }).then((v) => !v).catch(() => false)
    : dlg.ask("Welke kant ligt naar beneden op de glasplaat?", { title: "Scan Binnenring", kind: "info", okLabel: "Speelkant (glimmend)", cancelLabel: "Labelkant (bedrukt)" }).catch(() => true));
  const play = auto || opts.side ? opts.side !== "label" : await askSide();
  const side = play ? "play" : "label";
  const have = side === "play" ? cur.hub_play : cur.hub_label;
  let extra = false;
  if (have && !auto) {
    extra = await dlg.ask("Van deze kant is al een binnenring-scan. Opslaan als tweede scan (de cd tussendoor een stuk rondgedraaid, ter bevestiging)?\n\nNee = de eerste scan vervangen.", { title: "Scan Binnenring", kind: "info", okLabel: "Als tweede scan", cancelLabel: "Eerste vervangen" }).catch(() => false);
  }
  // Boven 1200 dpi kan de V800 alleen via TWAIN; dat doet NAPS2 (gratis). Zonder NAPS2: WIA.
  const naps2 = await invoke("naps2_status").catch(() => null);
  if (naps2 && !auto && !opts.placed) {
    const go = await dlg.ask("Leg de cd strak in de hoek van de glasplaat met het pijltje (daar begint de scanner). Bij 3200 dpi scant de scanner vanaf die hoek tot voorbij het midden van de cd: hoe dichter bij de hoek, hoe sneller.", { title: "Scan Binnenring", kind: "info", okLabel: "Ligt erin", cancelLabel: "Stoppen" }).catch(() => false);
    if (!go) return;
  }
  scanBusy = true;
  renderScan();
  let ok = false;
  try {
    await ensureScanner();
    scanSteps.start([
      { id: "pre", label: "Prescan hele glasplaat (lamp warmt op)", secs: 60 },
      { id: "find", label: "Midden van de cd zoeken", secs: 3 },
      { id: "hub", label: naps2 ? `Binnenring scannen op ${HUB_DPI} dpi (NAPS2)` : "Binnenring scannen (WIA)", secs: naps2 ? 230 : 240 },
      { id: "check", label: "Opslaan en controleren", secs: 10 },
    ]);
    scanStatus("Prescan van de glasplaat (de cd zoeken)…");
    scanSteps.step("pre");
    const pre = await invoke("scan_now", { disc: k, preview: true });
    scanSteps.step("find");
    const { bmp } = await loadScan(pre.path);
    let region;
    try {
      const pxPerMm = pre.dpi / 25.4;
      let found = [];
      try { found = locateDiscs(bmp, pxPerMm); } catch { found = []; }
      if (!found.length) throw "Geen cd gevonden op de glasplaat. Ligt de cd erop en is de klep dicht?";
      const cx = found[0].x / pxPerMm, cy = found[0].y / pxPerMm;
      const x = Math.max(0, Math.floor(cx - HUB_HALF_MM)), y = Math.max(0, Math.floor(cy - HUB_HALF_MM));
      region = { x, y, w: Math.ceil(cx + HUB_HALF_MM) - x, h: Math.ceil(cy + HUB_HALF_MM) - y };
    } finally {
      bmp.close();
    }
    let res;
    if (naps2) {
      // NAPS2 scant van de hoek tot en met het vierkant rond het midden.
      const pw = Math.ceil(region.x + region.w), ph = Math.ceil(region.y + region.h);
      const mins = Math.max(1, Math.round((ph * HUB_SECS_PER_MM) / 60));
      if (Math.max(pw, ph) > HUB_MAX_MM) {
        const go = await dlg.ask(`De cd ligt ver van de hoek met het pijltje. De scanner moet dan ${pw} × ${ph} mm scannen op ${HUB_DPI} dpi (ongeveer ${mins} minuten en een groot bestand).\n\nLeg de cd liever strak in die hoek en klik op Stoppen, dan opnieuw Scan Binnenring.`, { title: "Scan Binnenring", kind: "warning", okLabel: "Toch scannen", cancelLabel: "Stoppen" }).catch(() => false);
        if (!go) throw "Gestopt: leg de cd strak in de hoek met het pijltje en klik opnieuw op Scan Binnenring.";
      }
      scanStatus(`Midden gevonden. De binnenring scannen op ${HUB_DPI} dpi via NAPS2 (vlak ${pw} × ${ph} mm vanaf de hoek)… ongeveer ${mins} minuten.`);
      scanSteps.step("hub");
      res = await invoke("scan_hub_twain", { disc: k, region, dpi: HUB_DPI });
    } else {
      scanStatus(`Midden gevonden. De binnenring scannen (${region.w} × ${region.h} mm)… dat duurt een paar minuten.`);
      scanSteps.step("hub");
      res = await invoke("scan_now", { disc: k, preview: false, region, dpi: HUB_DPI });
    }
    scanSteps.step("check");
    // Staat het midden van de cd wel in het midden van de uitsnede? (Anders viel het vlak ernaast.)
    let off = 0;
    try {
      const { bmp: hb } = await loadScan(res.path, 1500);
      try {
        const ppm = hb.width / region.w, c = hubCenter(hb, ppm);
        off = Math.hypot(c.x - hb.width / 2, c.y - hb.height / 2) / ppm;
      } finally { hb.close(); }
    } catch { off = 0; }
    await invoke("scan_assign", { disc: k, hub: res.path, hub_side: side, extra });
    for (const p of Object.keys(rowPreview)) if (/binnenring-/i.test(p)) delete rowPreview[p];
    const slot = `hub_${side}${extra ? "2" : ""}`;
    await noteScans(k, { [slot]: { bron: "scanner", tijd: new Date().toLocaleString("nl-NL"), wat: `binnenring (${side === "play" ? "speelkant" : "labelkant"})`, wia: res.wia || null, gebied_mm: region } });
    log(`Cd ${k}: binnenring van de ${side === "play" ? "speelkant" : "labelkant"} gescand op ${res.dpi} dpi${naps2 ? " via NAPS2" : " via WIA"}${extra ? " (tweede scan)" : ""}. Bij het lezen gaat deze scan voor.`);
    const warn = [dpiWarning(res, HUB_DPI)];
    if (warn[0] && !naps2) warn.push("Installeer NAPS2 (gratis, naps2.com) om de binnenring op 3200 dpi te scannen.");
    if (off > 3.5) warn.push(`Het midden van de cd ligt ${off.toFixed(1)} mm naast het midden van de scan; misschien staat de binnenring er niet helemaal op.`);
    for (const w of warn.filter(Boolean)) log(`Cd ${k}: ${w}`);
    scanStatus(warn.filter(Boolean).length ? `Binnenring opgeslagen. ${warn.filter(Boolean).join(" ")}` : "Binnenring gescand en opgeslagen. Klik op Opnieuw lezen (scherm Gelezen) om hem te gebruiken.", warn.filter(Boolean).length > 0);
    await scanSteps.done("Binnenring gescand");
    ok = true;
  } catch (e) {
    scanSteps.fail("Scan Binnenring mislukt");
    scanStatus(String(e), true);
  }
  scanBusy = false;
  if (auto) {
    // Vaste stap: gelukt = (na de speelkant de keuze voor de labelkant, dan) de vraag om te lezen;
    // mislukt = de stap blijft staan.
    if (ok && side === "play") {
      const more = await dlg.ask("De binnenring van de speelkant is opgeslagen.\n\nOok de binnenring van de labelkant scannen (scan 7)? Soms staat daar extra tekst die door het plastic te zien is, zoals IFPI-codes of de perserij. Vaak is één kant genoeg.", { title: "Binnenring labelkant?", kind: "info", okLabel: "Ook labelkant", cancelLabel: "Nee, lezen" }).catch(() => false);
      if (more) {
        hubLabelWait.add(k);
        await loadScanProject();
        scanStatus("Draai de cd om (labelkant naar beneden), strak in de hoek met het pijltje, en klik op Scan now.");
        return;
      }
    }
    if (ok) { hubWait.delete(k); hubLabelWait.delete(k); }
    await loadScanProject();
    if (ok) askRead(k);
    return;
  }
  await loadScanProject();
  // Na de speelkant: ook de labelkant? (Vaak is één kant genoeg.)
  if (ok && side === "play" && !extra) {
    const more = await dlg.ask("De binnenring van de speelkant is opgeslagen.\n\nOok de binnenring van de labelkant scannen? Soms staat daar extra tekst die door het plastic te zien is, zoals IFPI-codes of de perserij. Vaak is één kant genoeg.", { title: "Binnenring labelkant?", kind: "info", okLabel: "Ook labelkant", cancelLabel: "Nee" }).catch(() => false);
    if (more) {
      const go = await dlg.ask("Draai de cd om: labelkant (bedrukt) naar beneden, weer strak in de hoek met het pijltje.", { title: "Binnenring labelkant", kind: "info", okLabel: "Ligt erin", cancelLabel: "Toch niet" }).catch(() => false);
      if (go) return scanHub({ side: "label", placed: true });
    }
  }
  if (ok && cur.play && cur.label) {
    const again = await dlg.ask("De binnenring is gescand. Nu opnieuw lezen met deze scan?", { title: "Scan Binnenring", kind: "info", okLabel: "Ja, lezen", cancelLabel: "Later" }).catch(() => false);
    if (again) readScans(k);
  }
}
$("btn-scan-noinlay").onclick = async () => {
  const k = scanDisc;
  if (!inlayWait.has(k)) return;
  inlayWait.delete(k);
  hubWait.add(k);
  scanStatus("Zonder inlay verder. Nu de binnenring (scan 6), of Zonder binnenring.");
  await loadScanProject();
};
$("btn-scan-nohub").onclick = async () => {
  const k = scanDisc;
  if (!hubWait.has(k)) return;
  hubWait.delete(k);
  hubLabelWait.delete(k);
  scanStatus("Zonder binnenring verder.");
  await loadScanProject();
  askRead(k);
};

/** Alle scans van cd k zijn binnen: eerst vragen, dan pas lezen (scherm Gelezen). */
async function askRead(k) {
  const left = scanProj && scanProj.list.some((d) => scanState(d) !== "done");
  scanStatus(left ? `Cd ${k} is helemaal gescand en opgeslagen.` : "Klaar: alle cd's zijn gescand en opgeslagen.");
  const go = await window.__TAURI__.dialog.ask(`De scans van cd ${k} zijn klaar. Nu lezen?\n\nLater kan ook: met de knop Lezen (scherm Gelezen) start je het zelf.`, { title: "Lezen", kind: "info", okLabel: "Ja, lezen", cancelLabel: "Later" }).catch(() => false);
  if (go) readScans(k);
}
$("btn-scan-swap").onclick = async () => {
  const cur = scanProj && scanProj.list.find((d) => d.disc === scanDisc);
  if (!cur || !cur.play || !cur.label) return;
  try {
    await invoke("scan_assign", { disc: cur.disc, play: cur.label, label: cur.play });
    if (cur.play2 && cur.label2) await invoke("scan_assign", { disc: cur.disc, play: cur.label2, label: cur.play2, extra: true });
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
  inlayWait.delete(scanDisc);
  hubWait.delete(scanDisc);
  hubLabelWait.delete(scanDisc);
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
$("btn-image-folder").onclick = () => invoke("open_folder", { path: lastResult.image_dir });
$("btn-tracks-folder").onclick = () => invoke("open_folder", { path: lastResult.tracks_dir });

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
  $("status-count").textContent = `${total} cd's · ${accurate} accuraat · ${total - accurate} niet accuraat`;
  $("ov-rows").innerHTML = rows
    .map((e) => {
      const rip = e.accurate ? `<span class="ok">Accuraat</span>` : e.suspicious ? `<span class="err">Leesfouten</span>` : `<span class="warn">Niet bevestigd</span>`;
      return `<tr data-id="${esc(e.id)}" class="${e.id === ovSelected ? "sel" : ""}"><td>${esc(e.date)}</td><td>${esc(e.artist)}</td><td>${esc(e.album)}</td>
        <td>${e.year || ""}</td><td class="mono">${esc(e.catno)}</td><td>${e.discs > 1 ? `${e.disc}/${e.discs}` : ""}</td>
        <td>${e.dr ? `DR${e.dr}` : ""}</td><td>${e.dr ? e.lufs.toFixed(1) : ""}</td><td>${rip}</td><td>${esc(e.verification)}</td></tr>`;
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
  $("ov-remove").disabled = !sel;
}

function ovSel() {
  return overview.find((x) => x.id === ovSelected);
}
$("ov-search").oninput = renderOverview;
$("ov-open").onclick = () => ovSel() && invoke("open_folder", { path: ovSel().image_dir });
$("ov-open-tracks").onclick = () => ovSel() && invoke("open_folder", { path: ovSel().tracks_dir });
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
  updateButtons();
  watchDrive();
});
