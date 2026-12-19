// Analyse: eerst alle bekende feiten (rip + MusicBrainz, en de scan), daarna stap voor stap naar
// de juiste uitgave in de lokale Discogs-data. Alleen gemeten of bevestigde gegevens sluiten
// uit; de rest helpt alleen kiezen. Elke stap toont hoeveel kandidaten er over zijn.

let anCur = null; // { k, info, facts, res, answers }

const AN_FIELD = Object.fromEntries([...READ_ROWS, ...PRESS_ROWS]);
const AN_SCAN_FIELDS = ["matrix", "mastering_sid", "mould_sid", "plant", "engraved", "clamp", "catno", "label_code", "barcode", "label", "artist", "title", "rights", "made_in", "print_code", "price_code"];
const AN_DIFF_FIELD = { matrix: "matrix", mastering: "mastering_sid", mould: "mould_sid" };

const anDigits = (v) => String(v || "").replace(/\D/g, "").replace(/^0+/, "");
const anSecs = (s) => { const p = String(s || "").trim().split(":").map(Number); if (p.length < 2 || p.some((x) => !isFinite(x))) return null; return p.reduce((a, x) => a * 60 + x, 0); };
const anMmss = (s) => { const t = Math.round(s); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const anLev = (a, b) => { const m = a.length, n = b.length, d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]); for (let j = 1; j <= n; j++) d[0][j] = j; for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[m][n]; };

/** Hoe een rij bevestigd is, in woorden. */
function anConfirmed(r) {
  if (r.how === "rip") return "ja (gemeten tijdens het rippen)";
  if (r.check !== "ja") return "nee";
  const via = (r.via || []).map((v) => (v === "v4" ? "v4 las hetzelfde" : v === "tweede scan" ? "tweede scan las hetzelfde" : v));
  return `ja (${via.length ? via.join(", ") : "bevestigd"})`;
}

/** Waarvoor een gegeven gebruikt wordt: uitsluiten (feit) of alleen helpen kiezen. */
function anUse(r, ripBar) {
  const ok = r.check === "ja";
  if (r.how === "rip") {
    if (r.field === "barcode") return "sluit uit";
    if (r.field === "isrc") return "sluit uit (als Discogs minstens 2 andere ISRC's noemt)";
    return "alleen informatie";
  }
  if (r.how === "inlay") {
    if (r.field === "barcode" && ok && (r.via || []).includes("v4") && !ripBar) return "sluit uit";
    if (r.field === "barcode" || r.field === "catno") return "sleutel om te zoeken, helpt kiezen";
    return "helpt kiezen";
  }
  if (r.field === "matrix") return ok ? "sluit uit" : "helpt kiezen (wordt gemeten)";
  if (r.field === "mastering_sid" || r.field === "mould_sid") return "helpt kiezen (wordt gemeten)";
  if (r.field === "catno") return ok && r.sides.some((s) => /^labelkant/.test(s)) ? "sluit uit, en sleutel om te zoeken" : "sleutel om te zoeken, helpt kiezen";
  return "helpt kiezen";
}

/** De feitentabellen: rip + MusicBrainz, en de scan (cd en inlay). */
function anFacts(info, k) {
  const rip = [], scan = [];
  const ri = ripInfo[k];
  const ripBar = anDigits((info.rows.find((r) => r.field === "barcode" && r.how === "rip") || {}).value);
  if (ri && ri.tracks && ri.tracks.length) {
    const secs = ri.tracks.map((t) => t.sectors / 75);
    rip.push({ item: "TOC (inhoudsopgave)", value: `${secs.length} tracks, ${anMmss(secs.reduce((a, b) => a + b, 0))}: ${secs.map(anMmss).join(", ")}`, conf: "ja (gemeten tijdens het rippen)", use: "sluit uit (aantal tracks); de tijden helpen alleen kiezen (Discogs heeft vaak de hoestijden)" });
  }
  for (const r of info.rows.filter((x) => x.how === "rip" && ["barcode", "isrc", "disc_id"].includes(x.field))) rip.push({ item: AN_FIELD[r.field] || r.field, value: r.value, conf: anConfirmed(r), use: anUse(r, ripBar) });
  if (ri && !ripBar) rip.push({ item: "Barcode (MCN)", value: "niet op de cd (de cd gaf geen barcode)", conf: "–", use: "–" });
  const m = typeof mbInfo === "object" ? mbInfo[k] : null;
  if (m && m.discId) rip.push({ item: "MusicBrainz disc-ID", value: m.discId, conf: "ja (berekend uit de TOC)", use: "sleutel om het album te vinden" });
  if (m && m.choice === "ja" && m.releases.length) {
    const rel = mbBest(m, info).r;
    const claim = rel.exact ? "disc-ID precies gelijk (feit); de gegevens zijn wat MusicBrainz zegt" : "bijna-gelijke TOC of barcode (bewering)";
    rip.push({ item: "MusicBrainz-uitgave", value: `${rel.artist} – ${rel.title}`, conf: claim, use: "sleutel om het album te vinden" });
    const labs = rel.labels.map((l) => [l.name, l.catno].filter(Boolean).join(" ")).filter(Boolean).join(" / ");
    if (labs) rip.push({ item: "MusicBrainz: label / catalogusnummer", value: labs, conf: "bewering van MusicBrainz", use: "sleutel om te zoeken, helpt kiezen" });
    if (rel.barcode) rip.push({ item: "MusicBrainz: barcode", value: rel.barcode, conf: "bewering van MusicBrainz", use: "sleutel om te zoeken" });
    if (rel.country || rel.date) rip.push({ item: "MusicBrainz: land / datum", value: [rel.country, rel.date].filter(Boolean).join(" · "), conf: "bewering van MusicBrainz", use: "alleen informatie" });
    const dl = [...rel.discogs.map((x) => `r${x}`), ...rel.discogsMasters.map((x) => `master ${x}`)];
    rip.push({ item: "MusicBrainz: Discogs-link", value: dl.length ? dl.join(", ") : "geen", conf: dl.length ? "bewering van MusicBrainz" : "–", use: dl.length ? "sleutel om het album te vinden" : "–" });
  } else if (m && m.choice === "nee") rip.push({ item: "MusicBrainz", value: "je koos Nee na de rip", conf: "–", use: "niet gebruikt" });
  for (const f of AN_SCAN_FIELDS) {
    for (const r of info.rows.filter((x) => x.field === f && (x.how === "scanner" || x.how === "inlay"))) {
      scan.push({ item: AN_FIELD[f] || f, value: r.value, where: r.how === "inlay" ? "inlay" : r.sides.join(", "), conf: anConfirmed(r), use: anUse(r, ripBar) });
    }
  }
  return { rip, scan };
}

