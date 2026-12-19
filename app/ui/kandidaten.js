// CD-Ripper – identificeren met de lokale Discogs-data (maandelijkse dump, alleen cd's).
// Niet eerst alles lezen en dan zoeken, maar:
//   1. kandidaten ophalen (barcode van de rip, catalogusnummer, master via MusicBrainz),
//   2. uitrekenen waarin de kandidaten van elkaar verschillen,
//   3. alleen die verschillen controleren in wat de scans lazen (vaag vergelijken met de
//      verwachte tekst: "AGTERED BY DA AUSTRIA" ≈ "MASTERED BY DADC AUSTRIA"),
//   4. uitslag: één past / wat beslist nog / geen past.
// Hard bewijs (sluit uit): de barcode uit de rip, en een matrix die duidelijk anders gelezen
// is dan bij de kandidaat. "Niet gelezen" sluit nooit iets uit.

// ---------------------------------------------------------------- Dump inlezen (Instellingen)

async function dumpShowStatus() {
  const st = await invoke("dump_status").catch(() => null);
  $("dump-status").textContent = st ? `Ingelezen: ${st.source} – ${Number(st.releases).toLocaleString("nl-NL")} cd-uitgaven (${st.imported}).` : "Nog geen Discogs-data ingelezen.";
}
$("btn-dump-get").onclick = () => invoke("open_url", { url: "https://data.discogs.com/" });
$("btn-dump-import").onclick = async () => {
  const path = await window.__TAURI__.dialog.open({ multiple: false, filters: [{ name: "Discogs-dump (releases)", extensions: ["gz", "xml"] }] });
  if (!path) return;
  if (!/releases/i.test(path)) { $("dump-status").textContent = "Kies het bestand met 'releases' in de naam (discogs_JJJJMMDD_releases.xml.gz)."; return; }
  // De map uit het veld geldt meteen.
  settings.discogs_data_dir = $("discogs-data-dir").value.trim();
  await invoke("save_settings", { settings });
  try {
    await invoke("dump_import", { path });
    $("btn-dump-import").disabled = true;
    $("btn-dump-stop").classList.remove("hidden");
    $("dump-status").textContent = "Inlezen gestart…";
  } catch (e) {
    $("dump-status").textContent = String(e);
  }
};
$("btn-dump-stop").onclick = () => invoke("dump_stop");
listen("dump-progress", (e) => {
  const p = e.payload;
  const pct = p.total ? Math.floor((100 * p.done) / p.total) : 0;
  $("dump-status").textContent = `Inlezen: ${pct}% van het bestand, ${p.releases.toLocaleString("nl-NL")} cd-uitgaven gevonden…`;
  status(`Discogs-data inlezen: ${pct}%`);
});
const dumpEnd = (text) => {
  $("btn-dump-import").disabled = false;
  $("btn-dump-stop").classList.add("hidden");
  $("dump-status").textContent = text;
  status(text);
  log(`Discogs-data: ${text}`);
};
listen("dump-done", (e) => { dumpEnd(e.payload); dumpShowStatus(); });
listen("dump-failed", (e) => dumpEnd(`Inlezen mislukt: ${e.payload}`));

// MusicBrainz-dump (mbdump.tar.bz2, CC0): zelf downloaden in de browser, hier inlezen.
async function mbdumpShowStatus() {
  const st = await invoke("mbdump_status").catch(() => null);
  $("mbdump-status").textContent = st ? `Ingelezen: ${st.source} – ${Number(st.releases).toLocaleString("nl-NL")} uitgaven met een disc-ID (${st.imported}).` : "Nog geen MusicBrainz-data ingelezen.";
}
$("btn-mbdump-get").onclick = () => invoke("open_url", { url: "https://data.metabrainz.org/pub/musicbrainz/data/fullexport/" });
$("btn-mbdump-import").onclick = async () => {
  const path = await window.__TAURI__.dialog.open({ multiple: false, filters: [{ name: "MusicBrainz-dump (mbdump.tar.bz2)", extensions: ["bz2", "tar"] }] });
  if (!path) return;
  if (!/mbdump\.tar/i.test(path) || /derived|edit|cover|cdstub|stats|documentation|sitemap/i.test(path)) { $("mbdump-status").textContent = "Kies het bestand mbdump.tar.bz2 (niet de andere delen van de dump)."; return; }
  settings.mb_data_dir = $("mb-data-dir").value.trim();
  await invoke("save_settings", { settings });
  try {
    await invoke("mbdump_import", { path });
    $("btn-mbdump-import").disabled = true;
    $("btn-mbdump-stop").classList.remove("hidden");
    $("mbdump-status").textContent = "Inlezen gestart…";
  } catch (e) {
    $("mbdump-status").textContent = String(e);
  }
};
$("btn-mbdump-stop").onclick = () => invoke("dump_stop");
listen("mbdump-progress", (e) => {
  const p = e.payload;
  const t = p.releases ? `samenvoegen: ${p.releases.toLocaleString("nl-NL")} uitgaven met een disc-ID…` : `uitpakken: ${p.total ? Math.floor((100 * p.done) / p.total) : 0}% van het bestand…`;
  $("mbdump-status").textContent = `Inlezen, ${t}`;
  status(`MusicBrainz-data inlezen, ${t}`);
});
const mbdumpEnd = (text) => {
  $("btn-mbdump-import").disabled = false;
  $("btn-mbdump-stop").classList.add("hidden");
  $("mbdump-status").textContent = text;
  status(text);
  log(`MusicBrainz-data: ${text}`);
};
listen("mbdump-done", (e) => { mbdumpEnd(e.payload); mbdumpShowStatus(); });
listen("mbdump-failed", (e) => mbdumpEnd(`Inlezen mislukt: ${e.payload}`));

// ---------------------------------------------------------------- Vergelijken

/** Normaal voor vergelijken: hoofdletters, O→0, I/L→1, alleen letters en cijfers. */
const kdNorm = (s) => String(s || "").toUpperCase().replace(/O/g, "0").replace(/[IL|]/g, "1").replace(/[^A-Z0-9]/g, "");

/** Hoe goed `needle` ergens in `hay` staat (0..1), met verlezen tekens. */
function kdFind(needle, hay) {
  const a = kdNorm(needle), b = kdNorm(hay);
  if (!a || !b) return 0;
  if (b.includes(a)) return 1;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.max(0, 1 - Math.min(...prev) / a.length);
}

