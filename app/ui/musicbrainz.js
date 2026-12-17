// CD-Ripper – MusicBrainz na de rip: opzoeken met de disc-ID (en anders de barcode uit het
// subkanaal), de gebruiker laten bevestigen ("Is dit de cd van …?") en de keuze bewaren.
// Bij Ja verschijnt op het scherm Gelezen een kolom MusicBrainz met wat MB over de best
// passende uitgave weet. Zoek op Discogs gebruikt dit NIET (alleen de scans).

/** Per cd van het project: { state, discId, releases, choice: "ja" | "nee" | null, dir }. */
const mbInfo = {};

const MB_AREA = { XE: "Europa", XW: "Wereldwijd", DE: "Duitsland", NL: "Nederland", GB: "Verenigd Koninkrijk", US: "Verenigde Staten", FR: "Frankrijk", AT: "Oostenrijk", JP: "Japan", IT: "Italië", ES: "Spanje", BE: "België", CA: "Canada", AU: "Australië", SE: "Zweden", CH: "Zwitserland", DK: "Denemarken", NO: "Noorwegen", BR: "Brazilië", MX: "Mexico" };
const mbSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mbLen = (ms) => (ms ? `${Math.floor(ms / 60000)}:${String(Math.round(ms / 1000) % 60).padStart(2, "0")}` : "");

function mbDiscogsIds(rels, kind) {
  const ids = [];
  for (const r of rels || []) {
    const url = (r.url && r.url.resource) || "";
    const m = r.type === "discogs" && url.match(new RegExp(`discogs\\.com/(?:[^/]+/)?${kind}/(\\d+)`));
    if (m && !ids.includes(Number(m[1]))) ids.push(Number(m[1]));
  }
  return ids;
}

/** Eén MB-uitgave in een vaste vorm; `discId` kiest het juiste schijfje bij meer-cd-uitgaven. */
function mbRelease(rel, discId) {
  const media = rel.media || [];
  const med = media.find((m) => (m.discs || []).some((d) => d.id === discId)) || media.find((m) => /CD/i.test(m.format || "")) || media[0] || {};
  const tracks = med.tracks || [];
  return {
    id: rel.id,
    url: `https://musicbrainz.org/release/${rel.id}`,
    artist: (rel["artist-credit"] || []).map((c) => (c.name || "") + (c.joinphrase || "")).join("").trim(),
    title: rel.title || "",
    date: rel.date || "",
    country: rel.country || "",
    status: rel.status || "",
    packaging: rel.packaging || "",
    barcode: rel.barcode || "",
    labels: (rel["label-info"] || []).map((l) => ({ name: (l.label && l.label.name) || "", catno: l["catalog-number"] || "" })),
    format: med.format || "",
    position: med.position || 1,
    media: media.length,
    tracks: tracks.map((t) => ({ n: t.position || t.number, title: t.title || (t.recording && t.recording.title) || "", len: t.length || (t.recording && t.recording.length) || 0, isrcs: (t.recording && t.recording.isrcs) || [] })),
    cover: !!(rel["cover-art-archive"] && rel["cover-art-archive"].front),
    // Links naar Discogs die MusicBrainz bij deze uitgave heeft.
    discogs: mbDiscogsIds(rel.relations, "release"),
    discogsMasters: mbDiscogsIds((rel["release-group"] || {}).relations, "master"),
  };
}