/** Het land in een tekst als "MADE IN GERMANY BY PMDC" of "Made By – PMDC, France" (of null). */
function anCountry(t) {
  const s = String(t || "").toUpperCase();
  const map = [[/W\.?\s?GERMANY|GERMANY|DEUTSCHLAND/, "GERMANY"], [/FRANCE/, "FRANCE"], [/\bU\.?K\.?(?=\W|$)|ENGLAND|GREAT BRITAIN|UNITED KINGDOM/, "UK"], [/HOLLAND|NETHERLANDS/, "HOLLAND"],
    [/AUSTRIA/, "AUSTRIA"], [/\bU\.?S\.?A\.?(?=\W|$)|UNITED STATES/, "USA"], [/JAPAN/, "JAPAN"], [/ITALY/, "ITALY"], [/SPAIN/, "SPAIN"], [/SWEDEN/, "SWEDEN"], [/BELGIUM/, "BELGIUM"], [/CANADA/, "CANADA"], [/AUSTRALIA/, "AUSTRALIA"]];
  const hits = map.filter(([re]) => re.test(s)).map(([, n]) => n);
  return hits.length === 1 ? hits[0] : null;
}

/** De tracklijst van een Discogs-uitgave tegen de TOC: "past", "past niet" (met reden) of "onbekend". */
function anToc(rel, ripSecs) {
  // De cd is leidend. Het aantal audiotracks is een feit; de tijden op Discogs komen meestal
  // van de hoes (Discogs-richtlijn 12.6: gedrukte tijden gaan voor) en mogen afwijken, dus die
  // helpen alleen kiezen. Video- en datatracks (enhanced cd) staan niet in de audio-TOC.
  const tl = (rel.tracklist || []).filter((t) => String(t[0] || "").trim() && !/\b(video|cd-?rom|multimedia|enhanced|data track|screensaver|interactive)\b/i.test(String(t[1] || "")));
  if (!tl.length || !ripSecs) return { v: "onbekend" };
  const groups = new Map();
  for (const t of tl) {
    const pos = String(t[0]).trim();
    const mm = pos.match(/^(?:CD|DISC|DISK)?\s*(\d+)\s*[-.]\s*(\d+)[a-z]?$/i);
    const g = mm ? mm[1] : "1";
    // Deeltracks (7a, 7b of 7.1, 7.2 bij één cd) zijn samen één track op de cd.
    const key = mm ? mm[2] : (pos.match(/^(\d+)[a-z]$/i) || [])[1] || pos;
    if (!groups.has(g)) groups.set(g, new Map());
    const m = groups.get(g);
    m.set(key, m.has(key) ? (m.get(key) != null && anSecs(t[2]) != null ? m.get(key) + anSecs(t[2]) : null) : anSecs(t[2]));
  }
  const n = ripSecs.length;
  const counts = [];
  for (const m of groups.values()) {
    const durs = [...m.values()];
    counts.push(durs.length);
    if (durs.length !== n) continue;
    if (!durs.every((d) => d != null)) return { v: "past", times: "geen tijden op Discogs" };
    // De stilte tussen de nummers telt op de cd mee: eerst de vaste afwijking (het middelste
    // verschil) eraf, dan per track ±5 s.
    const diff = durs.map((d, i) => ripSecs[i] - d).sort((x, y) => x - y);
    const bias = diff[diff.length >> 1];
    const off = durs.filter((d, i) => Math.abs(ripSecs[i] - d - bias) > 5).length;
    if (off === 0) return { v: "past", sure: true, times: "tijden kloppen" };
    return { v: "past", times: `tijden op Discogs wijken af bij ${off} van de ${n} tracks (hoestijden?)` };
  }
  return { v: "past niet", why: `tracklijst past niet bij de cd: ${counts.join(" + ")} track${counts.length === 1 && counts[0] === 1 ? "" : "s"} op Discogs tegen ${n} op de cd` };
}