/** Matrix zonder toevoegingen ("MASTERED BY …", [opmerkingen]). */
// Alleen het stukje "MADE IN <land> BY <naam>" (of MASTERED BY …) weg: een code ervoor of erna blijft.
const KD_COUNTRY_WORD = "AUSTRIA|GERMANY|W\\.?\\s?GERMANY|HOLLAND|NETHERLANDS|FRANCE|U\\.?K\\.?|ENGLAND|USA|U\\.S\\.A\\.?|JAPAN|ITALY|SPAIN|SWEDEN|BELGIUM|CANADA|AUSTRALIA|EU|E\\.U\\.?";
const KD_MADE_RE = new RegExp(`\\b(MASTERED|MANUFACTURED|MADE|PRESSED|PRINTED)\\b(\\s+IN\\s+(THE\\s+)?(${KD_COUNTRY_WORD}|(?!BY\\b)[A-Z.]+))?(\\s+BY\\s+(?!\\d)[A-Z][A-Z0-9.&-]*(\\s+(${KD_COUNTRY_WORD}|[A-Z])(?=\\s|$))?)?`, "gi");
const kdMatrixCode = (v) => String(v || "").replace(/\[[^\]]*\]/g, " ").replace(KD_MADE_RE, " ").replace(/\s+/g, " ").trim();

const KD_ROLES = /pressed by|manufactured by|made by|glass mastered at|mastered at|lacquer cut at|printed by/i;