/** Zoekt de uitgaven van deze cd op MusicBrainz (max. 1 verzoek per seconde). */
async function mbLookup(discId, mcn, say = () => {}) {
  const inc = "inc=artist-credits+labels+recordings+isrcs";
  let found = [];
  if (discId) {
    say("Zoeken op de disc-ID…");
    let v;
    try {
      v = await invoke("mb_get", { path: `discid/${encodeURIComponent(discId)}?${inc}&cdstubs=no` });
    } catch (e) {
      // Te veel gevraagd in één keer (fout 400): dan zonder tracks/ISRC's.
      if (!/fout 400/.test(String(e))) throw e;
      await mbSleep(1100);
      v = await invoke("mb_get", { path: `discid/${encodeURIComponent(discId)}?inc=artist-credits+labels&cdstubs=no` });
    }
    found = ((v && v.releases) || []).map((r) => mbRelease(r, discId));
  }
  const digits = String(mcn || "").replace(/\D/g, "");
  if (!found.length && digits.length >= 12 && !/^0+$/.test(digits)) {
    say("Niet gevonden op disc-ID; zoeken op de barcode…");
    await mbSleep(1100);
    const s = await invoke("mb_get", { path: `release?query=barcode:${digits}&limit=5` });
    for (const r of ((s && s.releases) || []).slice(0, 5)) {
      await mbSleep(1100);
      const full = await invoke("mb_get", { path: `release/${r.id}?${inc}` });
      if (full && full.id) found.push(mbRelease(full, discId));
    }
  }
  // Discogs-links (uitgave en album) apart ophalen: los van het zoeken, mag mislukken.
  for (const r of found.slice(0, 4)) {
    try {
      say("Links naar Discogs ophalen…");
      await mbSleep(1100);
      const x = await invoke("mb_get", { path: `release/${r.id}?inc=url-rels+release-groups+release-group-level-rels` });
      if (x) { r.discogs = mbDiscogsIds(x.relations, "release"); r.discogsMasters = mbDiscogsIds((x["release-group"] || {}).relations, "master"); }
    } catch (_) { /* zonder links verder */ }
  }
  return found;
}

/** De naam die het vaakst voorkomt (artiest, titel) onder de gevonden uitgaven. */
function mbMainName(rels) {
  const count = new Map();
  for (const r of rels) { const k = `${r.artist}\u0000${r.title}`; count.set(k, (count.get(k) || 0) + 1); }
  const [k] = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  const [artist, title] = k.split("\u0000");
  return { artist, title, names: count.size };
}

function mbSave(k) {
  const m = mbInfo[k];
  if (!m || !m.dir) return;
  const json = JSON.stringify({ disc_id: m.discId, keuze: m.choice, gekozen_op: new Date().toISOString(), uitgaven: m.releases }, null, 2);
  invoke("mb_save", { dir: m.dir, json }).catch((e) => log(`MusicBrainz-gegevens niet bewaard: ${e}`));
}

/** Na de rip van cd `done.disc`: opzoeken, vraag tonen, keuze bewaren. Wacht op het antwoord. */
async function mbAfterRip(done) {
  await mbRun(done.disc, done.mb_disc_id || "", done.result.image_dir, (ripInfo[done.disc] || {}).mcn, "scannen");
}

