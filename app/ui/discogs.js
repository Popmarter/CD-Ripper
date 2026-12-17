// "Zoek op Discogs": zoekt met wat in de tabel staat de best passende Discogs-uitgave(n).
// Werkwijze (Bas): eerst met de labelgegevens zoeken en verkeerde uitgaven uitsluiten,
// daarna kiest de ringtekst (matrix, SID-codes) tussen de overgebleven versies.
// Alleen vergelijken met echte Discogs-gegevens; niets verzinnen.

const dgNorm = (s) => String(s || "").toUpperCase().replace(/O/g, "0").replace(/[IL|]/g, "1").replace(/[^A-Z0-9]/g, "");
const dgDigits = (s) => String(s || "").replace(/\D/g, "");

/** Gelijkenis 0..1 (Levenshtein op genormaliseerde tekst; deel-tekst telt mee). */
function dgSim(a, b) {
  a = dgNorm(a); b = dgNorm(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 6 && b.includes(a)) return 0.95;
  if (b.length >= 6 && a.includes(b)) return 0.9;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

async function dgGet(path) {
  return await invoke("discogs_get", { path });
}

function dgQuery(params) {
  const q = Object.entries(params).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return `/database/search?type=release&format=CD&per_page=50&${q}`;
}

const DG_COUNTRY = { Nederland: "Netherlands", Duitsland: "Germany", "Verenigd Koninkrijk": "UK", "Verenigde Staten": "US", Frankrijk: "France", Oostenrijk: "Austria", Italië: "Italy", Spanje: "Spain", Japan: "Japan", Canada: "Canada", België: "Belgium", Zweden: "Sweden", Australië: "Australia", Zwitserland: "Switzerland", Denemarken: "Denmark", Noorwegen: "Norway", Ierland: "Ireland", Portugal: "Portugal", Brazilië: "Brazil", Mexico: "Mexico", Taiwan: "Taiwan", Hongkong: "Hong Kong", Griekenland: "Greece", Tsjechië: "Czech Republic", Polen: "Poland", Hongarije: "Hungary" };
const DG_MADE_IN = { AUSTRIA: "Austria", GERMANY: "Germany", HOLLAND: "Netherlands", NETHERLANDS: "Netherlands", "THE NETHERLANDS": "Netherlands", UK: "UK", ENGLAND: "UK", "GREAT BRITAIN": "UK", USA: "US", "U.S.A.": "US", FRANCE: "France", JAPAN: "Japan", ITALY: "Italy", SPAIN: "Spain", CANADA: "Canada", "W. GERMANY": "Germany", "WEST GERMANY": "Germany", EU: "Europe", "E.U.": "Europe", BELGIUM: "Belgium", SWEDEN: "Sweden", AUSTRALIA: "Australia" };

/** Wat de tabel weet, in een vorm om mee te zoeken en te vergelijken. */
function dgEvidence(info) {
  const vals = (f, onlyRead) => info.rows.filter((r) => r.field === f && (!onlyRead || !String(r.how).startsWith("afgeleid"))).map((r) => r.value);
  const countries = new Set();
  for (const v of vals("made_in")) {
    const k = v.toUpperCase().replace(/^MADE IN\s+/, "").replace(/[^A-Z. ]/g, "").trim();
    if (DG_MADE_IN[k]) countries.add(DG_MADE_IN[k]);
  }
  for (const v of vals("market")) {
    const land = v.split(" (")[0];
    if (DG_COUNTRY[land]) countries.add(DG_COUNTRY[land]);
  }
  const trackRows = vals("tracks", true);
  const tracks = trackRows.length;
  // Tracktitels zonder nummer en tijd ("3. AND THE BAND PLAYED WALTZING MATILDA 5:49").
  const trackTitles = trackRows.map((v) => v.replace(/^\s*\d{1,2}\s*[.)]\s*/, "").replace(/\s*\d{1,2}[:.]\d{2}\s*$/, "").trim()).filter((v) => dgNorm(v).length >= 4);
  return {
    artist: vals("artist", true)[0] || "",
    title: vals("title", true)[0] || "",
    labels: [...new Set(vals("label"))],
    catnos: vals("catno", true),
    barcodes: vals("barcode", true).map(dgDigits).filter((d) => d.length >= 12),
    lcs: vals("label_code", true).map(dgDigits).filter(Boolean).map((d) => String(Number(d))),
    matrix: vals("matrix", true).filter((v) => dgNorm(v).length >= 5),
    sids: [...vals("mastering_sid", true), ...vals("mould_sid", true)],
    plants: [...vals("plant", true), ...vals("other", true)].filter((v) => dgNorm(v).length >= 3),
    // Perserijnamen in de ring en op het label, plus wat de SID-codes zeggen.
    plantNames: [...new Set(dgPlantsIn([...vals("plant"), ...vals("other", true), ...vals("matrix", true), ...vals("plant_name")].join(" | ")))],
    countries: [...countries],
    tracks,
    trackTitles,
  };
}