/** Alle vergelijkbare kenmerken van één uitgave: naam → lijst waarden. */
function kdFeatures(r) {
  const ids = r.identifiers || [];
  // Lege plekken op Discogs ("-", "none", "n/a") tellen als leeg: geen code om te meten of te vergelijken.
  const real = (v) => /[A-Za-z0-9]/.test(v) && !/^(none|n\/?a|unknown|-+)$/i.test(v.trim());
  const of = (re) => ids.filter((i) => re.test(i.type || "")).map((i) => String(i.value || "").trim()).filter(real);
  const f = {
    matrix: of(/matrix|runout/i),
    mould: of(/mould sid/i),
    mastering: of(/mastering sid/i),
    barcode: of(/^barcode$/i).map((v) => v.replace(/\D/g, "")).filter((v) => v.length >= 8),
    labelcode: of(/label code/i),
    pricecode: of(/price code/i),
    rights: of(/rights society/i),
    other: ids.filter((i) => /^other$/i.test(i.type || "")).map((i) => `${i.description ? i.description + ": " : ""}${i.value}`),
    plant: (r.companies || []).filter((c) => KD_ROLES.test(c.entity_type_name || "")).map((c) => `${c.entity_type_name} – ${String(c.name || "").replace(/\s*\(\d+\)$/, "")}`),
    catno: [...new Set((r.labels || []).map((l) => l.catno).filter((c) => c && !/^none$/i.test(c)))],
    label: [...new Set((r.labels || []).map((l) => String(l.name || "").replace(/\s*\(\d+\)$/, "")))],
    country: r.country ? [r.country] : [],
    year: r.released ? [String(r.released).slice(0, 4)] : [],
    isrc: [...new Set([...of(/isrc/i), ...String(r.notes || "").matchAll(/\b([A-Z]{2}-?[A-Z0-9]{3}-?\d{2}-?\d{5})\b/g)].map((x) => (typeof x === "string" ? x : x[1]).replace(/-/g, "").toUpperCase()))],
    notes: String(r.notes || "").split(/\r?\n|(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 6),
  };
  return f;
}

const KD_NAMES = {
  matrix: "Matrix / runout", mould: "Mould SID", mastering: "Mastering SID", barcode: "Barcode", labelcode: "Labelcode",
  pricecode: "Prijscode", rights: "Rechtenorganisatie", other: "Overige codes", plant: "Perserij / mastering",
  catno: "Catalogusnummer", label: "Label", country: "Land", year: "Jaar", notes: "Notes",
};
// Wat op de cd zelf staat (te controleren met de scans) en wat op hoes/boekje (niet gescand).
const KD_ON_DISC = new Set(["matrix", "mould", "mastering", "barcode", "labelcode", "pricecode", "rights", "plant", "catno", "label", "other"]);

/** Velden waarin de kandidaten verschillen (op volgorde van belang). */
function kdDifferences(cands) {
  const order = ["matrix", "mastering", "mould", "barcode", "plant", "pricecode", "labelcode", "catno", "label", "rights", "other", "country", "year", "notes"];
  return order.filter((k) => {
    const sig = cands.map((c) => [...c.f[k]].map(kdNorm).sort().join("|"));
    return new Set(sig).size > 1;
  });
}

/** Wat de scans en de rip gaven, als één verzameling teksten. `sure`: alleen wat gemeten is
 *  (rip) of door beide leesmodellen hetzelfde gelezen (bevestigd). */
function kdPool(info, sure = false) {
  return info.rows.filter((r) => (r.how === "scanner" || r.how === "rip") && (!sure || r.how === "rip" || r.check === "ja")).map((r) => r.value);
}

/** Eén waarde van een kandidaat controleren in de scans: { mark, sim, seen }. */
function kdCheck(value, pool, kind) {
  const v = kind === "matrix" ? kdMatrixCode(value) : kind === "plant" ? value.split(" – ").pop() : kind === "other" ? value.split(": ").pop() : value;
  let best = 0, seen = "", partial = false;
  for (const t of pool) {
    const s = kdFind(v, t);
    if (s > best) { best = s; seen = t; }
    // Alleen het begin gelezen ("CDEPC-463390" van "CDEPC-463390 12 B9").
    const nt = kdNorm(t), nv = kdNorm(v);
    if (nt.length >= 8 && nv.startsWith(nt) && nt.length < nv.length) { partial = true; if (!seen) seen = t; }
  }
  const mark = best >= 0.9 ? "ok" : partial ? "deels" : best >= 0.75 ? "lijkt" : "niet";
  return { mark, sim: best, seen };
}

/** Kleur van een overgebleven kandidaat: groen = de gekozen uitgave; geel = past ook, maar op
 *  Discogs staat te weinig om hem uit te sluiten of te kiezen. Geeft { cls, text }. */
function kdTint(c, o, cols) {
  const empty = (cols || []).filter((k) => { const v = (c.marks[k] && c.marks[k].values) || (c.f && c.f[k]) || []; return !v.length; });
  const miss = empty.length ? `; op Discogs ontbreekt: ${empty.map((k) => KD_NAMES[k]).join(", ")}` : "";
  if (o && o.kind === "one" && c.r.id === o.release) return { cls: "kd-green", text: "gekozen: past bij alle feiten" };
  if (o && o.kind === "one") return { cls: "kd-yellow", text: `past ook, maar is niet te bevestigen${miss}` };
  return { cls: "kd-yellow", text: `past${miss}${o && o.kind === "more" ? " (nog niet te kiezen)" : ""}` };
}

/**
 * De hele zoektocht met de lokale data. Geeft { steps, cands, diffs, remaining, outcome }.
 */
async function kdIdentify(info, progress) {
  const steps = [];
  const pool = kdPool(info);
  const poolSure = kdPool(info, true);
  const ripBarcode = (info.rows.find((r) => r.field === "barcode" && r.how === "rip") || {}).value || "";
  const m = typeof mbInfo === "object" ? mbInfo[readShown] : null;
  const mbRel = m && m.choice === "ja" && m.releases.length ? mbBest(m, info).r : null;

  // 1. Kandidaten.
  progress("Kandidaten zoeken in de Discogs-data…");
  const keys = [];
  const why = [];
  if (ripBarcode) { keys.push(`b:${ripBarcode}`); why.push("barcode van de rip"); }
  if (mbRel) {
    for (const id of mbRel.discogs || []) keys.push(`r:${id}`);
    for (const id of mbRel.discogsMasters || []) keys.push(`m:${id}`);
    if ((mbRel.discogs || []).length || (mbRel.discogsMasters || []).length) why.push("Discogs-link van MusicBrainz");
    if (mbRel.barcode && !ripBarcode) { keys.push(`b:${mbRel.barcode}`); why.push("barcode van MusicBrainz"); }
  }
  const scanCat = info.rows.filter((r) => r.field === "catno" && r.how === "scanner").map((r) => r.value);
  for (const c of scanCat) keys.push(`c:${c}`);
  if (scanCat.length) why.push("gescand catalogusnummer");
  // Niets van de cd zelf om mee te zoeken: dan de inlay (alleen bevestigde waarden).
  if (!keys.length) {
    for (const r of info.rows.filter((x) => x.how === "inlay" && x.check === "ja")) {
      if (r.field === "barcode") keys.push(`b:${String(r.value).replace(/\D/g, "").replace(/^0+/, "")}`);
      if (r.field === "catno") keys.push(`c:${r.value}`);
    }
    if (keys.length) why.push("de inlay (de cd zelf gaf niets om mee te zoeken)");
  }
  if (!keys.length) throw new Error("Geen barcode, MusicBrainz-link of catalogusnummer om mee te zoeken.");
  let found = await invoke("dump_lookup", { keys, max: 300 });
  // Alle cd-versies van hetzelfde album (master) erbij.
  const masters = [...new Set(found.map((r) => r.master_id).filter(Boolean))].slice(0, 3);
  if (masters.length) {
    const more = await invoke("dump_lookup", { keys: masters.map((x) => `m:${x}`), max: 400 });
    for (const r of more) if (!found.some((x) => x.id === r.id)) found.push(r);
  }
  // Bij een groot album: alleen de versies met dezelfde barcode of hetzelfde catalogusnummer
  // als die er zijn (de rest kan het niet zijn of is niet te onderscheiden).
  let cands = found.map((r) => ({ r, f: kdFeatures(r), marks: {}, out: null, pts: 0 }));
  const total = cands.length;
  const sameBar = ripBarcode ? cands.filter((c) => c.f.barcode.some((b) => b.replace(/^0+/, "") === ripBarcode.replace(/\D/g, "").replace(/^0+/, ""))) : [];
  const sameCat = scanCat.length ? cands.filter((c) => c.f.catno.some((x) => scanCat.some((s) => kdFind(s, x) >= 0.85 || kdFind(x, s) >= 0.85))) : [];
  const narrowed = sameBar.length ? cands.filter((c) => sameBar.includes(c) || (!c.f.barcode.length && sameCat.includes(c))) : sameCat.length ? sameCat : cands;
  steps.push(`Kandidaten: ${total} cd-uitgaven gevonden (via ${why.join(", ")})${narrowed.length < total ? `, ${narrowed.length} met dezelfde ${sameBar.length ? "barcode" : "catalogusnummer"}` : ""}.`);
  cands = narrowed;
  if (!cands.length) return { steps, cands: [], diffs: [], remaining: [], outcome: { kind: "none", text: "Geen enkele cd-uitgave op Discogs gevonden met deze gegevens." } };

  // 2. Verschillen.
  const diffs = kdDifferences(cands);
  steps.push(diffs.length ? `Verschillen tussen de kandidaten: ${diffs.map((k) => KD_NAMES[k]).join(", ")}.` : "De kandidaten verschillen in niets dat in de Discogs-data staat.");

  // 3. Controleren in de scans.
  progress("Verschillen controleren in de scans…");
  for (const c of cands) {
    for (const k of diffs) {
      if (!KD_ON_DISC.has(k)) { c.marks[k] = c.f[k].length ? { mark: "hoes", values: c.f[k] } : { mark: "leeg", values: [] }; continue; }
      if (!c.f[k].length) { c.marks[k] = { mark: "leeg", values: [] }; continue; }
      const checks = c.f[k].map((v) => ({ v, ...kdCheck(v, pool, k) }));
      const best = checks.sort((a, b) => b.sim - a.sim)[0];
      c.marks[k] = { ...best, values: c.f[k] };
      c.pts += { ok: 1, deels: 0.5, lijkt: 0.5, niet: 0 }[best.mark] * (k === "matrix" ? 3 : k === "mastering" || k === "mould" ? 2 : 1);
    }
  }
  // Gemeten van de cd tijdens het rippen: MCN (de barcode in het subkanaal) en ISRC's.
  const ripIsrc = info.rows.filter((r) => r.field === "isrc" && r.how === "rip").map((r) => String(r.value).replace(/^\d+\.\s*/, "").replace(/-/g, "").toUpperCase());
  steps.push(`Gemeten tijdens het rippen: ${ripBarcode ? `MCN ${ripBarcode}` : "geen MCN (de cd gaf geen barcode)"}${ripIsrc.length ? `, ${ripIsrc.length} ISRC's` : ", geen ISRC's"}.`);
  // Hard bewijs: ISRC's. Noemt Discogs bij een kandidaat minstens twee ISRC's en zit daar geen
  // enkele van de rip bij, dan is het een andere opname of uitgave.
  if (ripIsrc.length) {
    for (const c of cands) {
      if (c.f.isrc.length < 2) continue;
      const hit = c.f.isrc.filter((x) => ripIsrc.includes(x)).length;
      if (!hit) c.out = "andere ISRC's dan de rip gaf";
      else c.pts += 1;
    }
  }
  // Hard bewijs 1: de barcode uit de rip.
  if (ripBarcode) {
    const d = ripBarcode.replace(/\D/g, "").replace(/^0+/, "");
    for (const c of cands) if (c.f.barcode.length && !c.f.barcode.some((b) => b.replace(/^0+/, "") === d)) c.out = "andere barcode dan de rip gaf";
  }
  // Hard bewijs: een barcode van de inlay die bevestigd is (controlecijfer klopt én v4 las
  // hetzelfde). Alleen als de rip geen barcode gaf.
  if (!ripBarcode) {
    const ib = info.rows.filter((r) => r.how === "inlay" && r.field === "barcode" && r.check === "ja" && (r.via || []).includes("v4")).map((r) => String(r.value).replace(/\D/g, "").replace(/^0+/, ""));
    if (ib.length) for (const c of cands) if (!c.out && c.f.barcode.length && !c.f.barcode.some((b) => ib.includes(b.replace(/^0+/, "")))) c.out = `andere barcode dan op de inlay (bevestigd: ${ib.join(", ")})`;
  }
  // Hard bewijs: een catalogusnummer van het label dat bevestigd is (v4 las hetzelfde). Een
  // kandidaat met een duidelijk ander nummer (twee of meer tekens verschil) valt af.
  const labCat = info.rows.filter((r) => r.field === "catno" && r.how === "scanner" && r.check === "ja" && r.sides.some((x) => /^labelkant/.test(x))).map((r) => kdNorm(r.value));
  if (labCat.length) {
    const lev = (a, b) => { const m = a.length, n = b.length, d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]); for (let j = 1; j <= n; j++) d[0][j] = j; for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[m][n]; };
    for (const c of cands) {
      if (c.out || !c.f.catno.length) continue;
      if (!c.f.catno.some((x) => labCat.some((v) => lev(kdNorm(x), v) <= 1))) c.out = `ander catalogusnummer dan op het label (bevestigd: ${info.rows.find((r) => r.field === "catno" && r.check === "ja").value})`;
    }
  }
  // Hard bewijs 2: de matrix. Las de scan een matrix die bij een kandidaat (bijna) exact past,
  // dan vallen kandidaten af waarvan de matrix duidelijk anders is.
  // Alleen een bevestigde lezing (v6 en v4 lazen hetzelfde) sluit uit; een onbevestigde
  // helpt wel kiezen, maar laat niets afvallen.
  if (diffs.includes("matrix")) {
    const sure = new Map(cands.filter((c) => c.f.matrix.length).map((c) => {
      const ch = c.f.matrix.map((v) => kdCheck(v, poolSure, "matrix")).sort((a, b) => b.sim - a.sim)[0];
      return [c, ch];
    }));
    const top = Math.max(0, ...[...sure.values()].map((x) => x.sim));
    const anyPartial = [...sure.values()].some((x) => x.mark === "deels");
    if (top < 0.85 && !anyPartial && Math.max(0, ...cands.filter((c) => c.f.matrix.length).map((c) => c.marks.matrix.sim)) >= 0.85) steps.push("De matrix is gelezen, maar niet bevestigd (niet door v4 en niet door de tweede scan): die sluit daarom niets uit.");
    for (const c of cands) {
      if (c.out || !c.f.matrix.length) continue;
      const s = sure.get(c).sim;
      if (top >= 0.95 && s < top - 0.04) c.out = `matrix past niet (gelezen: ${c.marks.matrix.seen || "?"})`;
      else if ((top >= 0.85 || anyPartial) && s < 0.6 && sure.get(c).mark !== "deels") c.out = "matrix past niet bij wat de scan las";
    }
  }
  let remaining = cands.filter((c) => !c.out).sort((a, b) => b.pts - a.pts);
  const outN = cands.length - remaining.length;
  steps.push(`Gecontroleerd in de scans: ${outN ? `${outN} vallen af (hard bewijs), ` : ""}${remaining.length} ${remaining.length === 1 ? "blijft" : "blijven"} over.`);

  // 3b. Laatste controle: de inlay (achterkant van het doosje). Alleen bevestigde waarden
  // (barcode met kloppend controlecijfer, of door v4 hetzelfde gelezen), en alleen op wat
  // na de cd zelf nog over is. Zou de inlay alles laten afvallen, dan valt er niets af.
  const inl = info.rows.filter((r) => r.how === "inlay" && r.check === "ja");
  const inlBar = inl.filter((r) => r.field === "barcode").map((r) => String(r.value).replace(/\D/g, "").replace(/^0+/, ""));
  const inlCat = inl.filter((r) => r.field === "catno").map((r) => r.value);
  if (inlBar.length || inlCat.length) {
    const why = (c) => {
      if (inlBar.length && c.f.barcode.length && !c.f.barcode.some((b) => inlBar.includes(b.replace(/^0+/, "")))) return `andere barcode dan op de inlay (${inlBar.join(", ")})`;
      if (inlCat.length && c.f.catno.length && !c.f.catno.some((x) => inlCat.some((v) => kdFind(v, x) >= 0.9 || kdFind(x, v) >= 0.9))) return `ander catalogusnummer dan op de inlay (${inlCat.join(", ")})`;
      return null;
    };
    const verdict = remaining.map((c) => [c, why(c)]);
    const off = verdict.filter(([, w]) => w);
    const what = [inlBar.length ? `barcode ${inlBar.join(", ")}` : "", inlCat.length ? `catalogusnummer ${inlCat.join(", ")}` : ""].filter(Boolean).join(" en ");
    if (!off.length) steps.push(`Laatste controle met de inlay (${what}): past bij ${remaining.length === 1 ? "de overgebleven uitgave" : `alle ${remaining.length} overgebleven uitgaven`}.`);
    else if (off.length === remaining.length) steps.push(`Laatste controle met de inlay (${what}): past bij geen van de overgebleven uitgaven. Er valt daarom niets af; misschien hoort de inlay bij een andere uitgave dan de cd.`);
    else {
      for (const [c, w] of off) c.out = w;
      remaining = remaining.filter((c) => !c.out);
      steps.push(`Laatste controle met de inlay (${what}): ${off.length} ${off.length === 1 ? "valt" : "vallen"} af, ${remaining.length} ${remaining.length === 1 ? "blijft" : "blijven"} over.`);
    }
  }

  // 4. Uitslag.
  let outcome;
  // Eén kandidaat waarvan de matrix echt overeenkomt, terwijl de rest alleen overblijft
  // omdat hun matrix op Discogs leeg is: die ene wint, de rest wordt apart gemeld.
  const solid = remaining.filter((c) => c.marks.matrix && c.marks.matrix.mark === "ok");
  const gapOnly = remaining.filter((c) => c.marks.matrix && c.marks.matrix.mark === "leeg");
  if (remaining.length > 1 && solid.length === 1 && solid.length + gapOnly.length === remaining.length) {
    const c = solid[0];
    outcome = { kind: "one", release: c.r.id, text: `Eén uitgave past bij al het harde bewijs: ${kdTitle(c.r)}.`,
      lines: gapOnly.map((g) => `Let op: ${kdTitle(g.r)} heeft op Discogs geen matrix. Die valt niet uit te sluiten, maar is ook niet bevestigd.`) };
  } else if (remaining.length === 1) {
    const c = remaining[0];
    outcome = { kind: "one", release: c.r.id, text: `Eén uitgave past bij al het harde bewijs: ${kdTitle(c.r)}.` };
  } else if (remaining.length > 1) {
    const left = kdDifferences(remaining).filter((k) => KD_ON_DISC.has(k) || k === "notes" || k === "year" || k === "country");
    const lines = left.slice(0, 4).map((k) => `${KD_NAMES[k]}: ${remaining.map((c) => `${c.f[k].length ? c.f[k].join(" / ") : "(leeg op Discogs)"} → r${c.r.id}`).join("; ")}`);
    const matrixPartial = remaining.some((c) => c.marks.matrix && c.marks.matrix.mark === "deels");
    const matrixRead = remaining.some((c) => c.marks.matrix && c.marks.matrix.mark === "ok");
    const ask = left.includes("matrix") && matrixRead
      ? "De matrix is gelezen, maar niet elke kandidaat heeft een matrix op Discogs. Controleer de andere kenmerken hierboven."
      : left.includes("matrix")
      ? matrixPartial ? "De matrix is maar deels gelezen. Kijk op de binnenring van de speelkant welk stuk erachter staat, of scan de speelkant nog eens met de cd een kwartslag gedraaid." : "Kijk op de binnenring van de speelkant welke matrix er staat, of scan die nog eens met de cd een kwartslag gedraaid."
      : left.length ? `Kijk op de cd, hoes of het boekje naar: ${left.map((k) => KD_NAMES[k]).join(", ")}.` : "De Discogs-data maakt geen verschil tussen deze uitgaven.";
    outcome = { kind: "more", text: `${remaining.length} uitgaven passen. Wat nog beslist:`, lines, ask };
  } else {
    const almost = cands.filter((c) => /matrix/.test(c.out || "") && c.marks.matrix && c.marks.matrix.sim >= 0.85);
    outcome = { kind: "none", text: "Geen enkele kandidaat past bij het harde bewijs. Waarschijnlijk een variant die (nog) niet op Discogs staat, of de juiste uitgave mist gegevens.", lines: almost.map((c) => kdTitle(c.r)) };
  }
  // Uitgaven die alleen passen omdat Discogs een veld leeg laat, apart melden.
  const empties = remaining.filter((c) => !(outcome.kind === "one" && c.r.id !== outcome.release) && diffs.some((k) => KD_ON_DISC.has(k) && c.marks[k] && c.marks[k].mark === "leeg"));
  if (empties.length) outcome.empty = empties.map((c) => `r${c.r.id}: ${diffs.filter((k) => KD_ON_DISC.has(k) && c.marks[k].mark === "leeg").map((k) => KD_NAMES[k]).join(", ")} leeg op Discogs`);
  // Hulp (geen hard bewijs): de PaddleOCR-meting en de foto's op Discogs, alleen als er
  // nog meer dan één uitgave over is.
  if (remaining.length > 1) {
    const hints = [];
    try { const h = await kdMeasure(info, remaining, progress); if (h) hints.push(h); } catch (e) { hints.push(`Meting (PaddleOCR v6): niet gelukt (${e.message || e}).`); }
    try { const h = await kdComparePhotos(remaining, progress); if (h) hints.push(h); } catch (e) { hints.push(`Foto's vergelijken: niet gelukt (${e.message || e}).`); }
    if (hints.length) outcome.hints = hints;
  }
  return { steps, cands, diffs, remaining, outcome };
}