/** Opzoeken en laten bevestigen voor cd `k`. Bij een fout: opnieuw proberen of verder zonder. */
async function mbRun(k, discId, dir, mcn, next) {
  const m = (mbInfo[k] = { state: "busy", discId, releases: [], choice: null, dir });
  const dlg = $("mb-dialog");
  const set = (html, buttons) => { $("mb-body").innerHTML = html; $("mb-foot").innerHTML = buttons; dlg.classList.remove("hidden"); };
  const ask = (ids) => new Promise((res) => ids.forEach((id) => ($(id).onclick = () => res(id))));
  for (;;) {
    set(`<p>MusicBrainz raadplegen met de disc-ID van de cd…</p><p class="muted mono">${esc(discId || "(geen disc-ID)")}</p><p id="mb-say" class="muted"></p>`, "");
    try {
      m.releases = await mbLookup(discId, mcn, (t) => { const e = $("mb-say"); if (e) e.textContent = t; });
      m.state = m.releases.length ? "done" : "none";
    } catch (e) {
      m.state = "error";
      m.error = String(e.message || e);
    }
    if (m.state === "done") break;
    const why = m.state === "error" ? `MusicBrainz gaf een fout: ${esc(m.error)}` : "MusicBrainz kent deze cd niet (disc-ID en barcode niet gevonden).";
    log(why.replace(/<[^>]+>/g, ""));
    mbSave(k);
    set(`<p>${why}</p><p class="muted">${m.state === "error" ? `De rip is bewaard. Je kunt het nu opnieuw proberen, of later met de knop "MusicBrainz opnieuw" op het scherm Gelezen.` : "De kolom MusicBrainz blijft leeg."}</p>`,
      `${m.state === "error" ? `<button id="mb-retry" class="default">Opnieuw proberen</button>` : ""}<button id="mb-ok"${m.state === "error" ? "" : ` class="default"`}>Verder met ${esc(next)}</button>`);
    const b = await ask(m.state === "error" ? ["mb-retry", "mb-ok"] : ["mb-ok"]);
    if (b === "mb-ok") { dlg.classList.add("hidden"); return; }
  }
  const name = mbMainName(m.releases);
  const cover = m.releases.find((r) => r.cover);
  const n = m.releases.length;
  set(`<div class="row" style="gap:12px;align-items:flex-start">
      ${cover ? `<img id="mb-cover" src="https://coverartarchive.org/release/${cover.id}/front-250" alt="" style="width:160px;height:160px;object-fit:contain;background:#fff;border:1px solid #ccc" onerror="this.remove()">` : ""}
      <div><p style="font-size:15px">Is dit de cd van <b>${esc(name.artist)}</b> met de titel <b>${esc(name.title)}</b>?</p>
      <p class="muted">${n === 1 ? "MusicBrainz vond 1 uitgave met deze disc-ID." : `MusicBrainz vond ${n} uitgaven met deze disc-ID${name.names > 1 ? `, onder ${name.names} verschillende namen` : ""}.`}</p></div></div>`,
    `<button id="mb-yes" class="default">Ja</button><button id="mb-no">Nee</button>`);
  $("mb-yes").focus();
  m.choice = (await ask(["mb-yes", "mb-no"])) === "mb-yes" ? "ja" : "nee";
  dlg.classList.add("hidden");
  log(m.choice === "ja" ? `MusicBrainz bevestigd: ${name.artist} – ${name.title}.` : "MusicBrainz-voorstel afgewezen; de kolom MusicBrainz blijft leeg.");
  mbSave(k);
}

/** Verbinding controleren. Geeft { ok, text }. */
async function mbCheck() {
  try {
    const ms = await invoke("mb_ping");
    return { ok: true, text: `MusicBrainz is bereikbaar (antwoord in ${(ms / 1000).toFixed(1)} s).` };
  } catch (e) {
    return { ok: false, text: `MusicBrainz is niet bereikbaar: ${String(e.message || e)}` };
  }
}

/** Vóór de rip: is MusicBrainz bereikbaar? Zo niet, vragen of er toch geript moet worden. */
async function mbPreflight() {
  status("Verbinding met MusicBrainz controleren…");
  let c = await mbCheck();
  if (c.ok) { log(c.text); return true; }
  const dlg = $("mb-dialog");
  for (;;) {
    $("mb-body").innerHTML = `<p>${esc(c.text)}</p><p class="muted">Je kunt toch rippen; MusicBrainz kun je later opnieuw proberen met de knop "MusicBrainz opnieuw" op het scherm Gelezen.</p>`;
    $("mb-foot").innerHTML = `<button id="mb-recheck" class="default">Opnieuw controleren</button><button id="mb-anyway">Toch rippen</button><button id="mb-stop">Annuleren</button>`;
    dlg.classList.remove("hidden");
    const b = await new Promise((res) => ["mb-recheck", "mb-anyway", "mb-stop"].forEach((id) => ($(id).onclick = () => res(id))));
    if (b === "mb-recheck") {
      $("mb-body").innerHTML = `<p>Opnieuw controleren…</p>`; $("mb-foot").innerHTML = "";
      c = await mbCheck();
      if (c.ok) { dlg.classList.add("hidden"); log(c.text); return true; }
      continue;
    }
    dlg.classList.add("hidden");
    log(b === "mb-anyway" ? `${c.text} Toch geript.` : "Rip geannuleerd: MusicBrainz niet bereikbaar.");
    return b === "mb-anyway";
  }
}