const DG_EUROPE = new Set(["Europe", "Austria", "Germany", "Netherlands", "UK", "France", "Italy", "Spain", "Belgium", "Sweden", "Switzerland", "Denmark", "Norway", "Ireland", "Portugal", "Greece", "Czech Republic", "Poland", "Hungary"]);

/** Bekende perserijen en hoe hun naam op een cd of op Discogs staat. */
const DG_PLANTS = [
  ["PDO", /\bPDO\b|PHILIPS\s*(AND|&)?\s*DU\s*PONT/],
  ["Nimbus", /\bNIMBUS\b/],
  ["Sony DADC", /\bDADC\b|DIGITAL AUDIO DISC CORP/],
  ["Sonopress", /\bSONOPRESS\b/],
  ["Optimal Media", /\bOPTIMAL\b/],
  ["Disctronics", /\bDISCTRONICS\b/],
  ["MPO", /\bMPO\b/],
  ["EMI Swindon", /\bEMI\s*SWINDON\b/],
  ["EMI Uden", /\bEMI\s*UDEN\b/],
  ["WEA Manufacturing", /\bWEA\s*(MANUFACTURING|MFG)\b|\bWME\b|WARNER MUSIC MANUFACTURING/],
  ["Denon", /\bDENON\b|NIPPON COLUMBIA/],
  ["JVC", /\bJVC\b|VICTOR COMPANY/],
  ["Cinram", /\bCINRAM\b/],
  ["Docdata", /\bDOCDATA\b/],
  ["Technicolor", /\bTECHNICOLOR\b/],
  ["Optimes", /\bOPTIMES\b/],
  ["Dureco", /\bDURECO\b/],
  ["ZYX", /\bZYX\b/],
  ["MediaMotion", /\bMEDIA\s*MOTION\b/],
  ["Dupli-Color", /\bDUPLI\s*-?\s*COLOU?R\b/],
  ["Record Industry", /\bRECORD INDUSTRY\b/],
  ["MDS", /\bMDS\b/],
  ["EDC", /\bEDC\b/],
];
const dgPlantsIn = (text) => { const t = String(text || "").toUpperCase(); return DG_PLANTS.filter(([, re]) => re.test(t)).map(([n]) => n); };