/** Meting met PaddleOCR v6: hoe waarschijnlijk vindt het leesmodel elk van de resterende
 *  matrixcodes op het plaatje van de matrixregel? Het rekent per code de kans uit dat precies
 *  die tekens er staan (uit de kansen per positie), dus "12 B9" tegen "12 B1". Kiest alleen bij
 *  een duidelijke marge; anders blijft het onbeslist. Telt als hulp, niet als hard bewijs. */
const KD_MARGIN = Math.log(20); // de beste moet minstens 20× waarschijnlijker zijn
async function kdMeasure(info, remaining, progress) {
  const out = [];
  for (const [field, name] of [["matrix", "matrix"], ["mastering", "mastering SID"], ["mould", "mould SID"]]) {
    const h = await kdMeasureField(info, remaining, progress, field, name);
    if (h) out.push(h);
  }
  return out.length ? out.join(" ") : null;
}

/** Eén soort code meten (matrix, mastering SID of mould SID): hoe waarschijnlijk vindt
 *  PaddleOCR v6 elk van de codes van de resterende kandidaten op de ringregel die erop lijkt. */
async function kdMeasureField(info, remaining, progress, field, name) {
  const withMx = remaining.filter((c) => c.f[field].length);
  if (!withMx.length || !(info.ringImgs || []).length) return null;
  const norm = (v) => (field === "matrix" ? kdMatrixCode(v) : String(v).toUpperCase().replace(/\s+/g, " ").trim());
  const opts = [];
  for (const c of withMx) for (const v of c.f[field]) { const code = norm(v); if (code && key(code).length >= 3 && !opts.some((o) => o.code === code)) opts.push({ code, ids: [] }); }
  for (const c of withMx) for (const v of c.f[field]) { const o = opts.find((x) => x.code === norm(v)); if (o && !o.ids.includes(c.r.id)) o.ids.push(c.r.id); }
  // Eén code (de andere kandidaten hebben dit veld leeg): alleen meten tegen wat de scan las.
  const single = opts.length === 1;
  if (!opts.length) return null;
  // De ringregel(s) die op deze codes lijken: de stukken van die regel naast elkaar in één plaatje.
  const sid = field !== "matrix";
  const lines = info.ringImgs.filter((x) => (sid ? /IFPI|1FP|FPI/i.test(x.text) : true) && opts.some((o) => kdFind(kdNorm(x.text).slice(0, 8), sid ? o.code.replace(/\s+/g, "") : o.code) >= 0.6));
  if (!lines.length) return sid ? null : "Meting (PaddleOCR v6): geen ringregel gevonden die op een van de matrixcodes lijkt.";
  progress(`PaddleOCR v6 meet welke ${name} op de binnenring staat…`);
  let best = null, bestImg = null;
  for (const l of lines.slice(0, 3)) {
    const img = await kdJoinPieces(l.imgs);
    // IFPI L-codes staan in een breed, plat lettertype: ook horizontaal samengedrukt (0,3×) meten.
    const imgs = field === "mastering" ? [img, await kdSqueeze(img, 0.3)] : [img];
    for (const im of imgs) {
      const sc = await Paddle.score(im, opts.map((o) => o.code));
      const order = sc.map((v, i) => ({ v, o: opts[i] })).sort((a, b) => b.v - a.v);
      if (!isFinite(order[0].v)) continue;
      if (!best || order[0].v > best[0].v) { best = order; bestImg = im; }
    }
  }
  if (!best) return `Meting ${name} (PaddleOCR v6): de codes bevatten tekens die het model niet kent.`;
  const margin = single ? Infinity : best[0].v - best[1].v;
  const times = !isFinite(margin) ? "veel" : margin > 20 ? "meer dan een miljard" : `ongeveer ${Math.round(Math.exp(margin)).toLocaleString("nl-NL")}`;
  // Wat de scan zelf las, ook meten: past dat veel beter dan elke kandidaat, dan staat er
  // waarschijnlijk een code die bij geen kandidaat hoort en wijst de meting niemand aan.
  const rowF = { matrix: "matrix", mastering: "mastering_sid", mould: "mould_sid" }[field];
  // Alleen lezingen waarvan de cijfers echt anders zijn dan de beste kandidaat (een losse
  // extra letter of punt telt niet).
  const dg = (v) => String(v).replace(/\D/g, "");
  const own = [...new Set((info.rows || []).filter((r) => r.field === rowF && r.how === "scanner").map((r) => norm(r.value)).filter((v) => v && dg(v).length >= 3 && !dg(best[0].o.code).includes(dg(v)) && !dg(v).includes(dg(best[0].o.code)) && !opts.some((o) => kdNorm(o.code) === kdNorm(v))))];
  if (own.length && bestImg) {
    const os = await Paddle.score(bestImg, own);
    let oi = -1;
    os.forEach((v, i) => { if (isFinite(v) && v - best[0].v > KD_MARGIN && (oi < 0 || v > os[oi])) oi = i; });
    if (oi >= 0 && single) {
      for (const id of best[0].o.ids) { const c = remaining.find((x) => x.r.id === id); if (c) c.hint = (c.hint || "") + `PaddleOCR-meting: ${name} "${best[0].o.code}" past niet bij de scan ("${own[oi]}" past beter). `; }
      return `Meting ${name} (PaddleOCR v6, hulp): alleen ${best[0].o.ids.map((i) => `r${i}`).join(", ")} noemt een ${name} ("${best[0].o.code}"), maar de scan leest "${own[oi]}" en dat past ${Math.exp(Math.min(20, os[oi] - best[0].v)) > 1e8 ? "veel" : Math.round(Math.exp(os[oi] - best[0].v)).toLocaleString("nl-NL") + "×"} beter.`;
    }
    if (oi >= 0) return `Meting ${name} (PaddleOCR v6): de scan leest "${own[oi]}", en dat past ${Math.exp(Math.min(20, os[oi] - best[0].v)) > 1e8 ? "veel" : Math.round(Math.exp(os[oi] - best[0].v)).toLocaleString("nl-NL") + "×"} beter dan elke kandidaat (beste: "${best[0].o.code}"). Geen kandidaat heeft deze ${name}; de meting wijst niemand aan.`;
  }
  if (single) return null;
  if (margin < KD_MARGIN) return `Meting ${name} (PaddleOCR v6, hulp): onbeslist. "${best[0].o.code}" en "${best[1].o.code}" zijn ongeveer even waarschijnlijk (${times}× verschil, nodig is 20×).`;
  // Bijna-varianten van de winnaar die geen kandidaat zijn (1/I, 0/O, 5/6, 8/3 …): is er een
  // die veel beter past, dan staat er waarschijnlijk iets anders en is de meting zwak.
  const near = kdNearVariants(best[0].o.code).filter((v) => !opts.some((o) => o.code === v));
  let weak = "";
  if (near.length) {
    const ns = await Paddle.score(bestImg, near);
    let bi = -1;
    ns.forEach((v, i) => { if (isFinite(v) && v - best[0].v > KD_MARGIN && (bi < 0 || v > ns[bi])) bi = i; });
    if (bi >= 0) weak = ` Let op: "${near[bi]}" (geen kandidaat) past ${Math.round(Math.exp(Math.min(20, ns[bi] - best[0].v))).toLocaleString("nl-NL")}× beter; de meting is daarom zwak.`;
  }
  for (const id of best[0].o.ids) { const c = remaining.find((x) => x.r.id === id); if (c) c.hint = (c.hint || "") + `PaddleOCR-meting wijst deze ${name} aan${weak ? " (zwak)" : ""}. `; }
  return `Meting ${name} (PaddleOCR v6, hulp, geen hard bewijs): "${best[0].o.code}" is ${times}× waarschijnlijker dan "${best[1].o.code}" → ${best[0].o.ids.map((i) => `r${i}`).join(", ")}.${weak}`;
}