/** Verpakking: wat jij opgeeft is een feit; Discogs noemt het soms in het formaat of de Notes. */
const AN_PACKS = [["jewel", "Jewel case (gewoon doosje)"], ["slim", "Slim jewel case"], ["digipak", "Digipak"], ["card", "Kartonnen hoesje"], ["longbox", "Longbox"], ["box", "Box"], ["", "Weet niet"]];
const AN_PACK_RE = {
  jewel: /\bjewel\s?-?case\b/i,
  slim: /\bslim\s?-?(jewel|line|case)\b|\bslimline\b/i,
  digipak: /\bdigi-?pac?k\b|\bdigisleeve\b/i,
  card: /\bcard(board)?\s?(sleeve|wallet|case|cover)\b|\bpaper\s?sleeve\b|\bmini-?lp\b|\bgatefold\s?(card|sleeve)\b/i,
  longbox: /\blong\s?-?box\b/i,
  box: /\bbox\s?set\b/i,
};
/** Welke verpakkingen Discogs bij een uitgave noemt (formaatnaam, -tekst, beschrijvingen, Notes). */
function anPacksOf(rel) {
  const f = (rel.formats || []).map((x) => [x.name, x.text, ...(x.descriptions || [])].join(" ")).join(" ");
  const t = `${f} ${rel.notes || ""}`;
  const out = Object.keys(AN_PACK_RE).filter((k) => AN_PACK_RE[k].test(t));
  if ((rel.formats || []).some((x) => /^box set$/i.test(x.name || ""))) out.push("box");
  return [...new Set(out)];
}
/** Hint uit de maat van de inlay: ongeveer 151 × 118 mm past bij een jewel case. */
function anInlayHint(k) {
  const d = typeof scanProj === "object" && scanProj && scanProj.list.find((x) => x.disc === k);
  const fi = d && d.info && d.info.inlay;
  if (!fi || !fi.w || !fi.dpi) return "";
  const a = (fi.w / fi.dpi) * 25.4, b = (fi.h / fi.dpi) * 25.4, L = Math.max(a, b), S = Math.min(a, b);
  return Math.abs(L - 151) <= 8 && Math.abs(S - 118) <= 8 ? `de inlay is ${Math.round(L)} × ${Math.round(S)} mm: past bij een jewel case (aanwijzing)` : "";
}