/** Op het scherm Gelezen: MusicBrainz opnieuw voor deze cd, zonder opnieuw te rippen. */
async function mbRetryRead(k) {
  const info = readInfo[k];
  const ripDir = info && info.dir ? info.dir.replace(/[\\/]Scans$/i, "") : "";
  let saved = null;
  if (mbInfo[k] && mbInfo[k].discId) saved = { disc_id: mbInfo[k].discId };
  else if (ripDir) { const t = await invoke("mb_load", { dir: ripDir }).catch(() => null); if (t) try { saved = JSON.parse(t); } catch (_) {} }
  const mcn = (info && info.rows.find((r) => r.field === "barcode" && r.how === "rip") || {}).value;
  if (!saved || !saved.disc_id) {
    if (!mcn) { log("MusicBrainz opnieuw: de disc-ID van deze rip is niet bewaard (rip van vóór 0.10.4) en er is geen barcode."); alertRead("De disc-ID van deze rip is niet bewaard (rip van vóór versie 0.10.4) en de cd gaf geen barcode. Rip de cd opnieuw om MusicBrainz te gebruiken."); return; }
  }
  await mbRun(k, (saved && saved.disc_id) || "", ripDir, mcn, "het scherm Gelezen");
  renderRead(k);
}
function alertRead(text) {
  $("mb-body").innerHTML = `<p>${esc(text)}</p>`;
  $("mb-foot").innerHTML = `<button id="mb-ok" class="default">OK</button>`;
  $("mb-dialog").classList.remove("hidden");
  $("mb-ok").onclick = () => $("mb-dialog").classList.add("hidden");
}

// --- Kolom MusicBrainz op het scherm Gelezen ---

const mbBare = (n) => String(n || "").toLowerCase().replace(/\s+(records|recordings|music|label|ltd)$/, "");
const mbKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Kiest de MB-uitgave die het meest overeenkomt met wat van de cd zelf gelezen is (scan en rip). */
function mbBest(m, info) {
  const own = (f) => info.rows.filter((r) => r.field === f && (r.how === "scanner" || r.how === "rip")).map((r) => r.value);
  const catnos = own("catno").map(mbKey), barcodes = own("barcode").map((v) => v.replace(/\D/g, "").replace(/^0/, ""));
  // Labelnamen: ook uit de vrije tekst (copyright, logo's), want daar staat het label vaak.
  const allText = info.rows.filter((r) => r.how === "scanner" || r.how === "rip").map((r) => r.value).join(" | ").toLowerCase();
  const labels = own("label").map((v) => v.toLowerCase());
  const made = own("made_in").join(" ").toUpperCase();
  const scored = m.releases.map((r) => {
    let pts = 0;
    const why = [];
    if (r.barcode && barcodes.includes(r.barcode.replace(/^0/, ""))) { pts += 3; why.push("barcode"); }
    if (r.labels.some((l) => l.catno && catnos.some((c) => c && (c === mbKey(l.catno) || dgSim(c, l.catno) >= 0.85)))) { pts += 2; why.push("catalogusnummer"); }
    const labHit = r.labels.some((l) => l.name && (labels.some((x) => x.includes(mbBare(l.name)) || l.name.toLowerCase().includes(x)) || allText.includes(mbBare(l.name))));
    if (labHit) { pts += 2; why.push("label"); }
    const eu = /AUSTRIA|GERMANY|HOLLAND|NETHERLANDS|\bUK\b|ENGLAND|FRANCE|ITALY|SPAIN|BELGIUM|SWEDEN|E\.?U\b/;
    if (r.country && made && ((DG_MADE_IN_REV[r.country] && made.includes(DG_MADE_IN_REV[r.country])) || (r.country === "XE" && eu.test(made)))) { pts += 1; why.push("land"); }
    return { r, pts, why };
  }).sort((a, b) => b.pts - a.pts);
  const top = scored[0];
  const tied = scored.filter((s) => s.pts === top.pts).length;
  return { ...top, tied, total: scored.length };
}
const DG_MADE_IN_REV = { DE: "GERMANY", NL: "HOLLAND", GB: "UK", US: "USA", FR: "FRANCE", AT: "AUSTRIA", JP: "JAPAN", IT: "ITALY", ES: "SPAIN", BE: "BELGIUM", CA: "CANADA", AU: "AUSTRALIA", SE: "SWEDEN" };