/** Codes die één teken verschillen van `code` op een plek waar ring-OCR vaak twijfelt. */
function kdNearVariants(code) {
  const pairs = { 1: "I7", I: "1L", 0: "OD8", O: "0D", 5: "6S", 6: "58", 8: "306B", 3: "8", S: "5", B: "8", D: "0", L: "1", 7: "1", 2: "Z", Z: "2" };
  const out = new Set();
  [...code].forEach((ch, i) => { for (const r of pairs[ch] || "") out.add(code.slice(0, i) + r + code.slice(i + 1)); });
  out.delete(code);
  return [...out].slice(0, 40);
}

/** Plaatje (base64) horizontaal schalen met factor `fx` (hoogte blijft). */
async function kdSqueeze(b64, fx) {
  const b = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
  const c = document.createElement("canvas"); c.width = Math.max(16, Math.round(b.width * fx)); c.height = b.height;
  const x = c.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(b, 0, 0, c.width, c.height); b.close();
  return c.toDataURL("image/jpeg", 0.92).split(",")[1];
}

/** Stukken van één ringregel (base64, al in leesstand) naast elkaar in één plaatje, even hoog,
 *  met een kleine tussenruimte in de achtergrondkleur. */
async function kdJoinPieces(imgs) {
  const bmps = [];
  for (const b of imgs) bmps.push(await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b)).blob()));
  const H = 64, gap = 24, ws = bmps.map((b) => Math.round((b.width * H) / b.height));
  const c = document.createElement("canvas"); c.width = ws.reduce((a, w) => a + w, 0) + gap * (bmps.length + 1); c.height = H;
  const x = c.getContext("2d", { willReadFrequently: true });
  // Achtergrond: de mediane kleur van de rand van het eerste stuk.
  const t = document.createElement("canvas"); t.width = ws[0]; t.height = H;
  const tx = t.getContext("2d", { willReadFrequently: true }); tx.drawImage(bmps[0], 0, 0, ws[0], H);
  const d = tx.getImageData(0, 0, ws[0], H).data, edge = [];
  for (let i = 0; i < ws[0]; i++) { edge.push(d[4 * i]); edge.push(d[4 * ((H - 1) * ws[0] + i)]); }
  edge.sort((a, b) => a - b);
  const g = edge[edge.length >> 1];
  x.fillStyle = `rgb(${g},${g},${g})`; x.fillRect(0, 0, c.width, H);
  let at = gap;
  bmps.forEach((b, i) => { x.drawImage(b, at, 0, ws[i], H); at += ws[i] + gap; b.close(); });
  return c.toDataURL("image/jpeg", 0.92).split(",")[1];
}

