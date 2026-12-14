// CD-Ripper – schermlogica.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const views = ["view-empty", "view-reading", "view-disc", "view-ripping", "view-result", "view-discogs", "view-saved"];
let settings = { image_dir: "", tracks_dir: "", drive: "", discogs_token: "", folder_found: 0, folder_unsure: 0 };
let lastResult = null;
let lastSaved = null;
let variantList = null;
let openVariant = null;

function show(...visible) {
  for (const v of views) $(v).classList.toggle("hidden", !visible.includes(v));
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

function setError(id, msg) {
  $(id).textContent = msg || "";
  $(id).classList.toggle("hidden", !msg);
}

// --- Navigatie ---
for (const tab of document.querySelectorAll(".nav-item")) {
  tab.onclick = () => {
    for (const t of document.querySelectorAll(".nav-item")) t.classList.toggle("active", t === tab);
    for (const p of document.querySelectorAll(".page")) p.classList.toggle("hidden", p.id !== tab.dataset.page);
    if (tab.dataset.page === "page-overview") loadOverview();
  };
}

// --- Instellingen ---
async function loadSettings() {
  settings = await invoke("get_settings");
  const drives = await invoke("drives");
  $("drive").innerHTML = drives.length
    ? drives.map((d) => `<option ${d === settings.drive ? "selected" : ""}>${esc(d)}</option>`).join("")
    : `<option value="">Geen station</option>`;
  fillSettings();
}

function folderOptions(folders, selected) {
  const opts = [`<option value="0">– kies een map –</option>`];
  for (const f of folders) {
    if (f.id === 0) continue; // "All" kan niet gekozen worden
    opts.push(`<option value="${f.id}" ${f.id === selected ? "selected" : ""}>${esc(f.name)} (${f.count})</option>`);
  }
  if (selected && !folders.some((f) => f.id === selected)) {
    opts.push(`<option value="${selected}" selected>Map ${selected}</option>`);
  }
  return opts.join("");
}

function fillSettings(folders = []) {
  $("image-dir").value = settings.image_dir;
  $("tracks-dir").value = settings.tracks_dir;
  $("discogs-token").value = settings.discogs_token;
  $("folder-found").innerHTML = folderOptions(folders, settings.folder_found);
  $("folder-unsure").innerHTML = folderOptions(folders, settings.folder_unsure);
}

$("btn-settings").onclick = () => $("settings").classList.toggle("hidden");
$("btn-settings-close").onclick = () => {
  fillSettings();
  setError("settings-error", "");
  $("settings").classList.add("hidden");
};
for (const btn of document.querySelectorAll("[data-pick]")) {
  btn.onclick = async () => {
    const input = $(btn.dataset.pick);
    const dir = await window.__TAURI__.dialog.open({ directory: true, defaultPath: input.value || undefined });
    if (dir) input.value = dir;
  };
}
$("btn-folders").onclick = async () => {
  setError("settings-error", "");
  $("btn-folders").disabled = true;
  try {
    const folders = await invoke("discogs_folders", { token: $("discogs-token").value.trim() });
    const keep = { found: Number($("folder-found").value), unsure: Number($("folder-unsure").value) };
    $("folder-found").innerHTML = folderOptions(folders, keep.found);
    $("folder-unsure").innerHTML = folderOptions(folders, keep.unsure);
  } catch (e) {
    setError("settings-error", String(e));
  }
  $("btn-folders").disabled = false;
};
$("btn-settings-save").onclick = async () => {
  settings.image_dir = $("image-dir").value.trim();
  settings.tracks_dir = $("tracks-dir").value.trim();
  settings.discogs_token = $("discogs-token").value.trim();
  settings.folder_found = Number($("folder-found").value) || 0;
  settings.folder_unsure = Number($("folder-unsure").value) || 0;
  settings.drive = $("drive").value;
  await invoke("save_settings", { settings });
  $("settings").classList.add("hidden");
};
$("drive").onchange = async () => {
  settings.drive = $("drive").value;
  await invoke("save_settings", { settings });
};

// --- Inlezen ---
async function readDisc() {
  setError("empty-error", "");
  show("view-reading");
  try {
    const info = await invoke("read_disc", { driveLetter: $("drive").value });
    renderDisc(info);
    show("view-disc");
  } catch (e) {
    showFailure(String(e));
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
    stat("AccurateRip-ID", info.ids.id1.toString(16).padStart(8, "0"), true);
  $("disc-tracks").innerHTML = info.tracks
    .map((t) => {
      const flags = t.pre_emphasis ? `<span class="badge warn">Pre-emphasis</span>` : "";
      return `<tr><td class="num">${t.number}</td><td>${dur(t.sectors)}</td><td>${t.pregap ? dur(t.pregap) : "–"}</td><td class="mono">${esc(t.isrc || "–")}</td><td>${flags}</td></tr>`;
    })
    .join("");
}

$("btn-read").onclick = readDisc;
$("btn-reread").onclick = readDisc;
$("btn-eject").onclick = async () => {
  try {
    await invoke("eject", { driveLetter: $("drive").value });
  } catch (_) {}
  show("view-empty");
};

// --- Rippen ---
$("btn-rip").onclick = async () => {
  setProgress({ stage: "Starten", done: 0, total: 1 });
  show("view-ripping");
  try {
    await invoke("start_rip", { driveLetter: $("drive").value });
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
  setError("empty-error", msg);
  show("view-empty");
}

function verdictBadge(found, v) {
  if (!found) return `<span class="badge">–</span>`;
  if (v.confidence > 0) return `<span class="badge ok">Accuraat (${v.confidence})</span>`;
  return `<span class="badge err">Niet accuraat</span>`;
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
      const err = t.suspicious ? `<span class="badge err">${t.suspicious}</span>` : `<span class="muted">0</span>`;
      return `<tr><td class="num">${t.number}</td><td class="mono">${t.crc}</td><td>${verdictBadge(r.ar_found, t.ar)}</td><td>${verdictBadge(r.ctdb_found, t.ctdb)}</td><td>${err}</td></tr>`;
    })
    .join("");
  $("result-log").textContent = r.log;
  $("result-log").classList.add("hidden");
  show("view-result", "view-discogs");
  startDiscogs();
}

$("btn-log").onclick = () => $("result-log").classList.toggle("hidden");
$("btn-image-folder").onclick = () => lastResult && invoke("open_folder", { path: lastResult.image_dir });
$("btn-tracks-folder").onclick = () => lastResult && invoke("open_folder", { path: lastResult.tracks_dir });

// --- Discogs ---
function discogsBusy(text) {
  $("discogs-busy").classList.toggle("hidden", !text);
  $("discogs-busy-text").textContent = text || "";
}

function clearFilters() {
  for (const i of document.querySelectorAll("[data-filter]")) i.value = "";
}

function currentFilter() {
  const f = {};
  for (const i of document.querySelectorAll("[data-filter]")) f[i.dataset.filter] = i.value.trim();
  return f;
}

async function startDiscogs() {
  clearFilters();
  openVariant = null;
  variantList = null;
  setError("discogs-error", "");
  $("variants").innerHTML = "";
  $("variant-count").textContent = "";
  discogsBusy("Zoeken op Discogs…");
  try {
    renderVariants(await invoke("variant_search"));
  } catch (e) {
    setError("discogs-error", String(e));
  }
  discogsBusy("");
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
  discogsBusy("Gegevens ophalen…");
  try {
    let list = await invoke("variant_filter", { filter: f });
    renderVariants(list);
    // Barcode/matrix: blijf ophalen tot alles beoordeeld is.
    while (list.pending > 0 && JSON.stringify(f) === JSON.stringify(currentFilter())) {
      discogsBusy(`Gegevens ophalen… (nog ${list.pending})`);
      list = await invoke("variant_filter", { filter: f });
      renderVariants(list);
    }
  } catch (e) {
    setError("discogs-error", String(e));
  }
  discogsBusy("");
}

$("btn-text-search").onclick = async () => {
  setError("discogs-error", "");
  discogsBusy("Zoeken op Discogs…");
  try {
    renderVariants(await invoke("variant_text_search", { artist: $("ts-artist").value, title: $("ts-title").value }));
    if (Object.values(currentFilter()).some((v) => v)) await applyFilter();
  } catch (e) {
    setError("discogs-error", String(e));
  }
  discogsBusy("");
};

function renderVariants(list) {
  variantList = list;
  const shown = list.variants.filter((v) => v.matches !== false);
  const sure = shown.filter((v) => v.matches === true).length;
  $("variant-count").textContent = list.variants.length
    ? `${sure} van ${list.variants.length} varianten`
    : "Geen varianten gevonden";
  $("variant-count").className = "badge" + (sure === 1 ? " ok" : "");
  $("btn-not-found").disabled = !list.has_master;
  const cdTracks = lastResult ? lastResult.tracks.length : 0;
  $("variants").innerHTML = shown
    .map((v) => {
      const open = v.id === openVariant;
      const hint = v.hint ? `<span class="badge ok">${esc(v.hint)}</span>` : "";
      const unknown = v.matches === null ? `<span class="badge">?</span>` : "";
      let row = `<tr class="variant${open ? " open" : ""}${v.matches === null ? " unknown" : ""}" data-id="${v.id}">
        <td>${esc(v.country || "–")}</td><td>${esc(v.released || "–")}</td><td>${esc(v.label)}</td>
        <td class="mono">${esc(v.catno)}</td><td>${esc(v.format)}</td><td>${hint}${unknown}</td></tr>`;
      if (open) row += `<tr class="detail"><td colspan="6" id="detail-${v.id}">${detailHtml(v, null, cdTracks)}</td></tr>`;
      return row;
    })
    .join("");
  for (const tr of document.querySelectorAll("tr.variant")) tr.onclick = () => toggleVariant(Number(tr.dataset.id));
  bindDetailButtons();
}

function detailHtml(v, rel, cdTracks) {
  const barcodes = rel ? rel.identifiers.filter((i) => i.kind === "Barcode").map((i) => i.value) : v.barcodes;
  const matrix = rel
    ? rel.identifiers.filter((i) => i.kind.startsWith("Matrix")).map((i) => i.value + (i.description ? ` (${i.description})` : ""))
    : v.matrix;
  const tracks = rel ? rel.tracks.length : v.tracks;
  const trackBadge = tracks
    ? tracks === cdTracks
      ? `${tracks}`
      : `${tracks} <span class="badge warn">jouw cd: ${cdTracks}</span>`
    : "…";
  const others = rel ? rel.identifiers.filter((i) => i.kind !== "Barcode" && !i.kind.startsWith("Matrix")) : [];
  return `<div class="detail-grid">
      <span class="k">Barcode</span><span class="mono">${barcodes.length ? barcodes.map(esc).join("<br>") : "–"}</span>
      <span class="k">Matrix / binnenring</span><span class="mono">${matrix.length ? matrix.map(esc).join("<br>") : "–"}</span>
      ${others.map((i) => `<span class="k">${esc(i.kind)}</span><span class="mono">${esc(i.value)}${i.description ? ` (${esc(i.description)})` : ""}</span>`).join("")}
      <span class="k">Tracks</span><span>${trackBadge}</span>
      <span class="k">Discogs</span><span><a class="link" data-url="https://www.discogs.com/release/${v.id}">Bekijk uitgave ${v.id}</a></span>
    </div>
    <div class="detail-foot"><button class="btn-primary" data-choose="${v.id}">Dit is mijn cd</button></div>`;
}

function bindDetailButtons() {
  for (const a of document.querySelectorAll("[data-url]")) {
    a.onclick = (e) => {
      e.stopPropagation();
      invoke("open_url", { url: a.dataset.url });
    };
  }
  for (const b of document.querySelectorAll("[data-choose]")) {
    b.onclick = (e) => {
      e.stopPropagation();
      choose(Number(b.dataset.choose));
    };
  }
}

async function toggleVariant(id) {
  openVariant = openVariant === id ? null : id;
  renderVariants(variantList);
  if (openVariant === null) return;
  try {
    const rel = await invoke("variant_detail", { id });
    const v = variantList.variants.find((x) => x.id === id);
    const cell = $(`detail-${id}`);
    if (v && cell && openVariant === id) {
      cell.innerHTML = detailHtml(v, rel, lastResult ? lastResult.tracks.length : 0);
      bindDetailButtons();
    }
  } catch (e) {
    setError("discogs-error", String(e));
  }
}

let notFoundArmed = false;
$("btn-not-found").onclick = () => {
  if (!notFoundArmed) {
    notFoundArmed = true;
    $("btn-not-found").textContent = "Zeker? Klik nogmaals";
    setTimeout(() => {
      notFoundArmed = false;
      $("btn-not-found").textContent = "Niet gevonden";
    }, 4000);
    return;
  }
  notFoundArmed = false;
  $("btn-not-found").textContent = "Niet gevonden";
  choose(null);
};

async function choose(id) {
  setError("discogs-error", "");
  discogsBusy("Taggen, opslaan en toevoegen aan Discogs…");
  for (const b of document.querySelectorAll("#view-discogs button")) b.disabled = true;
  try {
    const r = await invoke("choose_variant", { id });
    lastSaved = r;
    $("saved-title").textContent = `${r.artist} – ${r.album}`;
    $("saved-badge").textContent = id ? "Uitgave gevonden" : "Niet gevonden";
    $("saved-badge").className = "badge " + (id ? "ok" : "warn");
    $("saved-discogs").textContent = r.discogs;
    $("saved-discogs").className =
      "notice " + (r.discogs.includes("mislukt") || r.discogs.includes("Niet aan") ? "warn" : "ok");
    show("view-result", "view-saved");
  } catch (e) {
    setError("discogs-error", String(e));
  }
  for (const b of document.querySelectorAll("#view-discogs button")) b.disabled = false;
  if (variantList) $("btn-not-found").disabled = !variantList.has_master;
  discogsBusy("");
}

$("btn-saved-image").onclick = () => lastSaved && invoke("open_folder", { path: lastSaved.image_dir });
$("btn-saved-tracks").onclick = () => lastSaved && invoke("open_folder", { path: lastSaved.tracks_dir });
$("btn-next").onclick = () => show("view-empty");

// --- Overzicht ---
let overview = [];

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
  $("ov-stats").innerHTML =
    stat("Geripte cd's", total) +
    stat("Accuraat", accurate) +
    stat("Niet accuraat", total - accurate) +
    stat("Discogs: gevonden", found) +
    stat("Discogs: niet gevonden", notFound) +
    stat("Nog niet gekoppeld", total - found - notFound);
  $("ov-empty").classList.toggle("hidden", total > 0);
  $("ov-rows").innerHTML = rows
    .map((e) => {
      const title = e.artist
        ? `<strong>${esc(e.artist)}</strong> – ${esc(e.album)}${e.year ? ` <span class="muted">(${e.year})</span>` : ""}`
        : esc(e.album);
      const rip = e.accurate
        ? `<span class="badge ok" title="${esc(e.verification)}">Accuraat</span>`
        : e.suspicious
          ? `<span class="badge err" title="${esc(e.verification)}">Leesfouten</span>`
          : `<span class="badge warn" title="${esc(e.verification)}">Niet bevestigd</span>`;
      let dc;
      if (e.discogs_status === "gevonden") dc = `<span class="badge ok">${esc(e.discogs_folder || "Gevonden")}</span>`;
      else if (e.discogs_status === "niet gevonden") dc = `<span class="badge warn">${esc(e.discogs_folder || "Niet gevonden")}</span>`;
      else dc = `<span class="badge">Nog niet gekoppeld</span>`;
      const link = e.discogs_release
        ? ` <a class="link" data-url="https://www.discogs.com/release/${e.discogs_release}">↗</a>`
        : "";
      return `<tr><td class="muted">${esc(e.date)}</td><td>${title}</td><td class="mono">${esc(e.catno || "–")}</td><td>${rip}</td><td>${dc}${link}</td>
        <td><button class="btn-ghost icon-btn" title="Image-map openen" data-open="${esc(e.image_dir)}">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
        </button></td></tr>`;
    })
    .join("");
  for (const b of document.querySelectorAll("[data-open]")) b.onclick = () => invoke("open_folder", { path: b.dataset.open });
  bindDetailButtons();
}

$("ov-search").oninput = renderOverview;

listen("rip-progress", (e) => setProgress(e.payload));
listen("rip-done", (e) => renderResult(e.payload));
listen("rip-failed", (e) => showFailure(e.payload));

loadSettings();