/** Score van één uitgave: [punten, max, redenen, uitgesloten]. */
function dgScore(rel, ev) {
  const ids = rel.identifiers || [];
  const idv = (re) => ids.filter((i) => re.test(i.type || "")).map((i) => i.value || "");
  const reasons = [];
  let pts = 0, max = 0, out = null;
  const field = (w, got, why) => { max += w; pts += w * got; if (got > 0) reasons.push(why); };

  // 1. Labelgegevens: zoeken én uitsluiten.
  const relCatnos = (rel.labels || []).map((l) => l.catno || "").filter((c) => c && !/none/i.test(c));
  if (ev.catnos.length && relCatnos.length) {
    let best = -1, bestCat = "";
    for (const a of ev.catnos) for (const b of relCatnos) { const v = dgSim(a, b); if (v > best) { best = v; bestCat = b; } }
    field(2, best >= 0.99 ? 1 : best >= 0.85 ? 0.6 : 0, `catalogusnummer ${bestCat}`);
    if (best < 0.6) out = `ander catalogusnummer (${relCatnos.join(", ")})`;
  }
  const relBarcodes = idv(/barcode/i).map(dgDigits).filter((d) => d.length >= 12);
  if (ev.barcodes.length && relBarcodes.length) {
    const hit = ev.barcodes.some((b) => relBarcodes.some((r) => r.replace(/^0/, "") === b.replace(/^0/, "")));
    field(3, hit ? 1 : 0, "barcode");
    if (!hit) out = out || "andere barcode";
  }
  const relLabels = (rel.labels || []).map((l) => (l.name || "").replace(/\s*\(\d+\)$/, ""));
  if (ev.labels.length && relLabels.length) {
    const hit = ev.labels.some((a) => relLabels.some((b) => a.toLowerCase().split(/\s*\/\s*/).some((p) => p.length > 2 && b.toLowerCase().includes(p))));
    field(1, hit ? 1 : 0, `label ${relLabels[0]}`);
  }
  const relLc = idv(/label code/i).map(dgDigits).filter(Boolean).map((d) => String(Number(d)));
  if (ev.lcs.length && relLc.length) field(1, ev.lcs.some((l) => relLc.includes(l)) ? 1 : 0, "labelcode");
  if (ev.countries.length && rel.country) field(1, ev.countries.some((c) => rel.country.includes(c) || (/Europe/.test(rel.country) && DG_EUROPE.has(c))) ? 1 : 0, `land ${rel.country}`);
  if (ev.artist) field(1, (rel.artists_sort || "").toLowerCase().includes(ev.artist.toLowerCase().slice(0, 12)) || dgSim(ev.artist, rel.artists_sort) >= 0.7 ? 1 : 0, "artiest");
  if (ev.title) field(1, dgSim(ev.title, rel.title) >= 0.7 || (rel.title || "").toLowerCase().includes(ev.title.toLowerCase()) ? 1 : 0, "titel");
  if (ev.tracks && rel.tracklist) field(0.5, rel.tracklist.filter((t) => t.type_ === "track").length === ev.tracks ? 1 : 0, "aantal tracks");
  // Tracktitels van het label tegen de tracklijst op Discogs.
  if (ev.trackTitles.length && rel.tracklist && rel.tracklist.length) {
    const relT = rel.tracklist.map((t) => t.title || "");
    const hit = ev.trackTitles.filter((a) => relT.some((b) => dgSim(a, b) >= 0.8)).length;
    const frac = hit / ev.trackTitles.length;
    field(2, frac >= 0.8 ? 1 : frac >= 0.5 ? 0.5 : 0, `${hit} van ${ev.trackTitles.length} tracktitels`);
  }

  // 2. Ringtekst tegen identifiers, Notes en Companies.
  const relMatrix = idv(/matrix|runout/i);
  if (ev.matrix.length && relMatrix.length) {
    // De Discogs-code die het best op de scan lijkt (een uitgave heeft er vaak meer).
    let best = -1, bestCode = "";
    for (const a of ev.matrix) for (const b of relMatrix) { const v = dgSim(a, b); if (v > best) { best = v; bestCode = b; } }
    const got = best >= 0.95 ? 1 : best >= 0.8 ? 0.6 : best >= 0.65 ? 0.25 : 0;
    field(4, got, got === 1 ? `matrix ${bestCode}` : `matrix lijkt op ${bestCode} (${Math.round(best * 100)}%)`);
  }
  const relSids = idv(/SID/i);
  if (ev.sids.length && relSids.length) field(1, ev.sids.some((a) => relSids.some((b) => dgNorm(a) === dgNorm(b))) ? 1 : 0, "SID-code");
  const relText = [(rel.notes || ""), ...(rel.companies || []).map((c) => `${c.entity_type_name || ""} ${c.name || ""}`), ...ids.map((i) => `${i.type || ""} ${i.value || ""} ${i.description || ""}`)].join(" ").toUpperCase();
  // Perserij: zwaar, want versies met hetzelfde catalogusnummer verschillen vaak alleen daarin.
  const relPlants = dgPlantsIn(relText);
  const ourPlants = ev.plantNames || [];
  if (ourPlants.length && relPlants.length) {
    const same = ourPlants.filter((p) => relPlants.includes(p));
    field(2, same.length ? 1 : 0, same.length ? `perserij ${same.join(", ")}` : "");
    if (!same.length) reasons.push(`andere perserij op Discogs: ${relPlants.join(", ")}`);
  } else if (ev.plants.length && relText.trim()) {
    const words = ev.plants.flatMap((p) => p.toUpperCase().split(/[^A-Z0-9]+/)).filter((w) => w.length >= 3 && !/^(MADE|IN|BY|THE|AND|CD|DISC)$/.test(w));
    if (words.length) field(0.5, words.some((w) => relText.includes(w)) ? 1 : 0, "tekst in notes/companies");
  }
  return { pct: max ? Math.round((100 * pts) / max) : 0, reasons, out, plants: relPlants };
}