/** De cd op een beeld rond afgerold (48 stralen van 25% tot 98% van de straal × 256
 *  hoeken, grijswaarden, genormaliseerd). Zo zijn twee beelden van een cd te vergelijken,
 *  hoe de cd ook gedraaid lag. */
function kdImageFeatures(src, cx, cy, rad) {
  const S = 256, c = document.createElement("canvas"); c.width = c.height = S;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.fillStyle = "#fff"; x.fillRect(0, 0, S, S);
  x.drawImage(src, cx - rad, cy - rad, 2 * rad, 2 * rad, 0, 0, S, S);
  const p = x.getImageData(0, 0, S, S).data;
  // Drie kanalen: helderheid en twee kleurverschillen (een rode of blauwe balk telt mee).
  const R = 48, A = 256, out = new Float32Array(3 * R * A);
  for (let i = 0; i < R; i++) {
    const r = (0.25 + (0.73 * i) / (R - 1)) * (S / 2);
    for (let j = 0; j < A; j++) {
      const a = (j / A) * 2 * Math.PI, px = Math.min(S - 1, Math.max(0, Math.round(S / 2 + r * Math.cos(a)))), py = Math.min(S - 1, Math.max(0, Math.round(S / 2 + r * Math.sin(a))));
      const q = (py * S + px) * 4;
      out[i * A + j] = 0.299 * p[q] + 0.587 * p[q + 1] + 0.114 * p[q + 2];
      out[R * A + i * A + j] = p[q] - p[q + 1];
      out[2 * R * A + i * A + j] = p[q + 2] - (p[q] + p[q + 1]) / 2;
    }
  }
  // Helderheid genormaliseerd; de kleurkanalen met dezelfde schaal (anders wordt een grijze cd
  // met wat ruis "kleurrijk").
  const n = R * A;
  let m = 0; for (let k = 0; k < n; k++) m += out[k]; m /= n;
  let sd = 0; for (let k = 0; k < n; k++) { out[k] -= m; sd += out[k] ** 2; }
  sd = Math.sqrt(sd / n) || 1;
  for (let k = 0; k < 3 * n; k++) out[k] /= sd;
  return out;
}
/** Hoe goed twee afgerolde cd's overeenkomen bij de best passende draaiing (-1..1). */
function kdImageSim(a, b) {
  // Genormaliseerde correlatie over alle drie de kanalen, bij de best passende draaiing.
  const R = 48, A = 256, C = 3;
  let na = 0, nb = 0;
  for (let k = 0; k < C * R * A; k++) { na += a[k] * a[k]; nb += b[k] * b[k]; }
  const norm = Math.sqrt(na * nb) || 1;
  let best = -1;
  for (let off = 0; off < A; off++) {
    let s = 0;
    for (let c = 0; c < C; c++) for (let i = 0; i < R; i++) { const o = (c * R + i) * A; for (let j = 0; j < A; j++) s += a[o + j] * b[o + ((j + off) % A)]; }
    best = Math.max(best, s / norm);
  }
  return best;
}