/** De hele Analyse. `say(t)`: voortgang. Geeft { steps, cands, remaining, diffs, outcome }. */
async function anRun(info, k, say, answers = {}, pack = "") {
  const steps = [];
  const ripBar = anDigits((info.rows.find((r) => r.field === "barcode" && r.how === "rip") || {}).value);
  const m = typeof mbInfo === "object" ? mbInfo[k] : null;
  const mbRel = m && m.choice === "ja" && m.releases.length ? mbBest(m, info).r : null;
  const ri = ripInfo[k];
  const ripSecs = ri && ri.tracks && ri.tracks.length ? ri.tracks.map((t) => t.sectors / 75) : null;
  const sureRows = (f, how) => info.rows.filter((r) => r.field === f && r.how === how && r.check === "ja");

  // 1. Album vinden: de sterkste sleutel die iets oplevert.
  say("Stap 1: album zoeken in de Discogs-data…");
  const tries = [];
  if (mbRel && (mbRel.discogs.length || mbRel.discogsMasters.length)) tries.push({ why: "de Discogs-link van MusicBrainz", keys: [...mbRel.discogs.map((x) => `r:${x}`), ...mbRel.discogsMasters.map((x) => `m:${x}`)] });
  if (ripBar) tries.push({ why: "de barcode uit de rip", keys: [`b:${ripBar}`] });
  const inlBar = sureRows("barcode", "inlay").map((r) => anDigits(r.value));
  if (inlBar.length) tries.push({ why: "de bevestigde barcode van de inlay", keys: inlBar.map((b) => `b:${b}`) });
  const catSure = sureRows("catno", "scanner").map((r) => r.value);
  if (catSure.length) tries.push({ why: "het bevestigde catalogusnummer", keys: catSure.map((c) => `c:${c}`) });
  if (mbRel && mbRel.barcode) tries.push({ why: "de barcode van MusicBrainz", keys: [`b:${anDigits(mbRel.barcode)}`] });
  if (mbRel) { const c = mbRel.labels.map((l) => l.catno).filter(Boolean); if (c.length) tries.push({ why: "het catalogusnummer van MusicBrainz", keys: c.map((x) => `c:${x}`) }); }
  const catAny = info.rows.filter((r) => r.field === "catno" && (r.how === "scanner" || r.how === "inlay") && r.check !== "ja").map((r) => r.value);
  if (catAny.length) tries.push({ why: "een gelezen catalogusnummer (onbevestigd; alleen om mee te zoeken)", keys: catAny.map((c) => `c:${c}`) });
  let found = [], used = null;
  for (const t of tries) {
    const r = await invoke("dump_lookup", { keys: t.keys, max: 300 });
    if (r.length) { found = r; used = t; break; }
  }
  if (!found.length) {
    steps.push({ title: "1. Album vinden", text: tries.length ? `Geen uitgave gevonden met ${tries.map((t) => t.why).join(", ")}.` : "Er is geen sleutel om mee te zoeken: geen MusicBrainz-link, barcode of catalogusnummer. (Zoeken op artiest en titel kan de lokale Discogs-data niet.)", n: 0 });
    return { steps, cands: [], remaining: [], diffs: [], outcome: { kind: "none", text: "Geen enkele uitgave op Discogs gevonden met deze gegevens." } };
  }
  const masters = [...new Set(found.map((r) => r.master_id).filter(Boolean))].slice(0, 3);
  steps.push({ title: "1. Album vinden", text: `Gevonden via ${used.why}: ${found.length} uitgave${found.length === 1 ? "" : "n"}${masters.length ? `; album (master) ${masters.join(", ")}` : " (geen master op Discogs)"}.`, n: found.length });

  // 2. Kandidaten: alle cd-versies van het album, plus wat de sleutel buiten het album vond.
  say("Stap 2: alle cd-versies van het album verzamelen…");
  if (masters.length) {
    const more = await invoke("dump_lookup", { keys: masters.map((x) => `m:${x}`), max: 400 });
    for (const r of more) if (!found.some((x) => x.id === r.id)) found.push(r);
  }
  const cands = found.map((r) => ({ r, f: kdFeatures(r), marks: {}, out: null, pts: 0, hint: "" }));
  steps.push({ title: "2. Kandidaten verzamelen", text: `${cands.length} cd-uitgave${cands.length === 1 ? "" : "n"} (alle cd-versies van het album, plus uitgaven met dezelfde sleutel buiten het album).`, n: cands.length });

  // 3. Uitsluiten met feiten, regel voor regel.
  say("Stap 3: uitsluiten met feiten…");
  const live = () => cands.filter((c) => !c.out);
  const sub = [];
  const rule = (name, fn, safe = false) => {
    const before = live();
    const hits = before.map((c) => [c, fn(c)]).filter(([, w]) => w);
    if (safe && hits.length && hits.length === before.length) { sub.push(`${name}: zou alle ${before.length} laten afvallen; niet toegepast (de Discogs-gegevens zijn hier niet betrouwbaar genoeg)`); return; }
    for (const [c, w] of hits) c.out = w;
    sub.push(`${name}: ${hits.length ? `${hits.length} ${hits.length === 1 ? "valt" : "vallen"} af` : "niemand valt af"}, ${live().length} over`);
  };
  if (ripSecs) rule("Aantal tracks (TOC) tegen de tracklijst", (c) => {
    const t = anToc(c.r, ripSecs);
    if (t.v === "past" && t.sure) c.pts += 1;
    if (t.times && !t.sure) c.hint += `${t.times}. `;
    return t.v === "past niet" ? t.why : null;
  }, true);
  else sub.push("TOC tegen de tracklijst: geen rip, dus geen TOC");
  if (ripBar) rule("Barcode uit de rip", (c) => (c.f.barcode.length && !c.f.barcode.some((b) => anDigits(b) === ripBar) ? `andere barcode dan de rip gaf (${ripBar})` : null));
  if (pack) {
    const name = (AN_PACKS.find(([v]) => v === pack) || [])[1] || pack;
    rule(`Verpakking (opgegeven: ${name})`, (c) => {
      // In een longbox of box zit vaak een jewel case: dat woord telt dan niet tegen.
      const ps = anPacksOf(c.r).filter((x) => !(x === "jewel" && (pack === "longbox" || pack === "box")));
      return ps.length && !ps.includes(pack) ? `Discogs noemt een andere verpakking (${ps.map((x) => (AN_PACKS.find(([v]) => v === x) || [])[1]).join(", ")})` : null;
    }, true);
  }
  const ripIsrc = info.rows.filter((r) => r.field === "isrc" && r.how === "rip").map((r) => String(r.value).replace(/^\d+\.\s*/, "").replace(/-/g, "").toUpperCase());
  if (ripIsrc.length) rule("ISRC's uit de rip", (c) => (c.f.isrc.length >= 2 && !c.f.isrc.some((x) => ripIsrc.includes(x)) ? "andere ISRC's dan de rip gaf" : null));
  const labCat = info.rows.filter((r) => r.field === "catno" && r.how === "scanner" && r.check === "ja" && r.sides.some((x) => /^labelkant/.test(x)));
  if (labCat.length) rule("Bevestigd catalogusnummer (label)", (c) => (c.f.catno.length && !c.f.catno.some((x) => labCat.some((v) => anLev(kdNorm(x), kdNorm(v.value)) <= 1)) ? `ander catalogusnummer dan op het label (bevestigd: ${labCat[0].value})` : null));
  const poolSure = kdPool(info, true);
  const mxSure = info.rows.filter((r) => r.field === "matrix" && r.how === "scanner" && r.check === "ja");
  if (mxSure.length) {
    const sim = new Map(live().filter((c) => c.f.matrix.length).map((c) => [c, c.f.matrix.map((v) => kdCheck(v, poolSure, "matrix")).sort((a, b) => b.sim - a.sim)[0]]));
    const top = Math.max(0, ...[...sim.values()].map((x) => x.sim));
    // Ook als geen enkele kandidaat de gelezen matrix heeft: de cijfers van een bevestigde lezing
    // (minstens 6) moeten in de matrix van de kandidaat staan; één ander cijfer is een andere code.
    const dig = (v) => String(v).replace(/\D/g, "");
    // Leg de cijfers van de lezing langs die van de kandidaat (begin op dezelfde 6 cijfers) en
    // vergelijk tot een van beide ophoudt: elk ander cijfer = een andere code. Rommel ná het
    // einde van de Discogs-matrix telt niet.
    const digitsFit = (read, code) => {
      const a = dig(read), b = dig(code);
      for (let i = 0; i + 6 <= a.length && i <= 3; i++) {
        const j = b.indexOf(a.slice(i, i + 6));
        if (j < 0) continue;
        let ok = true;
        for (let p = 0; i + p < a.length && j + p < b.length; p++) if (a[i + p] !== b[j + p]) { ok = false; break; }
        if (ok) return true;
      }
      return false;
    };
    rule("Bevestigde matrix", (c) => {
      if (!c.f.matrix.length) return null;
      const s = sim.get(c);
      const bySim = s && top >= 0.95 && s.sim < top - 0.04 && s.mark !== "deels";
      const codes = c.f.matrix.map(kdMatrixCode).filter((v) => dig(v).length >= 6);
      const byDigits = codes.length > 0 && mxSure.some((r) => dig(r.value).length >= 6 && !codes.some((v) => digitsFit(r.value, v)));
      return bySim || byDigits ? `matrix past niet bij de bevestigde lezing (${mxSure.map((r) => r.value).join(" / ")})` : null;
    });
  }
  // Een bevestigd "MADE IN <land>" (ring of labelopdruk) tegen het land dat de kandidaat bij de
  // matrix of de perserij noemt. Kandidaten die geen land noemen, blijven staan.
  const scanLand = [...new Set(info.rows.filter((r) => (r.field === "plant" || r.field === "made_in") && r.how === "scanner" && r.check === "ja" && /MADE\s?IN/i.test(r.value)).map((r) => anCountry(r.value)).filter(Boolean))];
  if (scanLand.length === 1) rule(`Bevestigd land (MADE IN ${scanLand[0]})`, (c) => {
    const txt = [...c.f.matrix.filter((v) => /MADE\s?IN/i.test(v)), ...c.f.plant.filter((p) => /made by|pressed by|manufactured by/i.test(p))];
    const lands = [...new Set(txt.map(anCountry).filter(Boolean))];
    return lands.length && !lands.includes(scanLand[0]) ? `ander land (${lands.join(", ")}) dan op de cd (${scanLand[0]})` : null;
  });
  if (!ripBar) {
    // Bevestigd: v4 las hetzelfde, of MusicBrainz (disc-ID precies gelijk) noemt dezelfde barcode.
    const mbBar = mbRel && mbRel.exact ? anDigits(mbRel.barcode) : "";
    const ib = info.rows.filter((r) => r.how === "inlay" && r.field === "barcode" && r.check === "ja" && ((r.via || []).includes("v4") || (mbBar && anDigits(r.value) === mbBar))).map((r) => anDigits(r.value));
    if (ib.length) rule(`Bevestigde barcode van de inlay${mbBar && ib.includes(mbBar) ? " (zelfde als MusicBrainz)" : ""}`, (c) => (c.f.barcode.length && !c.f.barcode.some((b) => ib.includes(anDigits(b))) ? `andere barcode dan op de inlay (${ib.join(", ")})` : null));
  }
  // Jouw antwoorden op eerdere vragen ("wat staat hier?") tellen als bevestigd.
  for (const [field, val] of Object.entries(answers)) rule(`Jouw antwoord (${KD_NAMES[field] || field}: ${val})`, (c) => (c.f[field].length && !c.f[field].some((v) => kdNorm(field === "matrix" ? kdMatrixCode(v) : v) === kdNorm(val)) ? `${KD_NAMES[field] || field} is niet ${val} (jouw antwoord)` : null));
  steps.push({ title: "3. Uitsluiten met feiten", text: sub.join(" · "), n: live().length });

  // 4. Wat verschilt nog tussen de overgebleven uitgaven?
  let remaining = live();
  const diffs = remaining.length > 1 ? kdDifferences(remaining) : [];
  steps.push({ title: "4. Wat nog verschilt", text: remaining.length <= 1 ? "Niet nodig." : diffs.length ? diffs.map((f) => KD_NAMES[f]).join(", ") : "De overgebleven uitgaven verschillen in niets dat in de Discogs-data staat.", n: remaining.length });

  // 5. Gericht controleren, de sterkste eerst (helpt kiezen, sluit niets uit).
  const checks = [];
  if (remaining.length > 1 && diffs.length) {
    say("Stap 5: de verschillen gericht controleren…");
    const pool = kdPool(info).concat(info.rows.filter((r) => r.how === "inlay").map((r) => r.value));
    const weight = { matrix: 3, mastering: 2, mould: 2 };
    for (const c of remaining) for (const f of diffs) {
      if (!KD_ON_DISC.has(f)) { c.marks[f] = { mark: c.f[f].length ? "hoes" : "leeg", values: c.f[f] }; continue; }
      if (!c.f[f].length) { c.marks[f] = { mark: "leeg", values: [] }; continue; }
      const best = c.f[f].map((v) => ({ v, ...kdCheck(v, pool, f) })).sort((a, b) => b.sim - a.sim)[0];
      c.marks[f] = { ...best, values: c.f[f] };
      c.pts += { ok: 1, deels: 0.5, lijkt: 0.5, niet: 0 }[best.mark] * (weight[f] || 1);
    }
    try { const h = await kdMeasure(info, remaining, say); if (h) checks.push(h); } catch (e) { checks.push(`Meting (PaddleOCR v6): niet gelukt (${e.message || e}).`); }
    try { const h = await kdComparePhotos(remaining, say); if (h) checks.push(h); } catch (e) { checks.push(`Foto's vergelijken: niet gelukt (${e.message || e}).`); }
    steps.push({ title: "5. Gericht controleren", text: checks.length ? checks.join(" ") : "Vergeleken met wat de scans lazen (zie de tabel hieronder).", n: remaining.length });
  }
  if (mbRel) for (const c of remaining) if ((mbRel.discogs || []).includes(c.r.id)) { c.hint += "MusicBrainz koppelt deze uitgave (bewering). "; c.pts += 0.5; }
  remaining = remaining.sort((a, b) => b.pts - a.pts);
  const barSure = !!ripBar || sub.some((x) => /^Bevestigde barcode van de inlay/.test(x));

  // 6. Beslissen.
  let outcome;
  if (remaining.length === 1) {
    outcome = { kind: "one", release: remaining[0].r.id, text: `Eén uitgave past bij alle feiten: ${kdTitle(remaining[0].r)}.` };
  } else if (!remaining.length) {
    outcome = { kind: "none", text: "Geen enkele uitgave past bij de feiten. Waarschijnlijk staat deze variant (nog) niet op Discogs, of mist de juiste uitgave gegevens." };
  } else {
    // Eén uitgave waarvan de matrix echt gelezen is, terwijl de rest alleen overblijft omdat hun
    // matrix op Discogs leeg is: die is de duidelijk sterkste.
    // Een beantwoorde vraag telt als bevestigd: wie die waarde heeft, klopt echt.
    const strong = (f) => (answers[f] || (f === "barcode" && barSure) ? remaining.filter((c) => c.f[f].length) : remaining.filter((c) => c.marks[f] && c.marks[f].mark === "ok"));
    const empty = (f) => remaining.filter((c) => !c.f[f].length);
    const decF = ["matrix", ...(barSure ? ["barcode"] : []), ...Object.keys(answers)].find((f) => strong(f).length === 1 && strong(f).length + empty(f).length === remaining.length);
    if (decF) {
      const solid = strong(decF)[0];
      outcome = { kind: "one", release: solid.r.id, text: `Duidelijk de sterkste: ${kdTitle(solid.r)} (${KD_NAMES[decF]} klopt${answers[decF] ? ", jouw antwoord" : decF === "barcode" ? ", bevestigd" : ""}).`, lines: empty(decF).map((g) => `${kdTitle(g.r)} heeft op Discogs geen ${KD_NAMES[decF]}: niet uit te sluiten, niet bevestigd.`) };
    } else {
      const field = ["matrix", "mastering", "mould", "catno", "barcode", "labelcode", "plant", "pricecode", "rights"].find((f) => !answers[f] && diffs.includes(f) && new Set(remaining.filter((c) => c.f[f].length).map((c) => kdNorm(c.f[f].join("|")))).size > 1);
      const lines = diffs.filter((f) => KD_ON_DISC.has(f)).slice(0, 4).map((f) => `${KD_NAMES[f]}: ${remaining.map((c) => `${c.f[f].length ? c.f[f].join(" / ") : "(leeg op Discogs)"} → r${c.r.id}`).join("; ")}`);
      outcome = { kind: "more", text: `${remaining.length} uitgaven passen bij de feiten.${field ? ` Wat beslist: ${KD_NAMES[field]}.` : ""}`, lines, field };
      if (field) {
        const opts = [...new Map(remaining.flatMap((c) => c.f[field]).map((v) => [kdNorm(field === "matrix" ? kdMatrixCode(v) : v), field === "matrix" ? kdMatrixCode(v) : v])).values()];
        outcome.question = { field, opts, img: await anCrop(info, field, opts) };
        outcome.action = ["matrix", "mastering", "mould"].includes(field)
          ? "Of maak met Scan Binnenring een scherpe scan van de binnenring (of een tweede scan met de cd gedraaid) en lees opnieuw."
          : "Kijk op de cd, de hoes of het boekje.";
      } else outcome.action = "De Discogs-data maakt geen verschil tussen deze uitgaven.";
    }
  }
  if (outcome.kind !== "one" && remaining.length > 1) outcome.hints = remaining.filter((c) => c.hint).map((c) => `r${c.r.id}: ${c.hint.trim()}`);
  return { steps, cands, remaining, diffs, outcome };
}

