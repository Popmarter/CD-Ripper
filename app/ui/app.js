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

// --- Scannen: per cd 5 scans, stap voor stap; pas na akkoord de volgende stap ---
let scanProj = null;
let scanDisc = 1;
let scanBusy = false;
const firstScan = {}; // (oud) niet meer gebruikt; leeggemaakt bij een nieuw project
const previews = {}; // (oud) idem
const scanSrc = {}; // pad van een nieuwe scan -> { bron, bestand, tijd }
const scoreCache = {}; // pad -> hoe bedrukt (kant herkennen)
const FLOW = [
  { slot: "inlay", name: "Inlay", file: "inlay", kind: "inlay", skip: true, glass: { inlay: true },
    todo: ["Haal het inlaykaartje (de achterkant) uit het doosje.", "Leg het met de <b>bedrukte kant naar beneden</b> op de glasplaat, ergens in het midden.", "Klep dicht en klik op <b>Scan</b>."] },
  { slot: "label", name: "Labelkant", file: "labelkant", kind: "cd", side: "label", glass: { down: "label" },
    todo: ["Haal de inlay van de glasplaat.", "Leg de cd met de <b>labelkant (bedrukt) naar beneden</b>.", "Schuif hem <b>strak in de hoek bij het pijltje</b>.", "Klep dicht en klik op <b>Scan</b>."] },
  { slot: "label2", name: "Labelkant gedraaid", file: "labelkant-2", kind: "cd", side: "label", extra: true, glass: { down: "label", turn: true },
    todo: ["Draai de cd op zijn plek <b>een kwartslag</b> rond (labelkant blijft beneden).", "Weer <b>strak in de hoek bij het pijltje</b>.", "Klep dicht en klik op <b>Scan</b>."] },
  { slot: "hub_label", name: "Binnenring labelkant", file: "binnenring-labelkant", kind: "hub", side: "label", glass: { down: "label", hub: true },
    todo: ["<b>Laat de cd liggen</b> zoals hij ligt (labelkant beneden, in de hoek).", "Klik op <b>Scan</b>. Alleen het midden wordt gescand, op 3200 dpi: dat duurt ruim 3 minuten."] },
  { slot: "hub_play", name: "Binnenring speelkant", file: "binnenring-speelkant", kind: "hub", side: "play", glass: { down: "play", hub: true },
    todo: ["<b>Draai de cd om</b>: de glimmende speelkant naar beneden.", "Weer <b>strak in de hoek bij het pijltje</b>.", "Klep dicht en klik op <b>Scan</b> (3200 dpi, ruim 3 minuten)."] },
];
const flowStep = (slot) => FLOW.find((s) => s.slot === slot);
const noteOf = (d, slot) => (d && d.notes && d.notes[slot]) || {};
const skippedSlot = (d, slot) => !!(d && noteOf(d, slot).overgeslagen && !d[slot]);
// Een stap is af als de scan er is en de gebruiker akkoord gaf (of hij is overgeslagen).
const stepDone = (d, s) => (!!d[s.slot] && !!noteOf(d, s.slot).akkoord) || skippedSlot(d, s.slot);
const nextStep = (d) => (d ? FLOW.find((s) => !stepDone(d, s)) || null : null);
const discOf = (k) => scanProj && scanProj.list.find((d) => d.disc === k);
const cap1 = (t) => t.charAt(0).toUpperCase() + t.slice(1);
let viewSlot = null; // een eerdere stap die de gebruiker aanklikte om te bekijken

/** Legt per scan vast waar hij vandaan kwam, wat erop lag, de controles en het akkoord (Scans/scans.json). */
async function noteScans(disc, slots) {
  const cur = discOf(disc);
  const notes = { ...((cur && cur.notes && typeof cur.notes === "object") ? cur.notes : {}) };
  for (const [slot, v] of Object.entries(slots)) notes[slot] = { ...(notes[slot] || {}), ...v };
  try { await invoke("scan_note", { disc, notes }); } catch (e) { log(`Aantekeningen bij de scans opslaan lukte niet: ${e}`); }
}
const srcOf = (path, what) => ({ ...(scanSrc[path] || { bron: "scanner" }), wat: what });