// Vanaf deze overeenkomst (na de best passende draaiing) heet een foto "gelijk".
const KD_SAME = 0.7;

/** Staat er een cd op deze foto? Zo ja: { x, y, rad } van de cd. Foto's op Discogs hebben
 *  geen schaal, dus een paar schattingen (cd vult het beeld, of iets kleiner). */
function kdDiscOnPhoto(bmp) {
  const m = Math.min(bmp.width, bmp.height);
  if (m < 150) return null;
  for (const frac of [1, 0.8, 0.6]) {
    const ppm = (m * frac) / (2 * CD_GEOM.outerR);
    let found = [];
    try { found = locateDiscs(bmp, ppm); } catch { found = []; }
    const d = found[0];
    if (!d) continue;
    const rad = CD_GEOM.outerR * ppm;
    // De hele cd moet op de foto staan (een beetje rand eraf mag).
    if (d.x - rad < -0.1 * rad || d.y - rad < -0.1 * rad || d.x + rad > bmp.width + 0.1 * rad || d.y + rad > bmp.height + 0.1 * rad) continue;
    return { x: d.x, y: d.y, rad: Math.min(rad, d.x, d.y, bmp.width - d.x, bmp.height - d.y) };
  }
  return null;
}

/** De scan van een kant van de cd vergelijken met de foto's van de cd zelf (niet de hoes)
 *  van elke resterende uitgave op Discogs. Per uitgave: "gelijk", "niet gelijk" of "geen
 *  cd-foto op Discogs". Foto's van verschillende uitgaven worden nooit met elkaar
 *  vergeleken. Telt alleen als hulp, sluit niets uit. */
async function kdComparePhotos(remaining, progress) {
  if (!settings.discogs_token) return "Foto's vergelijken: vul je Discogs-token in bij Instellingen.";
  const sp = scanProj && scanProj.list.find((d) => d.disc === readShown);
  if (!sp || (!sp.label && !sp.play)) return null;
  progress("Foto's van de cd op Discogs vergelijken met je scans…");
  // Kenmerken van de eigen scans (labelkant en speelkant).
  const mine = [];
  for (const [path, side] of [[sp.label, "labelkant"], [sp.play, "speelkant"]]) {
    if (!path) continue;
    const { bytes, bmp, scale } = await loadScan(path, 1600);
    try {
      const dpi = readDpi(bytes);
      const ppm = ((dpi >= 150 ? dpi : settings.scan_dpi || 1200) / 25.4) * scale;
      const d = singleDisc(bmp, ppm);
      mine.push({ side, f: kdImageFeatures(bmp, d.x, d.y, Math.min(CD_GEOM.outerR * ppm, d.x, d.y, bmp.width - d.x, bmp.height - d.y)) });
    } finally {
      bmp.close();
    }
  }
  const lines = [];
  for (const c of remaining.slice(0, 4)) {
    let rel;
    try { rel = await invoke("discogs_get", { path: `/releases/${c.r.id}` }); } catch (e) { lines.push(`r${c.r.id}: foto's niet op te halen.`); continue; }
    let discPhotos = 0, same = null;
    for (const im of (rel.images || []).slice(0, 10)) {
      let b;
      try { b = await createImageBitmap(new Blob([await invoke("discogs_image", { url: im.uri || im.uri150 })])); } catch { continue; }
      try {
        const d = kdDiscOnPhoto(b);
        if (!d) continue; // hoes, achterkant, boekje: niet gebruiken
        discPhotos++;
        const f = kdImageFeatures(b, d.x, d.y, d.rad);
        for (const m of mine) if (kdImageSim(m.f, f) >= KD_SAME) same = m.side;
      } finally {
        b.close();
      }
      if (same) break;
    }
    const verdict = !discPhotos ? "geen cd-foto op Discogs" : same ? `gelijk (${same})` : "niet gelijk";
    if (same) c.hint = (c.hint || "") + "Cd-foto op Discogs gelijk aan je scan. ";
    else if (discPhotos) c.hint = (c.hint || "") + "Cd-foto op Discogs niet gelijk aan je scan. ";
    lines.push(`r${c.r.id}: ${verdict}`);
  }
  return `Cd-foto's op Discogs vergeleken met je scans (hulp, geen hard bewijs): ${lines.join("; ")}.`;
}

