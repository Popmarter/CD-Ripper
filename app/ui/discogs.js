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
    // De barcode uit het subkanaal (rip) is een feit; een gescande barcode niet.
    ripBarcodes: info.rows.filter((r) => r.field === "barcode" && r.how === "rip").map((r) => dgDigits(r.value)).filter((d) => d.length >= 12),
    lcs: vals("label_code", true).map(dgDigits).filter(Boolean).map((d) => String(Number(d))),
    matrix: vals("matrix", true).filter((v) => dgNorm(v).length >= 5),
    sids: [...vals("mastering_sid", true), ...vals("mould_sid", true)],
    plants: [...vals("plant", true), ...vals("other", true), ...vals("engraved", true)].filter((v) => dgNorm(v).length >= 3),
    // Perserijnamen in de ring en op het label, plus wat de SID-codes zeggen.
    plantNames: [...new Set(dgPlantsIn([...vals("plant"), ...vals("other", true), ...vals("engraved", true), ...vals("matrix", true), ...vals("plant_name")].join(" | ")))],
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
    if (best < 0.6) reasons.push(`ander catalogusnummer op Discogs: ${relCatnos.join(", ")}`);
  }
  const relBarcodes = idv(/barcode/i).map(dgDigits).filter((d) => d.length >= 12);
  if (ev.barcodes.length && relBarcodes.length) {
    const hit = ev.barcodes.some((b) => relBarcodes.some((r) => r.replace(/^0/, "") === b.replace(/^0/, "")));
    field(3, hit ? 1 : 0, "barcode");
    // Alleen de barcode uit de rip sluit uit; een gescande kan verlezen zijn.
    if (!hit && ev.ripBarcodes.some((b) => !relBarcodes.some((r) => r.replace(/^0/, "") === b.replace(/^0/, "")))) out = out || "andere barcode dan de cd zelf gaf";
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
  // Matrixcodes zonder toevoegingen als "MASTERED BY DADC AUSTRIA" of [opmerkingen].
  const relMatrix = idv(/matrix|runout/i).map((v) => v.replace(/\[[^\]]*\]/g, " ").replace(/\s*\b(MASTERED|MANUFACTURED|MADE|PRESSED)\b.*$/i, "").trim()).filter(Boolean);
  let partial = "";
  if (ev.matrix.length && relMatrix.length) {
    // De Discogs-code die het best op de scan lijkt (een uitgave heeft er vaak meer).
    let best = -1, bestCode = "", bestScan = "";
    for (const a of ev.matrix) for (const b of relMatrix) { const v = dgSim(a, b); if (v > best) { best = v; bestCode = b; bestScan = a; } }
    // Alleen het begin gelezen ("CDEPC-463390" van "CDEPC-463390 12 B9"): telt maar deels,
    // want het stuk erna onderscheidt de persingen.
    const na = dgNorm(bestScan), nb = dgNorm(bestCode);
    if (na !== nb && nb.includes(na) && na.length < nb.length * 0.9) { best = Math.min(best, 0.85); partial = bestScan; }
    const got = best >= 0.95 ? 1 : best >= 0.8 ? 0.6 : best >= 0.65 ? 0.25 : 0;
    field(4, got, got === 1 ? `matrix ${bestCode}` : partial ? `matrix begint als ${bestCode} (alleen "${partial}" gelezen)` : `matrix lijkt op ${bestCode} (${Math.round(best * 100)}%)`);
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
  return { pct: max ? Math.round((100 * pts) / max) : 0, reasons, out, plants: relPlants, matrices: relMatrix, partial };
}

/** Zoekresultaat of versie van een master in één vorm: wat zonder de pagina te openen bekend is. */
function dgBrief(x, via) {
  const fmt = [x.format, ...(x.major_formats || []), ...((x.formats || []).map((f) => f.name))].flat().filter(Boolean).join(", ");
  const label = Array.isArray(x.label) ? x.label[0] : x.label || "";
  return { id: x.id, title: x.title || "", fmt, label: label || "", labels: Array.isArray(x.label) ? x.label : [label].filter(Boolean), catno: x.catno || "", country: x.country || "", year: x.year || x.released || "", via, barcode: x.barcode || [] };
}