async function searchDiscogs(info, progress) {
  const ev = dgEvidence(info);
  const queries = [];
  for (const b of ev.barcodes) queries.push(["barcode", { barcode: b }]);
  for (const c of ev.catnos) queries.push(["catalogusnummer", { catno: c, label: ev.labels[0] || "" }], ["catalogusnummer", { catno: c }]);
  for (const m of ev.matrix.slice(0, 3)) queries.push(["matrix", { barcode: m }]);
  if (ev.artist && ev.title) queries.push(["artiest en titel", { artist: ev.artist, release_title: ev.title }]);
  // Zonder harde codes: zoeken op tracktitels (langste eerst), met het label erbij als dat er is.
  const tt = [...ev.trackTitles].sort((a, b) => b.length - a.length).slice(0, 3);
  for (const t of tt) {
    for (const lab of ev.labels.slice(0, 2)) queries.push(["tracktitel en label", { track: t, label: lab }]);
    queries.push(["tracktitel", { track: t, ...(ev.artist ? { artist: ev.artist } : {}) }]);
  }
  if (ev.lcs.length && ev.labels.length) queries.push(["label en labelcode", { q: `LC ${ev.lcs[0]}`, label: ev.labels[0] }]);
  if (!queries.length) throw new Error("Er staat te weinig in de tabel om mee te zoeken (geen barcode, catalogusnummer, matrix, artiest en titel of tracktitels).");

  const found = new Map();
  let qi = 0;
  for (const [why, params] of queries) {
    progress(`Zoeken op ${why} (${++qi}/${queries.length})…`);
    try {
      const r = await dgGet(dgQuery(params));
      for (const x of r.results || []) if (!found.has(x.id)) found.set(x.id, why);
    } catch (e) {
      if (/token/i.test(String(e))) throw e;
    }
    if (found.size >= 40) break;
  }
  if (!found.size) return { ev, list: [] };
  const ids = [...found.keys()].slice(0, 25);
  const list = [];
  let n = 0;
  for (const id of ids) {
    progress(`Uitgave ${++n} van ${ids.length} bekijken…`);
    try {
      const rel = await dgGet(`/releases/${id}`);
      const s = dgScore(rel, ev);
      list.push({ id, url: rel.uri || `https://www.discogs.com/release/${id}`, title: `${rel.artists_sort || ""} – ${rel.title || ""}`, country: rel.country || "", year: rel.year || "", catno: ((rel.labels || [])[0] || {}).catno || "", label: ((rel.labels || [])[0] || {}).name || "", ...s, via: found.get(id) });
    } catch (e) {
      if (/token/i.test(String(e))) throw e;
    }
  }
  list.sort((a, b) => (!!a.out - !!b.out) || b.pct - a.pct);
  return { ev, list };
}