/** Het uitgesneden stukje ring bij het beslissende veld (base64 JPEG), of null. */
async function anCrop(info, field, opts) {
  if (!["matrix", "mastering", "mould"].includes(field) || !(info.ringImgs || []).length) return null;
  const sid = field !== "matrix";
  let best = null;
  for (const l of info.ringImgs) {
    if (sid && !/IFPI|1FP|FPI/i.test(l.text)) continue;
    const s = Math.max(...opts.map((o) => kdFind(kdNorm(l.text).slice(0, 8), sid ? o.replace(/\s+/g, "") : o)));
    if (!best || s > best.s) best = { s, l };
  }
  if (!best || best.s < 0.5) return null;
  try { return await kdJoinPieces(best.l.imgs); } catch { return null; }
}

// ---------------------------------------------------------------- Scherm

const anEsc = (s) => esc(String(s == null ? "" : s));

function anTable(rows, withWhere) {
  if (!rows.length) return `<p class="muted">Niets bekend.</p>`;
  return `<table><tr><th style="width:220px">Item</th><th>Gevonden</th>${withWhere ? "<th style=\"width:170px\">Waar</th>" : ""}<th style="width:230px">Bevestigd</th><th style="width:250px">Gebruik</th></tr>${rows
    .map((r) => `<tr><td>${anEsc(r.item)}</td><td class="mono">${anEsc(r.value)}</td>${withWhere ? `<td>${anEsc(r.where)}</td>` : ""}<td class="${/^ja/.test(r.conf) ? "ok" : /^nee/.test(r.conf) ? "warn" : ""}">${anEsc(r.conf)}</td><td>${/^sluit uit/.test(r.use) ? `<b>${anEsc(r.use)}</b>` : anEsc(r.use)}</td></tr>`)
    .join("")}</table>`;
}