/** Stap 2: past deze versie bij de feiten? Geeft { out, pts, why }. Onzekere lezingen sluiten niets uit. */
function dgPreScore(v, ev, mb) {
  let pts = 0;
  const why = [];
  if (!/\bCD\b|CDr?\b|Compact Disc/i.test(v.fmt)) return { out: "geen cd", pts, why };
  // Land: "Made in …" (of de markt uit de rechtenorganisatie) tegen het land van de versie.
  if (ev.countries.length && v.country && !/Unknown/i.test(v.country)) {
    const ok = ev.countries.some((c) => v.country.includes(c) || (/Europe/.test(v.country) && DG_EUROPE.has(c)) || (c === "Europe" && DG_EUROPE.has(v.country)));
    if (ok) { pts += 1; why.push(`land ${v.country}`); }
  }
  if (ev.catnos.length && v.catno) {
    const best = Math.max(...ev.catnos.map((c) => dgSim(c, v.catno)));
    if (best >= 0.85) { pts += 3; why.push(`catalogusnummer ${v.catno}`); }
  }
  if (ev.labels.length && v.labels.length) {
    const hit = ev.labels.some((a) => v.labels.some((b) => a.toLowerCase().split(/\s*\/\s*/).some((p) => p.length > 2 && b.toLowerCase().includes(p))));
    if (hit) { pts += 2; why.push(`label ${v.label}`); }
  }
  if (ev.barcodes.length && v.barcode.length && ev.barcodes.some((b) => v.barcode.some((x) => dgDigits(x).replace(/^0/, "") === b.replace(/^0/, "")))) { pts += 3; why.push("barcode"); }
  if (mb && mb.year && String(v.year).startsWith(mb.year)) { pts += 0.5; why.push(`jaar ${mb.year}`); }
  return { out: null, pts, why };
}