/** Eén zin waarom #1 boven de naaste andere versie (zelfde catalogusnummer als die er is) staat. */
function dgExplain(ok, ev) {
  if (ok.length < 2) return "";
  const a = ok[0];
  const same = ok.slice(1).find((r) => dgNorm(r.catno) && dgNorm(r.catno) === dgNorm(a.catno)) || ok[1];
  const name = `${same.label} ${same.catno}`.trim() + (same.country ? `, ${same.country}` : "");
  const ours = (ev && ev.plantNames) || [];
  const pa = (a.plants || []).filter((p) => ours.includes(p));
  const pb = (same.plants || []).filter((p) => !ours.includes(p));
  if (pa.length && pb.length && !(same.plants || []).some((p) => ours.includes(p)))
    return `Het verschil met ${name} zit in de perserij: ${pa.join(", ")}, niet ${pb.join(", ")}.`;
  const extra = a.reasons.filter((r) => !/^andere /.test(r) && !same.reasons.includes(r));
  if (a.pct === same.pct || !extra.length) return `${name} past even goed (${same.pct}%); de gegevens van de cd maken geen verschil.`;
  return `Het verschil met ${name} (${same.pct}%) zit in: ${extra.join(", ")}.`;
}

function renderDiscogs(res) {
  const box = $("discogs-results");
  if (!res) { box.innerHTML = ""; return; }
  if (!res.list.length) { box.innerHTML = `<div class="muted">Niets gevonden op Discogs met deze gegevens.</div>`; return; }
  const ok = res.list.filter((r) => !r.out);
  const top = ok.length ? ok[0].pct : 0;
  const best = ok.filter((r) => r.pct >= top - 10 && r.pct > 0);
  const rest = res.list.filter((r) => !best.includes(r));
  const row = (r) => `<tr><td><a href="#" data-url="${esc(r.url)}">${esc(r.title)}</a></td><td>${esc(r.label)} ${esc(r.catno)}</td><td>${esc(r.country)} ${esc(String(r.year || ""))}</td><td>${r.out ? "uitgesloten" : r.pct + "%"}</td><td class="muted">${esc(r.out || r.reasons.join(", "))}</td></tr>`;
  const head = `<tr><th>Discogs-pagina</th><th>Label / cat.nr.</th><th>Land / jaar</th><th style="width:90px">Past</th><th>Waarom</th></tr>`;
  const sure = best.length === 1 ? "Eén uitgave past het best." : `${best.length} uitgaven passen even goed; kijk op de pagina's welke het is.`;
  const why = dgExplain(ok, res.ev);
  box.innerHTML = `<div style="margin:6px 0"><b>${esc(sure)}</b>${why ? `<br>${esc(why)}` : ""}</div><table>${head}${best.map(row).join("")}</table>` +
    (rest.length ? `<details style="margin-top:6px"><summary>${rest.length} andere kandidaten</summary><table>${head}${rest.map(row).join("")}</table></details>` : "");
  box.querySelectorAll("a[data-url]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); invoke("open_url", { url: a.dataset.url }); }));
}

$("read-discogs").onclick = async () => {
  const info = readInfo[readShown];
  if (!info || !info.rows.length) return;
  const btn = $("read-discogs");
  btn.disabled = true;
  $("discogs-results").innerHTML = `<div class="muted" id="discogs-progress">Zoeken…</div>`;
  try {
    const res = await searchDiscogs(info, (t) => { const p = $("discogs-progress"); if (p) p.textContent = t; });
    info.discogs = res;
    renderDiscogs(res);
  } catch (e) {
    $("discogs-results").innerHTML = `<div class="err">${esc(String(e.message || e))}</div>`;
  } finally {
    btn.disabled = false;
  }
};