function anRender() {
  const a = anCur;
  if (!a) return;
  let h = `<h3 style="margin:2px 0">Bekende feiten: rip en MusicBrainz</h3>${anTable(a.facts.rip, false)}`;
  h += `<h3 style="margin:10px 0 2px">Bekende feiten: scan (cd en inlay)</h3>${anTable(a.facts.scan, true)}`;
  const hint = anInlayHint(a.k);
  h += `<h3 style="margin:10px 0 2px">Gegeven door jou</h3><table><tr><th style="width:220px">Item</th><th>Waarde</th><th style="width:250px">Gebruik</th></tr><tr><td>Verpakking</td><td><select id="an-pack">${AN_PACKS.map(([v, t]) => `<option value="${v}"${v === a.pack ? " selected" : ""}>${anEsc(t)}</option>`).join("")}</select>${hint ? ` <span class="muted">${anEsc(hint)}</span>` : ""}</td><td>${a.pack ? "<b>sluit uit</b> (als Discogs een andere verpakking noemt)" : "–"}</td></tr></table>`;
  h += `<p class="muted">Alleen wat gemeten, bevestigd of door jou gegeven is sluit uitgaven uit. De rest helpt alleen kiezen. Druk op Start Analyse.</p>`;
  const res = a.res;
  if (res) {
    h += `<h3 style="margin:10px 0 2px">Analyse</h3><table><tr><th style="width:200px">Stap</th><th>Wat er gebeurde</th><th style="width:90px">Over</th></tr>${res.steps.map((s) => `<tr><td>${anEsc(s.title)}</td><td>${anEsc(s.text)}</td><td>${s.n}</td></tr>`).join("")}</table>`;
    const o = res.outcome;
    h += `<div style="margin:8px 0"><b>${anEsc(o.text)}</b>`;
    if (o.lines && o.lines.length) h += `<ul style="margin:4px 0 4px 18px;padding:0">${o.lines.map((l) => `<li>${anEsc(l)}</li>`).join("")}</ul>`;
    if (o.question) {
      h += `<div style="margin:6px 0;padding:6px;border:1px solid #bbb"><b>Wat staat hier?</b> (${anEsc(KD_NAMES[o.question.field])}) Jouw antwoord telt als bevestigd.<br>`;
      if (o.question.img) h += `<img src="data:image/jpeg;base64,${o.question.img}" style="max-width:100%;height:64px;margin:4px 0;image-rendering:auto"><br>`;
      else h += `<span class="muted">Geen uitsnede beschikbaar; kijk op de cd zelf.</span><br>`;
      h += o.question.opts.map((v, i) => `<button data-an-ans="${i}" style="margin:2px">${anEsc(v)}</button>`).join("") + ` <button data-an-ans="-1" style="margin:2px">Kan ik niet zien</button></div>`;
    }
    if (o.action) h += `<div>${anEsc(o.action)}</div>`;
    if (o.hints && o.hints.length) h += `<div style="margin:4px 0"><b>Hulp</b> (telt niet als bewijs):<ul style="margin:2px 0 2px 18px;padding:0">${o.hints.map((x) => `<li>${anEsc(x)}</li>`).join("")}</ul></div>`;
    if (o.kind === "none") h += `<div style="margin-top:4px"><button id="an-concept">Concept-inzending opslaan</button> <button id="an-submit">Discogs: nieuwe release toevoegen</button> <span id="an-msg" class="muted"></span></div>`;
    if (o.kind === "one") h += `<div style="margin-top:4px"><button id="an-collect" data-id="${o.release}">Toevoegen aan mijn Discogs-collectie</button> <span id="an-msg" class="muted"></span></div>`;
    h += `</div>`;
    if (res.cands.length) {
      const cols = res.diffs.slice(0, 5);
      const link = (id) => `<a href="#" data-url="https://www.discogs.com/release/${id}">r${id}</a>`;
      h += `<h3 style="margin:10px 0 2px">Kandidaten</h3><table><tr><th>Uitgave</th><th>Land / jaar</th><th>Label / cat.nr.</th><th>Tracks</th>${cols.map((f) => `<th>${anEsc(KD_NAMES[f])}</th>`).join("")}<th>Uitslag</th></tr>`;
      for (const c of [...res.remaining, ...res.cands.filter((x) => x.out)]) {
        const r = c.r, l0 = (r.labels || [])[0] || {};
        const nT = (r.tracklist || []).filter((t) => String(t[0] || "").trim()).length;
        const tint = kdTint(c, o, cols);
        h += `<tr class="${c.out ? "muted" : tint.cls}"><td>${link(r.id)}</td><td>${anEsc(r.country || "")} ${anEsc(String(r.released || "").slice(0, 4))}</td><td>${anEsc(l0.name || "")} ${anEsc(l0.catno || "")}</td><td>${nT || ""}</td>`;
        for (const f of cols) {
          const mk = c.marks[f] || { mark: c.f[f].length ? "" : "leeg", values: c.f[f] };
          const vals = (mk.values || c.f[f]).length ? (mk.values || c.f[f]).slice(0, 3).map(anEsc).join("<br>") : `<span class="muted">(leeg op Discogs)</span>`;
          h += `<td title="${anEsc(KD_TIP[mk.mark] || "")}${mk.seen ? `: ${anEsc(mk.seen)}` : ""}">${KD_MARK[mk.mark] ? `<b>${KD_MARK[mk.mark]}</b> ` : ""}${vals}</td>`;
        }
        h += `<td>${c.out ? anEsc(c.out) : anEsc(tint.text)}${c.hint ? `<br><span class="muted">hulp: ${anEsc(c.hint.trim())}</span>` : ""}</td></tr>`;
      }
      h += `</table><div class="muted" style="margin-top:4px"><span class="kd-green">&nbsp;groen&nbsp;</span> de gekozen uitgave · <span class="kd-yellow">&nbsp;geel&nbsp;</span> past ook, maar Discogs heeft te weinig gegevens om te kiezen · ✓ gelezen in de scan · ½ alleen het begin gelezen · ≈ lijkt erop · – niet gelezen (sluit niets uit)</div>`;
    }
    if (a.saved) h += `<p class="muted">Verslag bewaard: ${anEsc(a.saved)}</p>`;
  }
  const body = $("an-body");
  body.innerHTML = h;
  $("an-check").disabled = !(res && res.remaining && res.remaining.length);
  body.querySelectorAll("a[data-url]").forEach((x) => (x.onclick = (e) => { e.preventDefault(); invoke("open_url", { url: x.dataset.url }); }));
  const ps = $("an-pack");
  if (ps) ps.onchange = () => { a.pack = ps.value; try { localStorage.setItem(`cdr-pack:${a.info.dir}`, a.pack); } catch (_) { /* geen opslag */ } anRender(); };
  body.querySelectorAll("[data-an-ans]").forEach((b) => (b.onclick = () => anAnswer(Number(b.dataset.anAns))));
  const cb = $("an-concept");
  if (cb) cb.onclick = async () => { try { $("an-msg").textContent = `Opgeslagen: ${await invoke("concept_save", { dir: a.info.dir, text: kdConcept(a.info, res) })}`; } catch (e) { $("an-msg").textContent = String(e); } };
  const sb = $("an-submit");
  if (sb) sb.onclick = () => invoke("open_url", { url: "https://www.discogs.com/release/add" });
  const col = $("an-collect");
  if (col) col.onclick = async () => { col.disabled = true; try { $("an-msg").textContent = `Discogs-collectie: ${await invoke("discogs_collect", { release: Number(col.dataset.id) })}.`; } catch (e) { $("an-msg").textContent = String(e); col.disabled = false; } };
}