/** De trechter: van album (breed) via uitgave naar persing (smal). */
async function searchDiscogs(info, progress) {
  const ev = dgEvidence(info);
  const steps = [];
  // MusicBrainz telt mee als de gebruiker na de rip "Ja" koos.
  const m = typeof mbInfo === "object" ? mbInfo[readShown] : null;
  const mbRel = m && m.choice === "ja" && m.releases.length ? mbBest(m, info).r : null;
  const mb = mbRel ? { artist: mbRel.artist, title: mbRel.title, year: (mbRel.date || "").slice(0, 4), discogs: mbRel.discogs || [], masters: mbRel.discogsMasters || [] } : null;
  const artist = (mb && mb.artist) || ev.artist;
  const title = (mb && mb.title) || ev.title;

  // ---- Stap 1: het album (de master op Discogs).
  progress("Stap 1: het album zoeken…");
  let masterId = mb && mb.masters[0];
  let albumVia = masterId ? "MusicBrainz linkt naar deze master" : "";
  const direct = [];
  for (const id of (mb ? mb.discogs : []).slice(0, 3)) {
    try {
      const rel = await dgGet(`/releases/${id}`);
      direct.push(rel);
      if (!masterId && rel.master_id) { masterId = rel.master_id; albumVia = "via de Discogs-link van MusicBrainz"; }
    } catch (e) { if (/token/i.test(String(e))) throw e; }
  }
  if (!masterId && artist && title) {
    try {
      const r = await dgGet(`/database/search?type=master&per_page=10&artist=${encodeURIComponent(artist)}&release_title=${encodeURIComponent(title)}`);
      const hit = (r.results || []).find((x) => dgSim(x.title || "", `${artist} - ${title}`) >= 0.6 || (x.title || "").toLowerCase().includes(title.toLowerCase()));
      if (hit) { masterId = hit.id; albumVia = mb ? `gezocht op artiest en titel van MusicBrainz` : `gezocht op gescande artiest en titel`; }
    } catch (e) { if (/token/i.test(String(e))) throw e; }
  }
  let pool = [];
  if (masterId) {
    const master = await dgGet(`/masters/${masterId}`).catch(() => null);
    const name = master ? `${(master.artists || []).map((a) => a.name.replace(/\s*\(\d+\)$/, "")).join(", ")} – ${master.title}` : `master ${masterId}`;
    for (let page = 1; page <= 4; page++) {
      progress(`Stap 1: versies van het album ophalen (pagina ${page})…`);
      const r = await dgGet(`/masters/${masterId}/versions?per_page=100&page=${page}`).catch(() => null);
      if (!r) break;
      for (const v of r.versions || []) pool.push(dgBrief(v, "versie van het album"));
      if (!r.pagination || page >= r.pagination.pages) break;
    }
    steps.push(`Album: ${name} (${albumVia}) – ${pool.length} versies op Discogs.`);
  } else {
    // Terugval: zoeken op codes en tekst van de cd (zoals voorheen).
    const queries = [];
    for (const b of ev.barcodes) queries.push(["barcode", { barcode: b }]);
    for (const c of ev.catnos) queries.push(["catalogusnummer", { catno: c, label: ev.labels[0] || "" }], ["catalogusnummer", { catno: c }]);
    for (const mx of ev.matrix.slice(0, 3)) queries.push(["matrix", { barcode: mx }]);
    if (artist && title) queries.push(["artiest en titel", { artist, release_title: title }]);
    const tt = [...ev.trackTitles].sort((a, b) => b.length - a.length).slice(0, 3);
    for (const t of tt) {
      for (const lab of ev.labels.slice(0, 2)) queries.push(["tracktitel en label", { track: t, label: lab }]);
      queries.push(["tracktitel", { track: t, ...(artist ? { artist } : {}) }]);
    }
    if (ev.lcs.length && ev.labels.length) queries.push(["label en labelcode", { q: `LC ${ev.lcs[0]}`, label: ev.labels[0] }]);
    if (!queries.length && !direct.length) throw new Error("Er staat te weinig in de tabel om mee te zoeken (geen MusicBrainz, barcode, catalogusnummer, matrix, artiest en titel of tracktitels).");
    const seen = new Set();
    let qi = 0;
    for (const [why, params] of queries) {
      progress(`Stap 1: zoeken op ${why} (${++qi}/${queries.length})…`);
      try {
        const r = await dgGet(dgQuery(params));
        for (const x of r.results || []) if (!seen.has(x.id)) { seen.add(x.id); pool.push(dgBrief(x, `gevonden op ${why}`)); }
      } catch (e) { if (/token/i.test(String(e))) throw e; }
      if (pool.length >= 60) break;
    }
    steps.push(`Album: geen master gevonden${artist ? ` voor ${artist} – ${title}` : ""}; gezocht op de gegevens van de cd – ${pool.length} uitgaven.`);
  }
  // Wat MusicBrainz direct aanwees, hoort er altijd bij.
  for (const rel of direct) if (!pool.some((v) => v.id === rel.id)) pool.push({ ...dgBrief({ id: rel.id, title: rel.title, formats: rel.formats, label: (rel.labels || []).map((l) => l.name), catno: ((rel.labels || [])[0] || {}).catno, country: rel.country, year: rel.year }, "MusicBrainz linkt hiernaar") });
  if (!pool.length) return { ev, steps, list: [] };

  // ---- Stap 2: de uitgave (land, label, catalogusnummer) uit de lijst, zonder pagina's te openen.
  progress("Stap 2: versies vergelijken met de feiten…");
  const scored = pool.map((v) => ({ v, ...dgPreScore(v, ev, mb) }));
  const noCd = scored.filter((x) => x.out).length;
  const cds = scored.filter((x) => !x.out).sort((a, b) => b.pts - a.pts);
  const top = cds.length ? cds[0].pts : 0;
  let shortlist = cds.filter((x) => x.pts >= top - 1 && (top > 0 ? x.pts > 0 : true));
  const mbIds = new Set(direct.map((r) => r.id));
  shortlist = [...shortlist.slice(0, 6), ...cds.filter((x) => mbIds.has(x.v.id) && !shortlist.slice(0, 6).includes(x))];
  const reasons = [...new Set(shortlist.flatMap((x) => x.why.map((w) => w.split(" ")[0])))];
  steps.push(`Uitgave: ${noCd ? `${noCd} zonder cd eruit, ` : ""}${cds.length} cd-versies → ${shortlist.length} ${top > 0 ? `passen het best${reasons.length ? ` (op ${reasons.join(", ")})` : ""}` : "over; de cd gaf geen land, label of catalogusnummer om op te kiezen"}.`);

  // ---- Stap 3: de persing. Alleen nu de pagina's openen.
  const list = [];
  let n = 0;
  for (const x of shortlist) {
    progress(`Stap 3: pagina ${++n} van ${shortlist.length} lezen…`);
    try {
      const rel = direct.find((r) => r.id === x.v.id) || (await dgGet(`/releases/${x.v.id}`));
      const sc = dgScore(rel, ev);
      list.push({ id: rel.id, url: rel.uri || `https://www.discogs.com/release/${rel.id}`, title: `${rel.artists_sort || ""} – ${rel.title || ""}`, country: rel.country || "", year: rel.year || "", catno: ((rel.labels || [])[0] || {}).catno || "", label: ((rel.labels || [])[0] || {}).name || "", ...sc, via: x.v.via, mbLink: mbIds.has(rel.id) });
    } catch (e) { if (/token/i.test(String(e))) throw e; }
  }
  // De rest uit stap 2 blijft zichtbaar (ingeklapt), zonder score.
  const rest = cds.filter((x) => !shortlist.includes(x)).slice(0, 40).map((x) => ({ id: x.v.id, url: `https://www.discogs.com/release/${x.v.id}`, title: x.v.title, country: x.v.country, year: x.v.year, catno: x.v.catno, label: x.v.label, pct: null, reasons: x.why.length ? x.why : ["past minder goed bij land, label of catalogusnummer"], out: null, rest: true }));
  list.sort((a, b) => (!!a.out - !!b.out) || b.pct - a.pct);
  const ok = list.filter((r) => !r.out);
  steps.push(`Persing: ${list.length} pagina's gelezen${list.length - ok.length ? `, ${list.length - ok.length} uitgesloten (andere barcode dan de cd)` : ""}${ok.length ? ` → beste: ${ok[0].label} ${ok[0].catno} (${ok[0].pct}%)` : ""}.`);
  return { ev, steps, list: [...list, ...rest] };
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
  // Matrix maar deels gelezen: zeggen welk stuk het verschil maakt, zodat je op de cd kunt kijken.
  if (a.partial && a.pct - same.pct < 5) {
    const tail = (r) => [...new Set((r.matrices || []).filter((c) => dgNorm(c).includes(dgNorm(a.partial))).map((c) => c.slice(c.toUpperCase().indexOf(a.partial.toUpperCase().slice(-3)) + 3).trim()).filter(Boolean))].join(" of ");
    const ta = tail(a), tb = tail(same);
    if (ta && tb && ta !== tb) return `De matrix is maar deels gelezen ("${a.partial}"). Het stuk erna beslist: ${ta} = ${a.label} ${a.catno}, ${a.country} ${a.year}; ${tb} = ${same.label} ${same.catno}, ${same.country} ${same.year}. Kijk op de binnenring van je cd welke er staat.`;
  }
  const extra = a.reasons.filter((r) => !/^andere /.test(r) && !same.reasons.includes(r));
  if (a.pct === same.pct || !extra.length) return `${name} past even goed (${same.pct}%); de gegevens van de cd maken geen verschil.`;
  return `Het verschil met ${name} (${same.pct}%) zit in: ${extra.join(", ")}.`;
}

