// CD-Ripper – cd-pagina: codes lokaal lezen (Ollama), de uitgave zoeken
// (MusicBrainz, CTDB, barcode, matrix/IFPI/catno op Discogs), feiten en
// waarschijnlijkheden tonen, koppelen en de volgende cd laden.
// Gebruikt de globale functies uit app.js, discimage.js en identify.js.

/** Per cd van het project: wat de rip opleverde (gezet in ripDone). */
const cdFacts = {};
/** Per cd: uitkomst van lezen en zoeken. */
const cdInfo = {};
let cdShown = 0;
let cdBusy = false;

// ---------------------------------------------------------------- Voortgang
/** Voortgangsbalk in stappen. Een stap zonder eigen voortgang (scanner,
 *  visiemodel) loopt op de verwachte duur, die van de vorige keren onthouden wordt. */
class Steps {
  constructor(bar, text) {
    this.bar = bar;
    this.text = text;
    this.timer = null;
  }
  start(list) {
    this.list = list.map((s) => ({ ...s, secs: Number(localStorage.getItem("step." + s.id)) || s.secs }));
    this.total = this.list.reduce((a, s) => a + s.secs, 0);
    this.i = -1;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.draw(), 250);
  }
  step(id, label) {
    this.finishCurrent();
    this.i = this.list.findIndex((s) => s.id === id);
    if (this.i < 0) return;
    if (label) this.list[this.i].label = label;
    this.t0 = Date.now();
    this.draw();
  }
  finishCurrent() {
    const cur = this.list && this.list[this.i];
    if (cur && this.t0) {
      const took = (Date.now() - this.t0) / 1000;
      // Onthouden (glijdend gemiddelde) zodat de balk de volgende keer beter klopt.
      localStorage.setItem("step." + cur.id, String(Math.max(1, Math.round(0.5 * cur.secs + 0.5 * took))));
    }
    this.t0 = 0;
  }
  draw() {
    if (!this.list || this.i < 0) return;
    const cur = this.list[this.i];
    const before = this.list.slice(0, this.i).reduce((a, s) => a + s.secs, 0);
    const secs = (Date.now() - this.t0) / 1000;
    const part = Math.min(0.95, secs / cur.secs);
    const pct = (100 * (before + part * cur.secs)) / this.total;
    this.bar.style.width = `${pct.toFixed(1)}%`;
    // Duurt het langer dan verwacht, dan de verstreken tijd tonen: dan zie je dat het nog loopt.
    const t = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;
    this.text.textContent = secs > cur.secs ? `${cur.label}… ${t} (duurt langer dan verwacht)` : `${cur.label} ${pct.toFixed(0)}%`;
  }
  done(msg = "Klaar") {
    this.finishCurrent();
    clearInterval(this.timer);
    this.bar.style.width = "100%";
    this.text.textContent = msg;
  }
  fail(msg = "Mislukt") {
    clearInterval(this.timer);
    this.text.textContent = msg;
  }
}
const scanSteps = new Steps($("scan-bar"), $("scan-progress-text"));
const cdSteps = new Steps($("cd-bar"), $("cd-progress-text"));

// ---------------------------------------------------------------- Lezen
const PLAY_PROMPT = `This image shows one quarter of the inner ring (mirror band) of an audio CD, scanned and cut open into a straight strip (outer edge at the top). It may also be shown mirrored. Text that is not readable as normal letters must be skipped.
Read every engraved or stamped code that is readable, each once:
- "matrix": the main pressing code, e.g. "DIDX-012345 1", "01 52312-2 31 A0101 4", "GRACD208 10373831 01", often with a plant name like "Sony DADC", "PDO", "WME".
- "mastering_sid": "IFPI L" plus 3-4 characters, e.g. "IFPI L553".
- "mould_sid": "IFPI" plus 4 characters without L, e.g. "IFPI 0110".
- "label_code": "LC" plus digits.
- "other": any other text.
Transcribe exactly what is visible, keep spaces and dashes. Never invent characters. Use confidence "low" when a character is unclear.`;

