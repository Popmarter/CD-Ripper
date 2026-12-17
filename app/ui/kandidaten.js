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
const kdMatrixCode = (v) => String(v || "").replace(/\[[^\]]*\]/g, " ").replace(/\s*\b(MASTERED|MANUFACTURED|MADE|PRESSED)\b.*$/i, "").trim();

const KD_ROLES = /pressed by|manufactured by|made by|glass mastered at|mastered at|lacquer cut at|printed by/i;

/** Alle vergelijkbare kenmerken van één uitgave: naam → lijst waarden. */
function kdFeatures(r) {
  const ids = r.identifiers || [];
  const of = (re) => ids.filter((i) => re.test(i.type || "")).map((i) => String(i.value || "").trim()).filter(Boolean);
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

/** Wat de scans en de rip gaven, als één verzameling teksten. */
function kdPool(info) {
  return info.rows.filter((r) => r.how === "scanner" || r.how === "rip").map((r) => r.value);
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

/**
 * De hele zoektocht met de lokale data. Geeft { steps, cands, diffs, remaining, outcome }.
 */
async function kdIdentify(info, progress) {
  const steps = [];
  const pool = kdPool(info);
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
  // Hard bewijs 1: de barcode uit de rip.
  if (ripBarcode) {
    const d = ripBarcode.replace(/\D/g, "").replace(/^0+/, "");
    for (const c of cands) if (c.f.barcode.length && !c.f.barcode.some((b) => b.replace(/^0+/, "") === d)) c.out = "andere barcode dan de rip gaf";
  }
  // Hard bewijs 2: de matrix. Las de scan een matrix die bij een kandidaat (bijna) exact past,
  // dan vallen kandidaten af waarvan de matrix duidelijk anders is.
  if (diffs.includes("matrix")) {
    const sims = cands.filter((c) => c.f.matrix.length).map((c) => c.marks.matrix.sim);
    const top = Math.max(0, ...sims);
    const anyPartial = cands.some((c) => c.marks.matrix && c.marks.matrix.mark === "deels");
    for (const c of cands) {
      if (c.out || !c.f.matrix.length) continue;
      const s = c.marks.matrix.sim;
      if (top >= 0.95 && s < top - 0.04) c.out = `matrix past niet (gelezen: ${c.marks.matrix.seen || "?"})`;
      else if ((top >= 0.85 || anyPartial) && s < 0.6 && c.marks.matrix.mark !== "deels") c.out = "matrix past niet bij wat de scan las";
    }
  }
  const remaining = cands.filter((c) => !c.out).sort((a, b) => b.pts - a.pts);
  const outN = cands.length - remaining.length;
  steps.push(`Gecontroleerd in de scans: ${outN ? `${outN} vallen af (hard bewijs), ` : ""}${remaining.length} ${remaining.length === 1 ? "blijft" : "blijven"} over.`);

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
  return { steps, cands, diffs, remaining, outcome };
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
  if (o.kind === "one") html += `<div style="margin-top:4px"><button id="kd-collect" data-id="${o.release}">Toevoegen aan mijn Discogs-collectie</button> <span id="kd-collect-msg" class="muted"></span></div>`;
  html += `</div>`;
  if (res.cands.length) {
    const cols = res.diffs.slice(0, 6);
    html += `<table><tr><th>Uitgave</th><th>Land / jaar</th><th>Label / cat.nr.</th>${cols.map((k) => `<th>${esc(KD_NAMES[k])}</th>`).join("")}<th>Uitslag</th></tr>`;
    const rows = [...res.remaining, ...res.cands.filter((c) => c.out)];
    for (const c of rows) {
      const r = c.r;
      html += `<tr${c.out ? ' class="muted"' : ""}><td>${link(r.id)}</td><td>${esc(r.country || "")} ${esc(String(r.released || "").slice(0, 4))}</td><td>${esc(((r.labels || [])[0] || {}).name || "")} ${esc(((r.labels || [])[0] || {}).catno || "")}</td>`;
      for (const k of cols) {
        const mk = c.marks[k] || { mark: "leeg", values: [] };
        const vals = (mk.values || []).length ? mk.values.slice(0, 3).map(esc).join("<br>") : `<span class="muted">(leeg op Discogs)</span>`;
        html += `<td title="${esc(KD_TIP[mk.mark] || "")}${mk.seen ? `: ${esc(mk.seen)}` : ""}">${KD_MARK[mk.mark] ? `<b>${KD_MARK[mk.mark]}</b> ` : ""}${vals}</td>`;
      }
      html += `<td>${c.out ? esc(c.out) : "past"}</td></tr>`;
    }
    html += `</table><div class="muted" style="margin-top:4px">✓ gelezen in de scan · ½ alleen het begin gelezen · ≈ lijkt erop · – niet gelezen (sluit niets uit)</div>`;
  }
  box.innerHTML = html;
  box.querySelectorAll("a[data-url]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); invoke("open_url", { url: a.dataset.url }); }));
  const b = $("kd-collect");
  if (b) b.onclick = async () => {
    b.disabled = true;
    try { $("kd-collect-msg").textContent = `Discogs-collectie: ${await invoke("discogs_collect", { release: Number(b.dataset.id) })}.`; }
    catch (e) { $("kd-collect-msg").textContent = String(e); b.disabled = false; }
  };
}