function scanState(d) {
  return nextStep(d) ? "busy" : "done";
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

const escH = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** De glasplaat getekend: het pijltje in de hoek, wat erop ligt en wat gescand wordt. */
function glassSvg(g) {
  const W = 300, H = 210, mm = 1.1; // 1,1 px per mm
  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
  s += `<rect x="1" y="1" width="${W - 2}" height="${H - 2}" fill="#dfe8ef" stroke="#666" stroke-width="2"/>`;
  s += `<path d="M4 4 L22 4 L4 22 Z" fill="#c62828"/>`;
  if (g.inlay) {
    const w = 151 * mm, h = 118 * mm, x = (W - w) / 2, y = (H - h) / 2;
    s += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#f4e6c8" stroke="#8a6d3b"/>`;
    s += `<text x="${W / 2}" y="${H / 2}" font-size="12" text-anchor="middle" font-weight="600">inlay</text><text x="${W / 2}" y="${H / 2 + 15}" font-size="11" text-anchor="middle">bedrukt naar beneden</text>`;
    s += `<rect x="3" y="3" width="${W - 6}" height="${H - 6}" fill="none" stroke="#1565c0" stroke-width="2" stroke-dasharray="6 4"/>`;
  } else {
    const r = 60 * mm, cx = 3 + r, cy = 3 + r;
    const fill = g.down === "play" ? "url(#shine)" : "#f2d0a4";
    s += `<defs><radialGradient id="shine"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#b8c0c8"/></radialGradient></defs>`;
    s += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="#555"/><circle cx="${cx}" cy="${cy}" r="${7.5 * mm}" fill="#dfe8ef" stroke="#555"/>`;
    s += `<text x="${cx}" y="${cy - 14}" font-size="11" text-anchor="middle" font-weight="600">${g.down === "play" ? "glimmend" : "bedrukt"}</text><text x="${cx}" y="${cy + 24}" font-size="11" text-anchor="middle" font-weight="600">naar beneden</text>`;
    if (g.turn) s += `<path d="M${cx + r + 14} ${cy - 30} A 34 34 0 0 1 ${cx + r + 14} ${cy + 30}" fill="none" stroke="#2e7d32" stroke-width="3"/><path d="M${cx + r + 6} ${cy + 26} L${cx + r + 14} ${cy + 34} L${cx + r + 22} ${cy + 24} Z" fill="#2e7d32"/><text x="${cx + r + 30}" y="${cy + 4}" font-size="11" fill="#2e7d32">kwartslag</text>`;
    if (g.hub) s += `<rect x="${cx - 30 * mm}" y="${cy - 30 * mm}" width="${60 * mm}" height="${60 * mm}" fill="none" stroke="#1565c0" stroke-width="2" stroke-dasharray="6 4"/>`;
    else s += `<rect x="3" y="3" width="${130 * mm}" height="${130 * mm}" fill="none" stroke="#1565c0" stroke-width="2" stroke-dasharray="6 4"/>`;
  }
  return s + "</svg>";
}

/** Het scherm Scannen: links de stappen, in het midden wat je doet, rechts de scan met de
 *  controles. Steeds hoogstens twee knoppen. */
function renderScan() {
  const p = scanProj;
  $("scan-project").textContent = p ? `– album van ${p.discs} cd's` : "";
  const cur = p && discOf(scanDisc);
  renderStepList(p, cur);
  const main = $("btn-wz-main"), second = $("btn-wz-second"), link = $("wz-file");
  second.classList.add("hidden");
  link.classList.add("hidden");
  $("wz-final").classList.add("hidden");
  $("wz-cols").classList.remove("hidden");
  if (!cur) {
    $("wz-title").textContent = "Scannen";
    $("wz-sub").textContent = "Rip eerst een cd, of kies Bestand > Scannen zonder rip.";
    $("wz-cols").classList.add("hidden");
    main.textContent = "Scan"; main.disabled = true;
    return;
  }
  const nx = nextStep(cur);
  const step = (viewSlot && flowStep(viewSlot)) || nx;
  if (!step) return renderFinal(cur);
  const n = FLOW.indexOf(step) + 1, note = noteOf(cur, step.slot), path = cur[step.slot];
  $("wz-title").textContent = `Cd ${scanDisc}, stap ${n} van ${FLOW.length}: ${step.name}${step.kind === "hub" ? " (3200 dpi)" : ""}`;
  $("wz-todo").innerHTML = step.todo.map((t) => `<li>${t}</li>`).join("");
  $("wz-glass").innerHTML = glassSvg(step.glass);
  $("wz-legend").textContent = step.kind === "hub" ? "Blauw gestippeld: wat gescand wordt (60 × 60 mm rond het midden)." : "Blauw gestippeld: wat gescand wordt.";
  const checks = note.checks || [];
  const shown = note.opnieuw ? null : path;
  $("wz-checks").innerHTML = shown ? checks.map((c) => `<li class="${c.ok ? "ok" : "warn"}">${c.ok ? "✓" : "⚠"} ${escH(c.text)}</li>`).join("") : "";
  drawStepImage(shown);
  if (scanBusy) {
    $("wz-sub").textContent = "Bezig met scannen. Laat de klep dicht.";
    main.textContent = "Stoppen"; main.disabled = false; main.dataset.act = "stop";
    return;
  }
  if (shown && (!note.akkoord || viewSlot)) {
    const warn = checks.some((c) => !c.ok);
    $("wz-todo-h").textContent = "Wat je deed";
    $("wz-sub").textContent = note.akkoord ? "Deze scan heb je al goedgekeurd. Niet goed? Klik op Opnieuw scannen." : `De scan is klaar${note.duur ? ` (${note.duur})` : ""}. Kijk of hij goed is: pas na je akkoord gaat de app verder. Klik op de scan om hem op ware grootte te openen.`;
    main.textContent = note.akkoord ? (nx ? `Verder met stap ${FLOW.indexOf(nx) + 1}` : "Verder") : warn ? "Toch gebruiken" : "Akkoord, volgende stap";
    main.dataset.act = note.akkoord ? "back" : "ok"; main.disabled = false;
    second.textContent = "Opnieuw scannen"; second.dataset.act = "rescan"; second.classList.remove("hidden");
    return;
  }
  $("wz-todo-h").textContent = "Wat je doet";
  $("wz-sub").textContent = skippedSlot(cur, step.slot) ? "Deze stap is overgeslagen. Wil je hem toch doen, volg dan de stappen en klik op Scan." : note.opnieuw ? "Opnieuw scannen: volg de stappen en klik op Scan. De nieuwe scan vervangt de oude." : "Volg de stappen hieronder en klik op Scan.";
  main.textContent = "Scan"; main.dataset.act = "scan"; main.disabled = false;
  if (step.skip && !skippedSlot(cur, step.slot)) { second.textContent = "Overslaan"; second.dataset.act = "skip"; second.classList.remove("hidden"); }
  link.classList.remove("hidden");
}

/** Links: per cd de stappen, met een vinkje bij wat klaar is. Klik op een stap met een scan: bekijken. */
function renderStepList(p, cur) {
  const box = $("wz-steps");
  if (!p || !p.list.length) { box.innerHTML = ""; return; }
  const rows = [];
  for (const d of p.list) {
    const nx = nextStep(d);
    if (p.list.length > 1) rows.push(`<div class="wz-disc${d.disc === scanDisc ? " sel" : ""}" data-disc="${d.disc}">Cd ${d.disc}${nx ? "" : " ✓"}</div>`);
    if (d.disc !== scanDisc) continue;
    FLOW.forEach((s, i) => {
      const note = noteOf(d, s.slot), done = stepDone(d, s), now = (viewSlot || (nx && nx.slot)) === s.slot;
      const fi = (d.info && d.info[s.slot]) || null;
      const sub = skippedSlot(d, s.slot) ? "overgeslagen" : d[s.slot] ? `${fi && fi.dpi ? `${fi.dpi} dpi · ` : ""}${note.akkoord ? "akkoord" : "wacht op akkoord"}` : now ? (scanBusy ? "bezig…" : "nu aan de beurt") : "";
      rows.push(`<div class="wz-st${done ? " done" : ""}${now ? " now" : ""}${d[s.slot] ? " has" : ""}" data-slot="${s.slot}"><div class="n">${done ? "✓" : i + 1}</div><div>${i + 1}. ${escH(s.name)}<small>${escH(sub)}</small></div></div>`);
    });
    rows.push(`<div class="wz-st${nx ? "" : " now"}" data-slot="__final"><div class="n">${FLOW.length + 1}</div><div>Controleren en lezen<small>alle scans op een rij</small></div></div>`);
  }
  box.innerHTML = rows.join("");
  for (const el of box.querySelectorAll(".wz-disc")) el.onclick = () => { if (scanBusy) return; scanDisc = Number(el.dataset.disc); viewSlot = null; renderScan(); };
  for (const el of box.querySelectorAll(".wz-st")) el.onclick = () => {
    if (scanBusy) return;
    const slot = el.dataset.slot;
    if (slot === "__final") { viewSlot = null; renderScan(); return; }
    const d = discOf(scanDisc);
    viewSlot = d && d[slot] && noteOf(d, slot).akkoord ? slot : null;
    renderScan();
  };
}

/** Laatste stap: alle scans op een rij, en één knop om te gaan lezen. */
function renderFinal(cur) {
  $("wz-title").textContent = `Cd ${scanDisc}: controleren en lezen`;
  $("wz-sub").textContent = "Alle scans zijn goedgekeurd. Klik links op een stap om een scan nog eens te bekijken of opnieuw te maken.";
  $("wz-cols").classList.add("hidden");
  const fin = $("wz-final");
  fin.classList.remove("hidden");
  fin.innerHTML = FLOW.map((s, i) => {
    const path = cur[s.slot], fname = path ? String(path).split(/[\\/]/).pop() : `${s.file}.png`, fi = (cur.info && cur.info[s.slot]) || null;
    return `<figure class="scan-card${path ? "" : " empty"}"><canvas width="150" height="150" data-path="${path ? escH(path) : ""}"></canvas><figcaption><b>${i + 1}. ${escH(s.name)}</b><span class="mono">${escH(fname)}</span><span class="muted">${path ? (fi && fi.dpi ? `${fi.dpi} dpi` : "") : "overgeslagen"}</span></figcaption></figure>`;
  }).join("");
  for (const c of fin.querySelectorAll("canvas")) {
    const path = c.dataset.path;
    if (!path) { const x = c.getContext("2d"); x.fillStyle = "#eee"; x.fillRect(0, 0, c.width, c.height); continue; }
    c.onclick = () => invoke("open_folder", { path }).catch((e) => scanStatus(String(e), true));
    if (rowPreview[path] === undefined) { rowPreview[path] = null; scanThumb(path).then((u) => { rowPreview[path] = u; drawDataUrl(c, u); }).catch(() => {}); }
    drawDataUrl(c, rowPreview[path]);
  }
  const main = $("btn-wz-main");
  const playOk = !!(cur.hub_play || cur.play);
  main.textContent = "Scans zijn goed, nu lezen"; main.dataset.act = "read";
  main.disabled = scanBusy || !cur.label || !playOk;
  if (!cur.label || !playOk) scanStatus("Voor het lezen zijn minstens de labelkant en de binnenring van de speelkant nodig.", true);
}

const bigPreview = {}; // pad -> dataURL (groot)
function drawStepImage(path) {
  const c = $("wz-img");
  c.onclick = path ? () => invoke("open_folder", { path }).catch((e) => scanStatus(String(e), true)) : null;
  c.classList.toggle("empty", !path);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#eee"; ctx.fillRect(0, 0, c.width, c.height);
  if (!path) { ctx.fillStyle = "#888"; ctx.font = "14px Segoe UI"; ctx.textAlign = "center"; ctx.fillText("Hier komt de scan", c.width / 2, c.height / 2); return; }
  if (bigPreview[path]) return drawDataUrl(c, bigPreview[path]);
  scanThumb(path, 840).then((u) => { bigPreview[path] = u; if ($("wz-img").onclick && viewPath() === path) drawDataUrl($("wz-img"), u); }).catch(() => {});
}
function viewPath() {
  const cur = discOf(scanDisc), step = cur && ((viewSlot && flowStep(viewSlot)) || nextStep(cur));
  return step && !noteOf(cur, step.slot).opnieuw ? cur[step.slot] : null;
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
async function scanThumb(path, size = 300) {
  const { bmp } = await loadScan(path, size * 2);
  try {
    const c = document.createElement("canvas"); c.width = c.height = size;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, size, size);
    const f = Math.min(size / bmp.width, size / bmp.height);
    ctx.drawImage(bmp, (size - bmp.width * f) / 2, (size - bmp.height * f) / 2, bmp.width * f, bmp.height * f);
    return c.toDataURL("image/jpeg", 0.85);
  } finally {
    bmp.close();
  }
}

/** Overzichtsscan van de hele glasplaat: waar ligt de cd (midden in mm vanaf de hoek)? */
async function findDiscOnGlass() {
  scanStatus("Overzichtsscan van de glasplaat (de cd zoeken)…");
  scanSteps.step("pre");
  const pre = await invoke("scan_now", { disc: scanDisc, preview: true });
  scanSteps.step("find");
  const { bmp } = await loadScan(pre.path);
  let found = [], pxPerMm = pre.dpi / 25.4, glassW, glassH;
  try {
    glassW = bmp.width / pxPerMm; glassH = bmp.height / pxPerMm;
    try { found = locateDiscs(bmp, pxPerMm); } catch { found = []; }
  } finally {
    bmp.close();
  }
  if (!found.length) throw "Geen cd gevonden op de glasplaat. Ligt de cd erop (in de hoek bij het pijltje) en is de klep dicht?";
  if (found.length > 1) log(`Er liggen ${found.length} cd's op de glasplaat; de duidelijkste wordt gescand.`);
  const cx = found[0].x / pxPerMm, cy = found[0].y / pxPerMm;
  return { cx, cy, glassW, glassH };
}

/** In de hoek: het midden van een cd van 120 mm ligt dan rond 60 mm van beide randen. */
const cornerCheck = (cx, cy) => (cx > 80 || cy > 80
  ? { ok: false, text: `De cd ligt niet in de hoek bij het pijltje (midden op ${Math.round(cx)} × ${Math.round(cy)} mm van de hoek).` }
  : { ok: true, text: "De cd ligt in de hoek bij het pijltje." });

async function scoreOf(path) {
  if (scoreCache[path] == null) scoreCache[path] = (await analyseScan(path, 0)).score;
  return scoreCache[path];
}

const HUB_PRINT = 3.2; // ring 24–29 mm: speelkant ≈ 2, bedrukt label ≥ 4 (gemeten op 7 scans)
const hubPrintCache = {};
/** Hoe bedrukt de ring van 24 tot 29 mm is, op een binnenring-scan of op een hele cd-scan. */
async function hubPrint(path) {
  if (hubPrintCache[path] != null) return hubPrintCache[path];
  const { bytes, bmp, scale } = await loadScan(path, 2000);
  try {
    const dpi = readDpi(bytes) || 1200, ppm = (dpi / 25.4) * scale;
    let cx, cy;
    if (bmp.width / ppm < 75) ({ x: cx, y: cy } = hubCenter(bmp, ppm));
    else ({ x: cx, y: cy } = singleDisc(bmp, ppm));
    return (hubPrintCache[path] = ringPrint(bmp, ppm, cx, cy, 24, 29));
  } finally {
    bmp.close();
  }
}

/** Ligt de goede kant beneden? Voor de binnenring: de ring van 24 tot 29 mm vergeleken met de
 *  labelkant-scan (daar begint bij bijna elke cd de bedrukking). */
async function sideCheck(cur, step, path) {
  if (step.kind === "cd") {
    const s = await scoreOf(path);
    return s >= 5 ? { ok: true, text: "Bedrukte kant: dit is de labelkant." } : { ok: false, text: "Weinig bedrukking: ligt de glimmende speelkant beneden? De labelkant moet naar beneden." };
  }
  const s = await hubPrint(path);
  const ref = cur.label ? await hubPrint(cur.label).catch(() => null) : null;
  const other = step.side === "play" ? cur.hub_label : cur.hub_play;
  const oth = other ? await hubPrint(other).catch(() => null) : null;
  if (step.side === "label") {
    if (s >= HUB_PRINT) return { ok: true, text: "Bedrukt rond de binnenring: dit is de labelkant." };
    if (ref != null && ref < HUB_PRINT) return { ok: true, text: "Het label is rond de binnenring niet bedrukt; de kant is niet te controleren." };
    return { ok: false, text: "Dit lijkt de speelkant (glimmend), niet de labelkant. Ligt de labelkant beneden?" };
  }
  const printed = s >= HUB_PRINT || (ref != null && ref >= HUB_PRINT && s >= ref * 0.6) || (oth != null && oth >= HUB_PRINT && s >= oth * 0.8);
  return printed ? { ok: false, text: "Dit lijkt de labelkant (bedrukt). Is de cd omgedraaid? De glimmende speelkant moet naar beneden." } : { ok: true, text: "Niet bedrukt rond de binnenring: dit is de speelkant." };
}

/** Een scan (of een gekozen bestand) voor de stap die nu aan de beurt is (of `slot`: opnieuw). */
async function doScan(fromFile, slot = null) {
  if (scanBusy) return;
  const k = scanDisc;
  const cur = discOf(k);
  if (!cur) return;
  const step = slot ? flowStep(slot) : nextStep(cur);
  if (!step) return;
  let source = null;
  if (fromFile) {
    source = await window.__TAURI__.dialog.open({ title: `Kies het bestand voor stap ${FLOW.indexOf(step) + 1}: ${step.name} (of Ctrl-klik meerdere bestanden: de app herkent ze zelf)`, multiple: true, filters: [{ name: "Scans", extensions: ["jpg", "jpeg", "png"] }] });
    if (Array.isArray(source)) {
      if (!source.length) return;
      if (source.length > 1) return importMany(source);
      source = source[0];
    }
    if (!source) return;
  }
  if (step.kind === "hub" && !fromFile) return scanHub(step);
  scanBusy = true;
  renderScan();
  const t0 = Date.now();
  try {
    const dpi = settings.scan_dpi || 1200;
    scanSteps.start(fromFile
      ? [{ id: "import", label: "Bestand overnemen", secs: 2 }, { id: "check", label: "Scan controleren", secs: 8 }]
      : step.kind === "inlay"
      ? [
          { id: "pre", label: "Prescan hele glasplaat (lamp warmt op)", secs: 60 },
          { id: "find", label: "Inlay zoeken", secs: 3 },
          { id: "glass", label: `Inlay scannen op ${dpi} dpi`, secs: dpi >= 1200 ? 200 : 70 },
          { id: "check", label: "Scan controleren", secs: 10 },
        ]
      : [
          { id: "pre", label: "Overzichtsscan (lamp warmt op)", secs: 60 },
          { id: "find", label: "Cd zoeken", secs: 3 },
          { id: "scan", label: `${step.name} scannen op ${dpi} dpi`, secs: dpi >= 1200 ? 120 : 45 },
          { id: "check", label: "Scan controleren", secs: 8 },
        ]);
    let res;
    const checks = [];
    if (fromFile) {
      scanSteps.step("import");
      res = await invoke("scan_import", { disc: k, source });
      scanSrc[res.path] = { bron: "bestand", bestand: source, tijd: new Date().toLocaleString("nl-NL") };
    } else {
      await ensureScanner();
      let region;
      if (step.kind === "inlay") region = await findInlayOnGlass();
      else {
        const g = await findDiscOnGlass();
        checks.push(cornerCheck(g.cx, g.cy));
        const side = settings.scan_area_mm || 130;
        region = { x: Math.round(Math.max(0, Math.min(g.cx - side / 2, g.glassW - side))), y: Math.round(Math.max(0, Math.min(g.cy - side / 2, g.glassH - side))), w: side, h: side };
      }
      scanStatus(`${step.name} scannen op ${dpi} dpi… (dat duurt even)`);
      scanSteps.step(step.kind === "inlay" ? "glass" : "scan");
      res = await invoke("scan_now", { disc: k, preview: false, region });
      scanSrc[res.path] = { bron: "scanner", tijd: new Date().toLocaleString("nl-NL"), wia: res.wia || null };
    }
    scanSteps.step("check");
    const w = dpiWarning(res, dpi);
    checks.unshift(w ? { ok: false, text: w } : { ok: true, text: `${res.dpi || dpi} dpi.` });
    const a = await analyseScan(res.path, res.dpi);
    scoreCache[res.path] = a.score;
    if (step.kind === "inlay") {
      const W = Math.max(a.wMm, a.hMm), H = Math.min(a.wMm, a.hMm);
      checks.push(Math.abs(W - 151) <= 20 && Math.abs(H - 118) <= 20 ? { ok: true, text: `Inlay gevonden (${Math.round(W)} × ${Math.round(H)} mm).` } : { ok: false, text: `De scan is ${Math.round(W)} × ${Math.round(H)} mm; een inlay is ongeveer 151 × 118 mm.` });
    } else if (!a.found) checks.push({ ok: false, text: "Er is geen cd herkend op de scan." });
    else checks.push(await sideCheck(cur, step, res.path));
    await storeScan(k, step, res.path, checks, Date.now() - t0);
    scanStatus("");
    await scanSteps.done(`${step.name} klaar: kijk of hij goed is`);
  } catch (e) {
    scanSteps.fail("Scannen mislukt");
    const plain = /^(Geen (cd|inlay) gevonden|Leg de cd)/.test(String(e));
    scanStatus(plain ? String(e) : `${e} Geen scanner beschikbaar? Kies de scanner bij Opties > Instellingen.`, true);
  }
  scanBusy = false;
  viewSlot = null;
  await loadScanProject();
}

const fmtDur = (ms) => { const s = Math.round(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`; };

/** De nieuwe scan op zijn plek in Scans (vervangt een oude), met de controles erbij; het
 *  akkoord geeft de gebruiker daarna. Artwork: bijgesneden (rechtgezet bij het lezen). */
async function storeScan(k, step, tmpPath, checks, ms) {
  if (step.kind === "inlay") await invoke("scan_assign", { disc: k, inlay: tmpPath });
  else if (step.kind === "hub") await invoke("scan_assign", { disc: k, hub: tmpPath, hub_side: step.side, extra: false });
  else await invoke("scan_assign", { disc: k, [step.side]: tmpPath, extra: !!step.extra });
  const wat = step.kind === "inlay" ? "inlay" : step.kind === "hub" ? `binnenring (${step.side === "play" ? "speelkant" : "labelkant"})` : `cd (${step.side === "label" ? "labelkant" : "speelkant"})`;
  await noteScans(k, { [step.slot]: { ...srcOf(tmpPath, wat), checks, akkoord: false, opnieuw: false, overgeslagen: false, duur: ms ? fmtDur(ms) : "" } });
  await loadScanProject();
  const cur = discOf(k);
  const path = cur && cur[step.slot];
  if (!path) return;
  for (const c of [rowPreview, bigPreview, scoreCache, hubPrintCache]) delete c[path];
  if (tmpPath !== path && scoreCache[tmpPath] != null) scoreCache[path] = scoreCache[tmpPath];
  for (const c of checks.filter((x) => !x.ok)) log(`Cd ${k}, ${step.name}: ${c.text}`);
  try {
    await slotArtwork(k, step.slot, path, 0);
    log(`Cd ${k}: ${step.name} opgeslagen in Scans (origineel) en Artwork (bijgesneden, witte achtergrond, 3 pixels rand).`);
  } catch (e) {
    log(`Cd ${k}: Artwork van ${step.name} maken lukte niet (${e.message || e}); het origineel staat in Scans.`);
  }
}

/** Akkoord op de scan die in beeld is: door naar de volgende stap. */
async function approveScan() {
  const cur = discOf(scanDisc);
  const step = cur && nextStep(cur);
  if (!step || !cur[step.slot] || scanBusy) return;
  await noteScans(scanDisc, { [step.slot]: { akkoord: true } });
  log(`Cd ${scanDisc}: ${step.name} goedgekeurd.`);
  viewSlot = null;
  await loadScanProject();
  const nx = nextStep(discOf(scanDisc));
  scanStatus(nx ? `${step.name} goedgekeurd. Nu stap ${FLOW.indexOf(nx) + 1}: ${nx.name}.` : "Alle scans zijn goedgekeurd.");
}

/** Opnieuw scannen: de stap die in beeld is toont weer wat je moet doen; de nieuwe scan
 *  vervangt de oude (Scans en Artwork). Tot die binnen is, blijft de oude staan. */
async function rescan() {
  const cur = discOf(scanDisc);
  const step = cur && ((viewSlot && flowStep(viewSlot)) || nextStep(cur));
  if (!step || scanBusy) return;
  await noteScans(scanDisc, { [step.slot]: { akkoord: false, opnieuw: true } });
  viewSlot = null;
  await loadScanProject();
  scanStatus(`${step.name} opnieuw: volg de stappen en klik op Scan. De nieuwe scan vervangt de oude, ook in Scans en Artwork.`);
}

/** Meerdere scanbestanden in één keer. De app herkent zelf: inlay (geen cd, ongeveer
 *  151 × 118 mm), binnenring (kleiner dan 75 mm; de kant aan de bedrukking op 24–29 mm) en
 *  labelkant (de eerste; een tweede is de gedraaide). Elke scan krijgt daarna een akkoord. */
async function importMany(paths) {
  if (scanBusy) return;
  scanBusy = true;
  renderScan();
  const k = scanDisc;
  try {
    scanSteps.start([{ id: "import", label: `${paths.length} bestanden overnemen`, secs: paths.length * 2 }, { id: "check", label: "Herkennen en controleren", secs: paths.length * 5 }]);
    scanSteps.step("import");
    const got = [];
    for (const source of paths) {
      const r = await invoke("scan_import", { disc: k, source });
      scanSrc[r.path] = { bron: "bestand", bestand: source, tijd: new Date().toLocaleString("nl-NL") };
      got.push(r);
    }
    scanSteps.step("check");
    const slots = {};
    const labels = [];
    for (const r of got) {
      const a = await analyseScan(r.path, r.dpi);
      scoreCache[r.path] = a.score;
      const big = Math.max(a.wMm, a.hMm);
      if (a.sure && big < 75) {
        const s = await hubPrint(r.path);
        const slot = s >= HUB_PRINT ? "hub_label" : "hub_play";
        if (slots[slot]) throw `Twee binnenring-scans van dezelfde kant (${flowStep(slot).name}). Kies er één.`;
        slots[slot] = r;
      } else if (!a.found || (a.ratio >= 1.15 && a.ratio <= 1.45)) {
        if (slots.inlay) throw "Twee bestanden zonder cd erop (inlay?). Kies er één.";
        slots.inlay = r;
      } else labels.push({ r, score: a.score });
    }
    if (labels.length > 2) throw "Meer dan twee scans van de labelkant. Kies er hoogstens twee.";
    labels.sort((a, b) => b.score - a.score);
    if (labels[0]) slots.label = labels[0].r;
    if (labels[1]) slots.label2 = labels[1].r;
    const cur = discOf(k);
    for (const slot of FLOW.map((s) => s.slot).filter((s) => slots[s])) {
      const step = flowStep(slot), r = slots[slot];
      const checks = [{ ok: true, text: `Uit een bestand: ${String(scanSrc[r.path].bestand).split(/[\\/]/).pop()}.` }];
      if (step.kind !== "inlay") checks.push(await sideCheck(discOf(k) || cur, step, r.path));
      await storeScan(k, step, r.path, checks, 0);
    }
    const what = FLOW.filter((s) => slots[s.slot]).map((s) => s.name.toLowerCase()).join(", ");
    log(`Cd ${k}: bestanden herkend als ${what}.`);
    scanStatus(`Herkend: ${what}. Kijk elke scan na en geef akkoord.`);
    await scanSteps.done("Bestanden overgenomen");
  } catch (e) {
    scanSteps.fail("Overnemen mislukt");
    scanStatus(String(e), true);
  }
  scanBusy = false;
  viewSlot = null;
  await loadScanProject();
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

const HUB_DPI = 3200, HUB_HALF_MM = 30; // binnenring tot 24,5 mm + ruim 5 mm rand
// Via NAPS2 scant de scanner vanaf zijn hoek; boven deze maat (mm) wordt het vlak groot en traag.
const HUB_MAX_MM = 100, HUB_SECS_PER_MM = 2.4; // V800: 90 mm hoog op 3200 dpi ≈ 210 s

/** Melding als de scanner minder dpi gaf dan gevraagd (WIA kiest stil de dichtstbijzijnde). */
function dpiWarning(res, want) {
  const got = Number(res && res.dpi) || 0;
  if (!got || !want || got >= want * 0.97) return "";
  return `Let op: de scanner gaf ${got} dpi in plaats van de gevraagde ${want} dpi.`;
}

/** Binnenring (stap 4 en 5): prescan van de glasplaat, het midden van de cd zoeken, dan
 *  alleen een vierkant van 60 × 60 mm rond het midden op 3200 dpi (via NAPS2/TWAIN; zonder
 *  NAPS2 via WIA, dat geeft op de V800 hoogstens 1200 dpi). */
async function scanHub(step) {
  if (scanBusy) return;
  const k = scanDisc;
  const cur = discOf(k);
  if (!cur) return;
  const naps2 = await invoke("naps2_status").catch(() => null);
  scanBusy = true;
  renderScan();
  const t0 = Date.now();
  try {
    await ensureScanner();
    scanSteps.start([
      { id: "pre", label: "Prescan hele glasplaat (lamp warmt op)", secs: 60 },
      { id: "find", label: "Midden van de cd zoeken", secs: 3 },
      { id: "hub", label: naps2 ? `Binnenring scannen op ${HUB_DPI} dpi (NAPS2)` : "Binnenring scannen (WIA)", secs: naps2 ? 230 : 240 },
      { id: "check", label: "Scan controleren", secs: 10 },
    ]);
    const g = await findDiscOnGlass();
    const checks = [cornerCheck(g.cx, g.cy)];
    const x = Math.max(0, Math.floor(g.cx - HUB_HALF_MM)), y = Math.max(0, Math.floor(g.cy - HUB_HALF_MM));
    const region = { x, y, w: Math.ceil(g.cx + HUB_HALF_MM) - x, h: Math.ceil(g.cy + HUB_HALF_MM) - y };
    let res;
    if (naps2) {
      // NAPS2 scant van de hoek tot en met het vierkant rond het midden: ligt de cd niet in de
      // hoek, dan wordt het vlak groot en duurt het lang. Eerst vragen.
      const pw = Math.ceil(region.x + region.w), ph = Math.ceil(region.y + region.h);
      const mins = Math.max(1, Math.round((ph * HUB_SECS_PER_MM) / 60));
      if (Math.max(pw, ph) > HUB_MAX_MM) {
        const go = await window.__TAURI__.dialog.ask(`De cd ligt niet in de hoek bij het pijltje. De scanner moet dan ${pw} × ${ph} mm scannen op ${HUB_DPI} dpi (ongeveer ${mins} minuten en een groot bestand).\n\nLeg de cd liever strak in die hoek.`, { title: "Cd niet in de hoek", kind: "warning", okLabel: "Toch scannen", cancelLabel: "Opnieuw leggen" }).catch(() => false);
        if (!go) throw "Leg de cd strak in de hoek bij het pijltje en klik opnieuw op Scan.";
      }
      scanStatus(`Midden gevonden. De binnenring scannen op ${HUB_DPI} dpi via NAPS2… ongeveer ${mins} minuten.`);
      scanSteps.step("hub");
      res = await invoke("scan_hub_twain", { disc: k, region, dpi: HUB_DPI });
    } else {
      scanStatus(`Midden gevonden. De binnenring scannen (${region.w} × ${region.h} mm)… dat duurt een paar minuten.`);
      scanSteps.step("hub");
      res = await invoke("scan_now", { disc: k, preview: false, region, dpi: HUB_DPI });
    }
    scanSrc[res.path] = { bron: "scanner", tijd: new Date().toLocaleString("nl-NL"), wia: res.wia || null };
    scanSteps.step("check");
    const dw = dpiWarning(res, HUB_DPI);
    checks.unshift(dw ? { ok: false, text: dw + (naps2 ? "" : " Installeer NAPS2 (gratis, naps2.com) om de binnenring op 3200 dpi te scannen.") } : { ok: true, text: `${res.dpi} dpi${naps2 ? " (via NAPS2)" : ""}.` });
    // Staat het midden van de cd wel in het midden van de uitsnede? (Anders viel het vlak ernaast.)
    let off = 0;
    try {
      const { bmp: hb } = await loadScan(res.path, 1500);
      try { const ppm = hb.width / region.w, c = hubCenter(hb, ppm); off = Math.hypot(c.x - hb.width / 2, c.y - hb.height / 2) / ppm; } finally { hb.close(); }
    } catch { off = 0; }
    checks.push(off > 3.5 ? { ok: false, text: `Het midden van de cd ligt ${off.toFixed(1)} mm naast het midden van de scan; misschien staat de binnenring er niet helemaal op.` } : { ok: true, text: `Het midden van de cd ligt ${off.toFixed(1)} mm naast het midden van de scan.` });
    checks.push(await sideCheck(cur, step, res.path));
    await storeScan(k, step, res.path, checks, Date.now() - t0);
    scanStatus("");
    log(`Cd ${k}: binnenring van de ${step.side === "play" ? "speelkant" : "labelkant"} gescand op ${res.dpi} dpi${naps2 ? " via NAPS2" : " via WIA"}.`);
    await scanSteps.done(`${step.name} klaar: kijk of hij goed is`);
  } catch (e) {
    scanSteps.fail("Binnenring scannen mislukt");
    scanStatus(String(e), true);
  }
  scanBusy = false;
  viewSlot = null;
  await loadScanProject();
}

$("btn-wz-main").onclick = async () => {
  const act = $("btn-wz-main").dataset.act;
  if (act === "stop") { invoke("scan_cancel"); scanStatus("Stoppen…"); return; }
  if (act === "scan") return doScan(false);
  if (act === "ok") return approveScan();
  if (act === "back") { viewSlot = null; renderScan(); return; }
  if (act === "read") {
    const cur = discOf(scanDisc);
    if (cur && cur.label && (cur.hub_play || cur.play) && !scanBusy) readScans(scanDisc);
  }
};
$("btn-wz-second").onclick = async () => {
  const act = $("btn-wz-second").dataset.act;
  if (act === "rescan") return rescan();
  if (act === "skip") {
    const cur = discOf(scanDisc);
    const step = cur && nextStep(cur);
    if (!step || !step.skip || scanBusy) return;
    await noteScans(scanDisc, { [step.slot]: { overgeslagen: true } });
    log(`Cd ${scanDisc}: ${step.name} overgeslagen.`);
    await loadScanProject();
  }
};
$("wz-file").onclick = (e) => { e.preventDefault(); doScan(true); };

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
// De lade gaat pas na de uitslag open (apart, hoogstens 20 seconden wachten).
listen("rip-ejected", (e) => {
  if (e.payload === "geopend") { present = false; log("Lade geopend."); }
  else { log(`Lade openen ${e.payload === "mislukt" ? "lukte niet" : "reageert niet"}: druk zelf op de knop van het station.`); status("Lade openen lukte niet: druk zelf op de knop van het station."); }
});

loadSettings().then(async () => {
  await refreshProject();
  log("CD-Ripper gestart. Plaats een cd en kies Inlezen.");
  status("Gereed. Leg een cd in de lade.");
  updateButtons();
  watchDrive();
});