/** Het verslag als analyse.json naast de rip. */
async function anSave() {
  const a = anCur, res = a.res;
  const json = {
    gemaakt: new Date().toISOString(),
    versie: "CD-Ripper analyse 1",
    feiten: a.facts,
    antwoorden: a.answers,
    verpakking: a.pack || "weet niet",
    stappen: res.steps,
    uitslag: { ...res.outcome, question: res.outcome.question ? { field: res.outcome.question.field, opts: res.outcome.question.opts } : undefined },
    kandidaten: [...res.remaining, ...res.cands.filter((c) => c.out)].map((c) => ({ release: c.r.id, titel: kdTitle(c.r), uitslag: c.out || "past", hulp: c.hint || "" })),
  };
  try { a.saved = await invoke("analyse_save", { dir: a.info.dir, json: JSON.stringify(json, null, 2) }); } catch (e) { a.saved = `niet gelukt: ${e}`; }
}

async function anStart() {
  const a = anCur;
  if (!a || a.busy) return;
  const st = await invoke("dump_status").catch(() => null);
  if (!st) { $("an-progress").textContent = "Nog geen Discogs-data ingelezen (Instellingen → Discogs → Dump inlezen)."; return; }
  a.busy = true;
  $("an-start").disabled = true;
  const say = (t) => ($("an-progress").textContent = t);
  try {
    a.res = await anRun(a.info, a.k, say, a.answers, a.pack);
    await anSave();
    say("Klaar.");
  } catch (e) {
    say(`Fout: ${e.message || e}`);
  } finally {
    a.busy = false;
    $("an-start").disabled = false;
    anRender();
  }
}

/** Antwoord op "Wat staat hier?": telt als bevestigd en de analyse loopt opnieuw. */
async function anAnswer(i) {
  const a = anCur, q = a && a.res && a.res.outcome.question;
  if (!q) return;
  if (i < 0) {
    a.res.outcome.question = null;
    a.res.outcome.lines = [...(a.res.outcome.lines || []), `${KD_NAMES[q.field]}: niet te zien. ${a.res.outcome.action || ""}`];
    anRender();
    return;
  }
  a.answers[q.field] = q.opts[i];
  await anStart();
}

function anOpen() {
  const info = readInfo[readShown];
  if (!info || !info.rows.length) return;
  let pack = "jewel";
  try { const v = localStorage.getItem(`cdr-pack:${info.dir}`); if (v !== null) pack = v; } catch (_) { /* standaard */ }
  anCur = { k: readShown, info, facts: anFacts(info, readShown), res: null, answers: {}, pack };
  $("an-which").textContent = `– cd ${readShown}`;
  $("an-progress").textContent = "";
  showPage("page-analyse");
  anRender();
}

$("read-analyse").onclick = anOpen;
$("an-start").onclick = anStart;
$("an-back").onclick = () => showPage("page-read");