/** Concept-inzending voor Discogs als geen enkele uitgave past: alle gelezen velden en de
 *  scans, om zelf op de website in te dienen (de API kan geen releases toevoegen). */
function kdConcept(info, res) {
  const L = [];
  L.push("CONCEPT-INZENDING VOOR DISCOGS (zelf indienen via https://www.discogs.com/release/add)");
  L.push(`Gemaakt door CD-Ripper op ${new Date().toLocaleString("nl-NL")}. Controleer alles met de cd zelf.`, "");
  for (const [field, name] of READ_ROWS) {
    const rows = info.rows.filter((r) => r.field === field);
    if (!rows.length) continue;
    L.push(`${name}:`);
    for (const r of rows) L.push(`  ${r.value}${r.sides && r.sides.length ? `  [${r.sides.join(", ")}; ${r.how === "rip" ? "gelezen tijdens het rippen" : r.how === "scanner" ? "gescand" : r.how}]` : ""}`);
  }
  L.push("", "Scans (bijvoegen als afbeeldingen):");
  const sp = scanProj && scanProj.list.find((d) => d.disc === readShown);
  for (const f of sp ? [sp.play, sp.label, sp.play2, sp.label2].filter(Boolean) : []) L.push(`  ${f}`);
  if (res && res.cands && res.cands.length) {
    L.push("", "Dichtstbijzijnde uitgaven op Discogs (passen niet):");
    for (const c of res.cands.slice(0, 6)) L.push(`  https://www.discogs.com/release/${c.r.id}  ${kdTitle(c.r)}${c.out ? ` – ${c.out}` : ""}`);
  }
  return L.join("\r\n");
}

const kdTitle = (r) => `${(r.artists || []).join(", ")} – ${r.title} (${((r.labels || [])[0] || {}).name || ""} ${((r.labels || [])[0] || {}).catno || ""}, ${r.country || "?"} ${String(r.released || "").slice(0, 4)}) r${r.id}`;

const KD_MARK = { ok: "✓", deels: "½", lijkt: "≈", niet: "–", leeg: "", hoes: "" };
const KD_TIP = { ok: "gelezen in de scan", deels: "alleen het begin gelezen", lijkt: "lijkt op wat de scan las", niet: "niet gelezen in de scan (sluit niets uit)", leeg: "leeg op Discogs", hoes: "staat niet op de cd; kijk op hoes of boekje" };

function renderKd(res) {
  const box = $("discogs-results");
  const o = res.outcome;
  const link = (id) => `<a href="#" data-url="https://www.discogs.com/release/${id}">r${id}</a>`;
  let html = `<ol style="margin:4px 0 6px 18px;padding:0">${res.steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>`;
  html += `<div style="margin:6px 0"><b>${esc(o.text)}</b>`;
  if (o.lines && o.lines.length) html += `<ul style="margin:4px 0 4px 18px;padding:0">${o.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`;
  if (o.ask) html += `<div>${esc(o.ask)}</div>`;
  if (o.empty) html += `<div class="muted">Let op: ${esc(o.empty.join("; "))}.</div>`;
  if (o.hints && o.hints.length) html += `<div style="margin:4px 0"><b>Hulp</b> (telt niet als bewijs):<ul style="margin:2px 0 2px 18px;padding:0">${o.hints.map((h) => `<li>${esc(h)}</li>`).join("")}</ul></div>`;
  if (o.kind === "none") html += `<div style="margin-top:4px"><button id="kd-concept">Concept-inzending opslaan</button> <button id="kd-submit">Discogs: nieuwe release toevoegen</button> <span id="kd-concept-msg" class="muted"></span></div>`;
  if (o.kind === "one") html += `<div style="margin-top:4px"><button id="kd-collect" data-id="${o.release}">Toevoegen aan mijn Discogs-collectie</button> <span id="kd-collect-msg" class="muted"></span></div>`;
  html += `</div>`;
  if (res.cands.length) {
    const cols = res.diffs.slice(0, 6);
    html += `<table><tr><th>Uitgave</th><th>Land / jaar</th><th>Label / cat.nr.</th>${cols.map((k) => `<th>${esc(KD_NAMES[k])}</th>`).join("")}<th>Uitslag</th></tr>`;
    const rows = [...res.remaining, ...res.cands.filter((c) => c.out)];
    for (const c of rows) {
      const r = c.r;
      const tint = kdTint(c, o, cols);
      html += `<tr class="${c.out ? "muted" : tint.cls}"><td>${link(r.id)}</td><td>${esc(r.country || "")} ${esc(String(r.released || "").slice(0, 4))}</td><td>${esc(((r.labels || [])[0] || {}).name || "")} ${esc(((r.labels || [])[0] || {}).catno || "")}</td>`;
      for (const k of cols) {
        const mk = c.marks[k] || { mark: "leeg", values: [] };
        const vals = (mk.values || []).length ? mk.values.slice(0, 3).map(esc).join("<br>") : `<span class="muted">(leeg op Discogs)</span>`;
        html += `<td title="${esc(KD_TIP[mk.mark] || "")}${mk.seen ? `: ${esc(mk.seen)}` : ""}">${KD_MARK[mk.mark] ? `<b>${KD_MARK[mk.mark]}</b> ` : ""}${vals}</td>`;
      }
      html += `<td>${c.out ? esc(c.out) : esc(tint.text)}${c.hint ? `<br><span class="muted">hulp: ${esc(c.hint.trim())}</span>` : ""}</td></tr>`;
    }
    html += `</table><div class="muted" style="margin-top:4px"><span class="kd-green">&nbsp;groen&nbsp;</span> de gekozen uitgave · <span class="kd-yellow">&nbsp;geel&nbsp;</span> past ook, maar Discogs heeft te weinig gegevens om te kiezen · ✓ gelezen in de scan · ½ alleen het begin gelezen · ≈ lijkt erop · – niet gelezen (sluit niets uit)</div>`;
  }
  box.innerHTML = html;
  box.querySelectorAll("a[data-url]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); invoke("open_url", { url: a.dataset.url }); }));
  const cb = $("kd-concept");
  if (cb) cb.onclick = async () => {
    const info = readInfo[readShown];
    try { $("kd-concept-msg").textContent = `Opgeslagen: ${await invoke("concept_save", { dir: info.dir, text: kdConcept(info, res) })}`; }
    catch (e) { $("kd-concept-msg").textContent = String(e); }
  };
  const sb = $("kd-submit");
  if (sb) sb.onclick = () => invoke("open_url", { url: "https://www.discogs.com/release/add" });
  const b = $("kd-collect");
  if (b) b.onclick = async () => {
    b.disabled = true;
    try { $("kd-collect-msg").textContent = `Discogs-collectie: ${await invoke("discogs_collect", { release: Number(b.dataset.id) })}.`; }
    catch (e) { $("kd-collect-msg").textContent = String(e); b.disabled = false; }
  };
}