/** Per veld van de tabel: wat MusicBrainz zegt (lijst regels) en wat andere MB-uitgaven anders zeggen. */
function mbFields(rel, all) {
  const f = {};
  const area = (c) => (c ? `${MB_AREA[c] || c} (${c})` : "");
  f.artist = [rel.artist];
  f.title = [rel.title];
  f.label = [...new Set(rel.labels.map((l) => l.name).filter(Boolean))];
  f.catno = [...new Set(rel.labels.map((l) => l.catno).filter(Boolean))];
  f.barcode = rel.barcode ? [rel.barcode] : [];
  f.market = rel.country ? [`uitgegeven in ${area(rel.country)}`] : [];
  f.year = rel.date ? [`uitgavedatum ${rel.date}`] : [];
  f.format = [[rel.format, rel.packaging && rel.packaging !== "None" ? rel.packaging : "", rel.media > 1 ? `cd ${rel.position} van ${rel.media}` : "", rel.status].filter(Boolean).join(", ")].filter(Boolean);
  f.tracks = rel.tracks.map((t) => `${t.n}. ${t.title}${t.len ? ` (${mbLen(t.len)})` : ""}`);
  f.isrc = rel.tracks.flatMap((t) => t.isrcs.map((i) => `${t.n}. ${i}`));
  f.disc_id = [];
  // Dubbelingen / onduidelijkheden: andere MB-uitgaven met dezelfde disc-ID die iets anders zeggen.
  const others = all.filter((o) => o.id !== rel.id);
  const diff = {};
  const cmp = (field, get) => {
    const mine = get(rel).join(" | ");
    const alt = [...new Set(others.map((o) => get(o).join(" | ")).filter((v) => v && v !== mine))];
    if (alt.length) diff[field] = alt;
  };
  cmp("label", (r) => [...new Set(r.labels.map((l) => l.name).filter(Boolean))]);
  cmp("catno", (r) => [...new Set(r.labels.map((l) => l.catno).filter(Boolean))]);
  cmp("barcode", (r) => (r.barcode ? [r.barcode] : []));
  cmp("market", (r) => (r.country ? [area(r.country)] : []));
  cmp("year", (r) => (r.date ? [r.date] : []));
  cmp("title", (r) => [r.title]);
  cmp("artist", (r) => [r.artist]);
  return { f, diff };
}