const PLAY_SCHEMA = {
  type: "object",
  required: ["codes"],
  properties: {
    codes: {
      type: "array",
      items: {
        type: "object",
        required: ["type", "text", "confidence"],
        properties: {
          type: { type: "string", enum: ["matrix", "mastering_sid", "mould_sid", "label_code", "other"] },
          text: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
      },
    },
  },
};

const LABEL_PROMPT = `This is a scan of the printed label side of an audio CD. Read exactly as printed (empty string if not visible):
- artist: the performing artist ("Various" for a compilation)
- title: the album title (not a song title)
- catno: the catalogue number (not the barcode), e.g. "GRACD 208", "EPC 463390 2"
- label_code: the label code, e.g. "LC 0381"
- label: the record label name
- rights: the rights society, e.g. "BIEM/STEMRA", "GEMA"
- made_in: the "Made in ..." text, e.g. "Made in Germany"`;

const LABEL_FIELDS = ["artist", "title", "catno", "label_code", "label", "rights", "made_in"];
const LABEL_SCHEMA = {
  type: "object",
  required: LABEL_FIELDS,
  properties: Object.fromEntries(LABEL_FIELDS.map((f) => [f, { type: "string" }])),
};

/** Een cd-scan laden en het midden van de cd zoeken. */
async function loadDisc(path) {
  const { bytes, bmp } = await loadScan(path);
  const fileDpi = readDpi(bytes);
  const pxPerMm = (fileDpi >= 150 ? fileDpi : settings.scan_dpi || 1200) / 25.4;
  return { bmp, pxPerMm, ...singleDisc(bmp, pxPerMm) };
}

/** Speelkant: vier kwarten van de ring, elk apart (één klein beeld per vraag is
 *  veel sneller op een gewone videokaart). Leest ook gespiegeld, want sommige
 *  fabrieken (PDO) graveren de tekst in spiegelbeeld. */
async function readPlaySide(path, onPart) {
  const d = await loadDisc(path);
  let strips;
  try {
    strips = ringStrips(d.bmp, d.pxPerMm, d.x, d.y, 1200);
  } finally {
    d.bmp.close();
  }
  const found = [], failed = [];
  for (const [i, s] of strips.entries()) {
    for (const [mirror, img] of [[false, s.plain], [true, s.mirrored]]) {
      onPart && onPart(i, mirror);
      let res;
      try {
        res = await invoke("ollama_read", { images: [img], prompt: PLAY_PROMPT, schema: PLAY_SCHEMA });
      } catch (e) {
        // Eén stuk dat mislukt: de rest gewoon lezen.
        failed.push(`deel ${i + 1}${mirror ? " gespiegeld" : ""}: ${e}`);
        continue;
      }
      for (const c of res.codes || []) {
        if (!c || norm(c.text).length < 3) continue;
        found.push({ type: c.type, text: c.text.trim(), confidence: c.confidence || "medium", source: `speelkant${mirror ? " (gespiegeld)" : ""}` });
      }
    }
  }
  if (!found.length && failed.length) throw new Error(failed[0]);
  if (failed.length) log(`Speelkant: ${failed.length} van 8 stukken niet gelezen (${failed[0]}).`);
  return mergeCodes(found);
}

/** Dubbele lezingen samenvoegen (de kwarten overlappen): bij gelijke of
 *  ingesloten tekst de langste houden. */
function mergeCodes(list) {
  const out = [];
  for (const c of list.sort((a, b) => norm(b.text).length - norm(a.text).length)) {
    const n = norm(c.text);
    if (out.some((o) => norm(o.text).includes(n))) continue;
    out.push(c);
  }
  return out;
}

/** Labelkant: twee keer lezen (twee resoluties); alleen bij verschil twijfelen. */
async function readLabelSide(path, onSecond) {
  const d = await loadDisc(path);
  let a, b;
  try {
    const img = (px) => fullDiscImage(d.bmp, d.pxPerMm, d.x, d.y, px, "").base64;
    const ask = (px) => invoke("ollama_read", { images: [img(px)], prompt: LABEL_PROMPT, schema: LABEL_SCHEMA }).catch((e) => ({ error: String(e) }));
    a = await ask(1100);
    onSecond && onSecond();
    b = await ask(1500);
    if (a.error && b.error) throw new Error(a.error);
    if (a.error) a = b;
    if (b.error) b = a;
  } finally {
    d.bmp.close();
  }
  const codes = [], doubts = [];
  const type = { artist: "artist", title: "title", catno: "catno", label_code: "label_code" };
  for (const f of LABEL_FIELDS) {
    const x = String(a[f] || "").trim(), y = String(b[f] || "").trim();
    if (!x && !y) continue;
    const same = norm(x) === norm(y);
    const t = type[f] || "other";
    const what = { artist: "artiest", title: "titel", catno: "catalogusnummer", label_code: "labelcode", label: "label", rights: "rechtenorganisatie", made_in: "land van herkomst" }[f];
    if (same || !x || !y) {
      codes.push({ type: t, text: x || y, confidence: same ? "high" : "medium", source: same ? "labelkant (2× gelijk gelezen)" : "labelkant (1× gelezen)", field: f });
    } else {
      // Twee verschillende lezingen: allebei meenemen met lage zekerheid.
      codes.push({ type: t, text: x, confidence: "low", source: "labelkant (lezingen verschillen)", field: f });
      codes.push({ type: t, text: y, confidence: "low", source: "labelkant (lezingen verschillen)", field: f });
      doubts.push(`De ${what} op het label is twee keer verschillend gelezen: "${x}" en "${y}". Kijk zelf op het label.`);
    }
  }
  return { codes, doubts };
}

// ---------------------------------------------------------------- Discogs
let lastDiscogsCall = 0;
async function discogsApi(path, params = {}) {
  const wait = lastDiscogsCall + 1100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastDiscogsCall = Date.now();
  const url = new URL("https://api.discogs.com" + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("token", settings.discogs_token);
  const res = await fetch(url);
  if (res.status === 429) {
    await sleep(5000);
    return discogsApi(path, params);
  }
  if (!res.ok) throw new Error(`Discogs ${res.status}`);
  return res.json();
}

/** Zoekt kandidaten en scoort ze op de gelezen codes. */
async function findReleases(codes, ripCands, onStatus) {
  const active = codes.filter((c) => norm(c.text).length >= 3);
  const cand = new Map(); // id -> hits
  const hit = (id, w) => cand.set(id, (cand.get(id) || 0) + w);
  const queries = buildQueries(active);
  for (const [i, q] of queries.entries()) {
    if (q.fallbackOnly && cand.size) continue;
    onStatus(`Zoeken op Discogs ${i + 1}/${queries.length}: "${q.q}"`);
    const params = q.catno ? { catno: q.q, type: "release", format: "CD", per_page: 50 } : { barcode: q.q, type: "release", format: "CD", per_page: 50 };
    const data = await discogsApi("/database/search", params).catch(() => ({ results: [] }));
    for (const r of data.results || []) hit(r.id, q.weight);
    if (i === 0 && data.results?.length && data.results.length <= 5) break;
  }
  const artist = active.find((c) => c.type === "artist")?.text;
  const title = active.find((c) => c.type === "title")?.text;
  if (artist && !/^various/i.test(artist) && cand.size < 3) {
    onStatus(`Zoeken op Discogs: ${artist}${title ? " – " + title : ""}`);
    const params = { artist, type: "release", format: "CD", per_page: 50 };
    if (title) params.release_title = title;
    const data = await discogsApi("/database/search", params).catch(() => ({ results: [] }));
    for (const r of data.results || []) hit(r.id, 0.5);
  }
  // Wat de ripper vond via disc-ID (MusicBrainz), CTDB en de barcode uit het subkanaal.
  for (const c of ripCands) {
    if (c.hint) hit(c.id, 1.5);
    else if (cand.has(c.id) || !active.length) hit(c.id, 0.3);
  }
  const top = [...cand.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  const out = [];
  for (const [i, [id]] of top.entries()) {
    onStatus(`Uitgaven vergelijken ${i + 1}/${top.length}`);
    try {
      const rel = await discogsApi(`/releases/${id}`);
      const s = active.length ? scoreRelease(rel, active) : { score: 0, details: [] };
      const rip = ripCands.find((c) => c.id === id);
      out.push({ rel, ...s, ripHint: rip ? rip.hint || "album van de rip" : "" });
    } catch (_) {
      // één uitgave die niet laadt, slaan we over
    }
  }
  out.sort((a, b) => b.score - a.score || (b.ripHint ? 1 : 0) - (a.ripHint ? 1 : 0));
  return out;
}

// ---------------------------------------------------------------- Herkomst (zonder AI)
const PLANTS = [
  [/SONY\s*DADC|DADC/i, "Sony DADC (Salzburg, Oostenrijk)"],
  [/\bPDO\b/i, "PDO, Philips & Du Pont Optical (Blackburn, Engeland of Hannover, Duitsland)"],
  [/\bWME\b|WMME/i, "Warner Music Manufacturing Europe (Alsdorf, Duitsland)"],
  [/SONOPRESS/i, "Sonopress (Gütersloh, Duitsland)"],
  [/OPTIMAL/i, "Optimal Media (Röbel, Duitsland)"],
  [/EMI\s*UDEN|\bUDEN\b/i, "EMI Uden (Nederland)"],
  [/PMDC/i, "PolyMedia / PMDC (Hannover, Duitsland)"],
  [/DOCDATA/i, "Docdata (Nederland)"],
  [/DISCTRONICS|^DIDX/i, "Disctronics (Engeland)"],
  [/NIMBUS/i, "Nimbus (Engeland)"],
  [/\bMPO\b/i, "MPO (Frankrijk)"],
  [/CINRAM/i, "Cinram"],
  [/OPTI\.?\s*ME\.?\s*S/i, "Opti.Me.S. (Italië)"],
  [/\bJVC\b/i, "JVC (Japan)"],
];

function plantOf(codes) {
  for (const c of codes) for (const [re, name] of PLANTS) if (re.test(c.text)) return { name, from: c.text };
  return null;
}

// ---------------------------------------------------------------- Pagina
function relArtist(rel) {
  return (rel.artists || []).map((a) => a.name.replace(/\s*\(\d+\)$/, "")).join(", ");
}
function relLabel(rel) {
  return (rel.labels || []).map((l) => `${l.name.replace(/\s*\(\d+\)$/, "")} ${l.catno}`).join(" / ");
}

function factRow(name, value, sure, source) {
  const cls = sure === "feit" ? "" : sure === "twijfel" ? "err" : "muted";
  return `<tr><td>${esc(name)}</td><td>${esc(value)}</td><td class="${cls}">${esc(sure)}</td><td class="muted">${esc(source)}</td></tr>`;
}

function renderCd(k = cdShown) {
  cdShown = k;
  const f = cdFacts[k] || {};
  const info = cdInfo[k] || { codes: [], results: [], doubts: [] };
  const r = f.result, d = f.disc;
  const best = info.chosen || (info.results[0] && info.results[0].score >= 50 ? info.results[0] : null);
  $("cd-which").textContent = f.discs > 1 ? `– cd ${k} van ${f.discs}` : "";
  $("cd-title").textContent = best ? `${relArtist(best.rel)} – ${best.rel.title}` : info.state === "busy" ? "Bezig met herkennen…" : "Nog niet vastgesteld";
  const cover = (best && (best.rel.images || [])[0]?.uri150) || "";
  if (cover) $("cd-cover").src = cover;
  else $("cd-cover").removeAttribute("src");
  const rows = [];
  if (r) {
    rows.push(factRow("Rip", r.accurate ? "Accuraat (alle tracks bevestigd)" : r.suspicious ? `${r.suspicious} verdachte sector(en)` : "Geen leesfouten, niet alles bevestigd", "feit", "eigen rip"));
    rows.push(factRow("AccurateRip / CTDB", `${r.ar_status} / ${r.ctdb_status}`, "feit", "AccurateRip, CTDB"));
    rows.push(factRow("Tracks", `${r.tracks.length} tracks${d ? ", " + dur(d.sectors) : ""}`, "feit", "inhoudsopgave van de cd"));
    if (r.loudness) rows.push(factRow("Dynamiek / luidheid", `DR${r.loudness.dr} · ${r.loudness.lufs.toFixed(1)} LUFS`, "feit", "eigen meting"));
    if (d && d.mcn) rows.push(factRow("Barcode (in de cd)", d.mcn, "feit", "subkanaal van de cd"));
  }
  for (const c of info.codes) {
    rows.push(factRow(CodeTypes[c.type] || c.type, c.text, c.confidence === "low" ? "twijfel" : c.confidence === "high" ? "feit" : "waarschijnlijk", `${c.source}, lokaal gelezen`));
  }
  const plant = plantOf(info.codes);
  if (plant) rows.push(factRow("Persfabriek", plant.name, "waarschijnlijk", `afgeleid uit "${plant.from}"`));
  const hasIfpi = info.codes.some((c) => /IFPI/i.test(c.text));
  if (info.codes.length) rows.push(factRow("Periode", hasIfpi ? "na ± 1994 (heeft IFPI-codes)" : "waarschijnlijk vóór ± 1995 (geen IFPI-code gelezen)", "waarschijnlijk", "IFPI-codes bestaan sinds 1994"));
  if (best) {
    const rel = best.rel;
    rows.push(factRow("Uitgave", `${relLabel(rel)}, ${rel.country || "?"} ${rel.released || rel.year || ""}`, best.score >= 80 ? "waarschijnlijk" : "twijfel", `Discogs ${rel.id} (${best.score}%)`));
  }
  $("cd-facts").innerHTML = rows.join("") || `<tr><td colspan="4" class="muted">Nog geen gegevens.</td></tr>`;
  $("cd-summary").textContent = summaryText(f, info, best, plant);
  $("cd-doubts").innerHTML = (info.doubts || []).map((t) => `<div class="err" style="margin-bottom:4px">⚠ ${esc(t)}</div>`).join("");
  const linkable = !!r && f.discs === 1 && !info.linked;
  $("cd-cands").innerHTML = info.results
    .filter((x, i) => x.score >= 15 || x.ripHint || i < 3)
    .map((x) => {
      const rel = x.rel;
      const why = [
        ...(x.details || []).filter((m) => !m.info && m.sim >= 0.95).map((m) => `✓ ${m.code.text}`),
        ...(x.details || []).filter((m) => !m.info && m.sim < 0.8 && m.code.type !== "artist" && m.code.type !== "title").map((m) => `✗ ${m.code.text}`),
        x.ripHint ? `💿 ${x.ripHint}` : "",
      ].filter(Boolean).join(" · ");
      const btn = info.linked === rel.id ? "✓ gekoppeld" : linkable ? `<button data-link="${rel.id}">Dit is mijn cd</button>` : "";
      return `<tr><td class="num"><b>${x.score}%</b></td><td><a href="#" data-open="${rel.id}">${esc(relArtist(rel))} – ${esc(rel.title)}</a><br><span class="muted">${esc(relLabel(rel))} · ${esc(rel.country || "?")} ${esc(rel.released || rel.year || "")}</span></td><td style="font-size:12px">${esc(why)}</td><td>${btn}</td></tr>`;
    })
    .join("") || `<tr><td colspan="4" class="muted">${info.state === "busy" ? "Zoeken…" : "Nog geen uitgaven gevonden."}</td></tr>`;
  $("cd-again").disabled = cdBusy;
  $("cd-notfound").disabled = cdBusy || !linkable;
  $("cd-folder").disabled = !info.dir && !(r && r.image_dir);
}

/** Leesbare samenvatting, zonder AI: uit de feiten opgebouwd. */
function summaryText(f, info, best, plant) {
  const parts = [];
  const r = f.result;
  if (r) parts.push(r.accurate ? "De rip is accuraat: elke track komt overeen met AccurateRip of CTDB." : "De rip is gelukt, maar niet elke track is door AccurateRip of CTDB bevestigd.");
  if (info.state === "busy") parts.push("De codes worden nu gelezen en de uitgave wordt gezocht.");
  if (info.error) parts.push(info.error);
  if (best) {
    const rel = best.rel;
    const sure = best.score >= 80 ? "Vrijwel zeker" : best.score >= 60 ? "Waarschijnlijk" : "Mogelijk";
    parts.push(`${sure} is dit de uitgave ${relLabel(rel)} uit ${rel.country || "onbekend land"} (${rel.released || rel.year || "jaar onbekend"}), score ${best.score}%.`);
    const n = (rel.tracklist || []).filter((t) => !t.type_ || t.type_ === "track").length;
    if (r && n && n !== r.tracks.length && f.discs === 1) parts.push(`Let op: Discogs noemt ${n} tracks, de cd heeft er ${r.tracks.length}.`);
    if (!(rel.identifiers || []).some((i) => /matrix/i.test(i.type))) parts.push("Op Discogs staan bij deze uitgave geen matrixcodes; de keuze steunt dus op andere gegevens.");
    if (/needs/i.test(rel.data_quality || "")) parts.push(`De gegevens op Discogs zijn nog niet gecontroleerd (${rel.data_quality}).`);
  } else if (info.results.length) {
    parts.push("Geen uitgave komt duidelijk overeen. Bekijk de lijst rechts of kies Niet gevonden.");
  }
  if (plant) parts.push(`Geperst bij ${plant.name}.`);
  if (info.linked) parts.push("Gekoppeld: de bestanden zijn getagd en hernoemd.");
  if (!r && info.state === "done") parts.push("Deze cd is niet geript (scannen zonder rip), dus koppelen kan hier niet.");
  return parts.join(" ");
}

// ---------------------------------------------------------------- Herkennen
/** Leest beide kanten van cd `k`, zoekt de uitgave en toont de cd-pagina. */
async function identifyDisc(k) {
  if (cdBusy) return;
  const sp = scanProj && scanProj.list.find((d) => d.disc === k);
  if (!sp || !sp.play) return;
  cdBusy = true;
  const info = (cdInfo[k] = { codes: [], results: [], doubts: [], state: "busy" });
  showPage("page-cd");
  renderCd(k);
  cdSteps.start([
    { id: "model", label: "Leesmodel laden (eerste keer enkele minuten)", secs: 120 },
    ...[1, 2, 3, 4].map((n) => ({ id: "play" + n, label: `Speelkant lezen (deel ${n}/4)`, secs: 14 })),
    { id: "label1", label: "Labelkant lezen (1/2)", secs: 30 },
    { id: "label2", label: "Labelkant lezen (2/2)", secs: 30 },
    { id: "search", label: "Zoeken op Discogs", secs: 25 },
  ]);
  try {
    cdSteps.step("model");
    const st = await invoke("ollama_status");
    if (!st.running || !st.model) throw new Error(st.message);
    await invoke("ollama_load");
    try {
      info.codes = await readPlaySide(sp.play, (i, mirror) => !mirror && cdSteps.step("play" + (i + 1)));
    } catch (e) {
      info.doubts.push(`De speelkant kon niet gelezen worden: ${e.message || e}`);
    }
    renderCd(k);
    if (sp.label) {
      cdSteps.step("label1");
      try {
        const lab = await readLabelSide(sp.label, () => cdSteps.step("label2"));
        info.codes.push(...lab.codes);
        info.doubts.push(...lab.doubts);
      } catch (e) {
        info.doubts.push(`De labelkant kon niet gelezen worden: ${e.message || e}`);
      }
      renderCd(k);
    }
    if (!info.codes.some((c) => c.type === "matrix")) info.doubts.push("Op de speelkant is geen matrixcode gelezen. Scan de speelkant eventueel opnieuw.");
  } catch (e) {
    info.error = `Codes lezen lukte niet: ${e.message || e}`;
  }
  try {
    cdSteps.step("search");
    if (!settings.discogs_token) throw new Error("vul je Discogs-token in bij Instellingen");
    let ripCands = [];
    if (cdFacts[k] && cdFacts[k].discs === 1) {
      try {
        const list = await invoke("variant_search");
        ripCands = (list.variants || []).map((v) => ({ id: v.id, hint: v.hint }));
      } catch (_) { /* geen rip om te koppelen */ }
    }
    info.results = await findReleases(info.codes, ripCands, (t) => ($("cd-progress-text").textContent = t));
    const [a, b] = info.results;
    if (a && b && a.score >= 50 && a.score - b.score <= 10) {
      info.doubts.push(`Meerdere uitgaven komen even goed overeen (${relLabel(a.rel)} en ${relLabel(b.rel)}). Kijk op de achterkant van het doosje welk catalogusnummer erop staat.`);
    }
    if (a && a.score < 50) info.doubts.push("Geen uitgave komt sterk overeen met de codes.");
    cdSteps.done("Klaar");
  } catch (e) {
    info.error = [info.error, `Zoeken lukte niet: ${e.message || e}`].filter(Boolean).join(" ");
    cdSteps.fail("Zoeken mislukt");
  }
  info.state = "done";
  cdBusy = false;
  renderCd(k);
  log(`Cd ${k} herkend: ${info.codes.length} codes gelezen, ${info.results.length} uitgaven vergeleken.`);
}

// ---------------------------------------------------------------- Koppelen
function b64text(t) {
  const bytes = new TextEncoder().encode(t);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function linkCd(id) {
  const k = cdShown, info = cdInfo[k];
  if (!info || cdBusy) return;
  cdBusy = true;
  renderCd(k);
  choosingHere = true;
  try {
    const chosen = await invoke("choose_variant", { id });
    info.linked = id || -1;
    linkable = false;
    saved = chosen;
    updateButtons();
    info.dir = chosen.image_dir;
    if (id) info.chosen = info.results.find((x) => x.rel.id === id);
    log(`Gekoppeld: ${chosen.artist} – ${chosen.album}. ${chosen.discogs}`);
    // Verslag en gegevens bij de scans bewaren.
    const report = [`CD-Ripper – cd-verslag (${new Date().toLocaleString("nl-NL")})`, "", $("cd-summary").textContent, "",
      ...[...document.querySelectorAll("#cd-facts tr")].map((tr) => [...tr.children].map((td) => td.textContent).join(" | "))].join("\r\n");
    await invoke("mx_archive", { dir: "Scans", name: "rapport.txt", data: b64text("﻿" + report), base: chosen.image_dir }).catch(() => {});
    await invoke("mx_archive", { dir: "Scans", name: "gegevens.json", data: b64text(JSON.stringify({ release_id: id, codes: info.codes, doubts: info.doubts }, null, 2)), base: chosen.image_dir }).catch(() => {});
    status(`Klaar: ${chosen.artist} – ${chosen.album}. ${chosen.discogs}`);
  } catch (e) {
    status(`Koppelen mislukt: ${e}`);
    log(`Koppelen mislukt: ${e}`);
  }
  choosingHere = false;
  cdBusy = false;
  renderCd(k);
}

$("cd-cands").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-link]");
  if (b) return linkCd(Number(b.dataset.link));
  const a = e.target.closest("a[data-open]");
  if (a) {
    e.preventDefault();
    invoke("open_url", { url: `https://www.discogs.com/release/${a.dataset.open}` });
  }
});
$("cd-notfound").onclick = () => linkCd(null);
$("cd-again").onclick = () => identifyDisc(cdShown);
$("cd-folder").onclick = () => {
  const dir = (cdInfo[cdShown] || {}).dir || (cdFacts[cdShown] && cdFacts[cdShown].result.image_dir);
  if (dir) invoke("open_folder", { path: dir });
};
$("cd-next").onclick = async () => {
  if (cdBusy) return;
  showPage("page-rip");
  clearAll();
  status("Leg de volgende cd in de lade.");
  log("Klaar voor de volgende cd.");
  await eject();
};