function renderDiscogs(res) {
  const box = $("discogs-results");
  if (!res) { box.innerHTML = ""; return; }
  if (res.kd) { renderKd(res.kd); return; }
  if (!res.list.length) { box.innerHTML = `${(res.steps || []).map((t) => `<div>${esc(t)}</div>`).join("")}<div class="muted">Niets gevonden op Discogs met deze gegevens.</div>`; return; }
  const ok = res.list.filter((r) => !r.out && !r.rest);
  const top = ok.length ? ok[0].pct : 0;
  const best = ok.filter((r) => r.pct >= top - 10 && r.pct > 0);
  const rest = res.list.filter((r) => !best.includes(r));
  const row = (r) => `<tr><td><a href="#" data-url="${esc(r.url)}">${esc(r.title)}</a></td><td>${esc(r.label)} ${esc(r.catno)}</td><td>${esc(r.country)} ${esc(String(r.year || ""))}</td><td>${r.out ? "uitgesloten" : r.rest ? "niet bekeken" : r.pct + "%"}</td><td class="muted">${r.mbLink ? "MusicBrainz linkt hiernaar; " : ""}${esc(r.out || r.reasons.join(", "))}</td></tr>`;
  const head = `<tr><th>Discogs-pagina</th><th>Label / cat.nr.</th><th>Land / jaar</th><th style="width:90px">Past</th><th>Waarom</th></tr>`;
  const sure = best.length === 1 ? "Eén uitgave past het best." : `${best.length} uitgaven passen even goed; kijk op de pagina's welke het is.`;
  const why = dgExplain(ok, res.ev);
  const steps = (res.steps || []).length ? `<ol style="margin:4px 0 6px 18px;padding:0">${res.steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>` : "";
  box.innerHTML = `${steps}<div style="margin:6px 0"><b>${esc(sure)}</b>${why ? `<br>${esc(why)}` : ""}</div><table>${head}${best.map(row).join("")}</table>` +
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
    const say = (t) => { const p = $("discogs-progress"); if (p) p.textContent = t; };
    // Met de lokale Discogs-data (dump): kandidaten → verschillen → controleren. Anders via de API.
    const local = await invoke("dump_status").catch(() => null);
    const res = local ? { kd: await kdIdentify(info, say) } : await searchDiscogs(info, say);
    if (!local) res.steps = ["Nog geen Discogs-data ingelezen (Instellingen → Discogs → Dump inlezen); gezocht via de Discogs-website.", ...(res.steps || [])];
    info.discogs = res;
    renderDiscogs(res);
  } catch (e) {
    $("discogs-results").innerHTML = `<div class="err">${esc(String(e.message || e))}</div>`;
  } finally {
    btn.disabled = false;
  }
};