/** Wat de kolom MusicBrainz voor cd `k` laat zien, of null als die leeg blijft. */
function mbColumn(k, info) {
  const m = mbInfo[k];
  if (!m || m.choice !== "ja" || !m.releases.length) return null;
  const best = mbBest(m, info);
  const { f, diff } = mbFields(best.r, m.releases);
  f.disc_id = [`MusicBrainz ${m.discId}`];
  // Waar MB iets anders zegt dan de cd zelf (scan of rip).
  const conflict = {};
  const note = {};
  const own = (fld) => info.rows.filter((r) => r.field === fld && (r.how === "scanner" || r.how === "rip")).map((r) => r.value);
  const allText = info.rows.filter((r) => r.how === "scanner" || r.how === "rip").map((r) => r.value).join(" | ");
  const digits = allText.replace(/\D/g, "");
  for (const fld of ["catno", "barcode"]) {
    const o = own(fld), v = f[fld] || [];
    if (o.length && v.length && !o.some((a) => v.some((b) => dgSim(a, b) >= 0.85))) conflict[fld] = `wijkt af van wat op de cd staat (${o.join(", ")})`;
  }
  // Label: staat de MB-labelnaam ergens op de cd? Alleen te beoordelen als de cd een label of LC liet zien.
  const relLabels = best.r.labels.map((l) => l.name).filter(Boolean);
  // Ook afgeleide labels tellen ("Epic" uit EPC… of LC 0199): anders zegt de app "staat niet op de cd" terwijl hij het zelf afleidde.
  const labelText = info.rows.filter((r) => r.field === "label").map((r) => r.value).join(" | ") + " | " + allText;
  if ((own("label").length || own("label_code").length) && relLabels.length && !relLabels.some((n) => labelText.toLowerCase().includes(mbBare(n))))
    conflict.label = `staat niet op de cd${own("label").length ? ` (de cd zegt: ${own("label").join(", ")})` : ""}`;
  // Land: "Made in …" of de afgeleide markt tegen het uitgavegebied van MB.
  const made = info.rows.filter((r) => r.field === "made_in" || r.field === "market").map((r) => r.value.toUpperCase()).join(" ");
  if (made && best.r.country && best.r.country !== "XW") {
    const ok = best.r.country === "XE"
      ? /AUSTRIA|GERMANY|HOLLAND|NETHERLANDS|\bUK\b|U\.K|ENGLAND|FRANCE|ITALY|SPAIN|BELGIUM|SWEDEN|EUROP|DUITSLAND|OOSTENRIJK|NEDERLAND|VERENIGD KONINKRIJK|FRANKRIJK/.test(made)
      : made.includes(DG_MADE_IN_REV[best.r.country] || "#") || made.includes((MB_AREA[best.r.country] || "#").toUpperCase()) || (best.r.country === "GB" && /U\.K|ENGLAND/.test(made));
    // Binnen Europa is het verschil vaak alleen het land van de MB-invoer (FR, NL, DE voor één
    // Europese persing): dan geen rood, wel een opmerking.
    const euCodes = ["XE", "DE", "NL", "GB", "FR", "AT", "IT", "ES", "BE", "SE", "CH", "DK", "NO", "IE", "PT"];
    const cdEurope = /AUSTRIA|GERMANY|HOLLAND|NETHERLANDS|\bUK\b|U\.K|ENGLAND|FRANCE|ITALY|SPAIN|BELGIUM|SWEDEN|EUROP|DUITSLAND|OOSTENRIJK|NEDERLAND|VERENIGD KONINKRIJK|FRANKRIJK/.test(made);
    if (!ok && cdEurope && euCodes.includes(best.r.country)) note.market = "de cd wijst op een ander Europees land; vaak is het dezelfde Europese persing";
    else if (!ok) conflict.market = "wijkt af van het land op de cd";
  }
  let head = `MusicBrainz: <a class="link" data-mb="${esc(best.r.url)}">${esc(best.r.artist)} – ${esc(best.r.title)}</a>`;
  const bad = Object.keys(conflict).filter((k) => ["label", "catno", "barcode", "market"].includes(k));
  if (bad.length) head += ` <span class="err">– let op: ${bad.map((k) => ({ label: "label", catno: "catalogusnummer", barcode: "barcode", market: "land" })[k]).join(", ")} van deze MusicBrainz-uitgave ${bad.length > 1 ? "kloppen" : "klopt"} niet met de cd. Mogelijk kent MusicBrainz alleen een andere uitgave met dezelfde disc-ID.</span>`;
  if (best.total > 1) {
    head += best.why.length ? ` – gekozen uit ${best.total} uitgaven op ${best.why.join(", ")}` : ` – gekozen uit ${best.total} uitgaven, maar niets van de scans past bij een ervan`;
    if (best.tied > 1) head += `. <span class="err">${best.tied} uitgaven passen even goed; welke het is, is onduidelijk.</span>`;
  }
  return { f, diff, conflict, note, head };
}

$("btn-mb-check").onclick = async () => {
  const b = $("btn-mb-check");
  b.disabled = true;
  status("Verbinding met MusicBrainz controleren…");
  const c = await mbCheck();
  status(c.text);
  log(c.text);
  b.disabled = false;
};
$("read-mb").onclick = () => readShown && mbRetryRead(readShown);

document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("[data-mb]");
  if (a) invoke("open_url", { url: a.dataset.mb });
});
