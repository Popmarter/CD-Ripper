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
let showOther = false; // andere albums (andere artiest/titel dan het label) uitgeklapt

// ---------------------------------------------------------------- Voortgang
/** Voortgangsbalk in stappen. Een stap zonder eigen voortgang (scanner,
 *  visiemodel) loopt op de verwachte duur, die van de vorige keren onthouden wordt. */
class Steps {
  constructor(bar, text) {
    this.bar = bar;
    this.text = text;
    this.timer = null;
    this.bar.style.transition = "width 0.5s linear";
  }
  start(list) {
    this.list = list.map((s) => ({ ...s, secs: Number(localStorage.getItem("step." + s.id)) || s.secs }));
    this.i = -1;
    this.shown = 0;
    this.base = 0;
    this.bar.style.width = "0%";
    clearInterval(this.timer);
    this.timer = setInterval(() => this.draw(), 250);
  }
  step(id, label) {
    this.finishCurrent();
    this.i = this.list.findIndex((s) => s.id === id);
    if (this.i < 0) return;
    if (label) this.list[this.i].label = label;
    // Vanaf waar de balk nu staat het resterende deel verdelen over de resterende
    // stappen: ging een stap sneller dan verwacht, dan springt de balk niet vooruit.
    this.base = this.shown;
    this.rest = this.list.slice(this.i).reduce((a, s) => a + s.secs, 0);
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
    if (!this.list || this.i < 0 || !this.t0) return;
    const cur = this.list[this.i];
    const secs = (Date.now() - this.t0) / 1000;
    const part = Math.min(0.95, secs / cur.secs);
    const pct = Math.max(this.shown, this.base + ((100 - this.base) * part * cur.secs) / this.rest);
    this.shown = Math.min(99, pct);
    this.bar.style.width = `${this.shown.toFixed(1)}%`;
    // Duurt het langer dan verwacht, dan de verstreken tijd tonen: dan zie je dat het nog loopt.
    const t = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;
    this.text.textContent = secs > cur.secs ? `${cur.label}… ${t} (duurt langer dan verwacht)` : `${cur.label} ${this.shown.toFixed(0)}%`;
  }
  /** Balk rustig vol laten lopen; de belofte is klaar als hij vol is. */
  done(msg = "Klaar") {
    this.finishCurrent();
    clearInterval(this.timer);
    this.shown = 100;
    this.bar.style.width = "100%";
    this.text.textContent = msg;
    return sleep(600);
  }
  fail(msg = "Mislukt") {
    clearInterval(this.timer);
    this.text.textContent = msg;
  }
}
const scanSteps = new Steps($("scan-bar"), $("scan-progress-text"));
const cdSteps = new Steps($("cd-bar"), $("cd-progress-text"));

// ---------------------------------------------------------------- Lezen
// De voorbeelden zijn verzonnen en staan in PROMPT_EXAMPLES: een lezing die zo'n
// voorbeeld bevat, wordt weggegooid (het model neemt voorbeelden soms over).
const PROMPT_EXAMPLES = ["ABX047719", "87213241B0302", "IFPIL9Q4", "IFPI07K3"];
const PLAY_PROMPT = `This image shows lines of text cut out of the inner ring (mirror band and clear hub) of an audio CD: each line was engraved in a circle and has been straightened, lines are separated by white gaps. Some lines contain only bars, squares or blank ring; skip those. Text that is not readable as normal letters (mirrored or upside down) must be skipped.
Read every engraved or stamped code that is readable, each once:
- "matrix": the main pressing code, formatted like "ABX-047719 2" or "01 87213-2 41 B0302 7", often with a plant name.
- "mastering_sid": "IFPI L" plus 3-4 characters, like "IFPI L9Q4".
- "mould_sid": "IFPI" plus 4 characters without L, like "IFPI 07K3".
- "label_code": "LC" plus digits.
- "other": any other text.
The examples only show the format; never output them. Transcribe exactly what is visible, keep spaces and dashes. Dot-matrix letters (made of dots) are common: read them character by character. Never invent characters. Use confidence "low" when a character is unclear.`;
const isPromptExample = (t) => PROMPT_EXAMPLES.some((e) => norm(t).includes(e));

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

const LABEL_PROMPT = `This is a scan of the printed label side of an audio CD. Copy only what is actually printed on it; use an empty string for anything not visible or not clearly readable. Never guess or fill in from memory.
- artist: the performing artist ("Various" for a compilation)
- title: the album title (not a song title)
- catno: the catalogue number (not the barcode)
- label_code: the label code (LC followed by digits)
- label: the record label name
- rights: the rights society abbreviation
- made_in: the "Made in ..." text`;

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

/** De tekstregels uit de ring rond het gat: elke tekstband afgerold, alleen in lege
 *  stukken geknipt (codes blijven heel), onder elkaar in één beeld. Twee varianten
 *  op een andere schaal geven twee onafhankelijke lezingen. */
async function ringLines(path, variants) {
  const d = await loadDisc(path);
  try {
    return variants.map((o) => {
      const res = ringTextLines(d.bmp, d.pxPerMm, d.x, d.y, o);
      if (res.lines) return res;
      // Geen tekstbanden gevonden (bijv. een scan met lage resolutie): terugvallen op de
      // ring in vier kwarten.
      const q = ringStrips(d.bmp, d.pxPerMm, d.x, d.y, 1200, 0);
      return { lines: 0, each: q.map((x) => ({ r: 16, plain: x.plain, turned: x.plain, mirrored: x.mirrored })), plain: q[0].plain, turned: q[2].plain, mirrored: q[0].mirrored, mirroredTurned: q[2].mirrored };
    });
  } finally {
    d.bmp.close();
  }
}

/** Een reeks stroken lezen, één klein beeld per vraag (veel sneller op een gewone
 *  videokaart). Lezingen met verzonnen tekst worden weggegooid. */
class RingReader {
  constructor() {
    this.reads = [];
    this.failed = [];
    this.who = 0;
  }
  async read(img, side, mirror, onBefore, line = "") {
    onBefore && onBefore();
    const me = this.who++;
    let res;
    try {
      res = await invoke("ollama_read", { images: [img], prompt: PLAY_PROMPT, schema: PLAY_SCHEMA });
    } catch (e) {
      this.failed.push(`${side}${mirror ? " gespiegeld" : ""}: ${e}`);
      return 0;
    }
    let n = 0;
    for (const c of res.codes || []) {
      const text = String((c && c.text) || "").trim().replace(/\s+/g, " ");
      if (norm(text).length < 3) continue;
      if (looksInvented(text) || isPromptExample(text)) {
        log(`${side}: verzonnen lezing weggelaten: ${text.slice(0, 60)}`);
        continue;
      }
      this.reads.push({ type: c.type, text, mirror, who: me, side, line });
      n++;
    }
    return n;
  }
  /** PaddleOCR (gewone tekstherkenning, verzint niets) op elke regel, gewoon en 180°
   *  gedraaid. Telt als aparte, onafhankelijke lezing. */
  async paddle(set, side, mirror) {
    let n = 0;
    for (const [i, l] of set.each.slice(0, 10).entries()) {
      for (const img of mirror ? [l.mirrored] : [l.plain, l.turned]) {
        let res;
        try {
          res = await Paddle.read(img);
        } catch (e) {
          this.failed.push(`PaddleOCR: ${e.message || e}`);
          return n;
        }
        const text = res.text.replace(/\s+/g, " ").trim();
        if (res.conf < 0.8 || norm(text).length < 4 || looksInvented(text) || /[^\x20-\x7E]/.test(text)) continue;
        const type = /IFPI\s*L/i.test(text) ? "mastering_sid" : /IFPI/i.test(text) ? "mould_sid" : /^LC\s*\d/i.test(text) ? "label_code" : /\d/.test(text) ? "matrix" : "other";
        this.reads.push({ type, text, mirror, who: this.who++, side: `${side} (PaddleOCR)`, line: `${set.tag}${i}`, engine: "paddle" });
        n++;
      }
    }
    return n;
  }
  summary(side) {
    const mine = this.reads.filter((r) => r.side === side);
    log(`${side}: ${mine.length} lezing(en)${mine.length ? ": " + [...new Set(mine.map((r) => r.text))].slice(0, 6).join(" | ") : ""}${this.failed.length ? `; ${this.failed.length} stuk(ken) mislukt (${this.failed[0]})` : ""}.`);
  }
}

/** Lezingen samenvoegen. Een tekst is bevestigd als minstens twee verschillende
 *  lezingen (andere uitsnede of beeld) precies die tekens bevatten. */
function confirmCodes(reads) {
  const whereOf = (n) => {
    const rs = reads.filter((r) => norm(r.text).includes(n));
    const sides = [...new Set(rs.map((r) => r.side))].join(" en ");
    return sides + (rs.length && rs.every((r) => r.mirror) ? " (gespiegeld)" : "");
  };
  const groups = new Map();
  for (const r of reads) {
    const n = norm(r.text);
    if (!groups.has(n)) groups.set(n, { ...r, n });
  }
  const all = [...groups.values()].map((g) => {
    const by = new Set(reads.filter((r) => norm(r.text).includes(g.n) && (g.n.length >= 5 || norm(r.text) === g.n)).map((r) => r.who));
    return { ...g, times: by.size };
  });
  const sure = all.filter((g) => g.times >= 2).sort((a, b) => b.n.length - a.n.length);
  const keep = [];
  for (const g of sure) if (!keep.some((k) => k.n.includes(g.n))) keep.push(g);
  const engines = (n) => new Set(reads.filter((r) => norm(r.text).includes(n)).map((r) => r.engine || "qwen"));
  const out = keep.map((g) => ({ type: g.type, text: g.text, confidence: "high", source: `${whereOf(g.n)}, ${g.times}× gelijk gelezen${engines(g.n).size > 1 ? " (leesmodel én PaddleOCR)" : ""}` }));
  // Een losse lezing die de bevestigde code verlengt ("CDEPC-463390" + "12 B9"): het
  // verlengde deel tonen als onbevestigd. Verminkte varianten van een bevestigde code
  // ("CDEbC-ve3380 IS") niet als aparte rij: die staan alleen in het logboek.
  const garbled = (n) => keep.some((k) => fuzzyNorm(k.n).length >= 5 && containsSimilarity(fuzzyNorm(k.n).slice(0, Math.min(k.n.length, n.length)), fuzzyNorm(n)) >= 0.6);
  const loose = all.filter((g) => g.times < 2 && !keep.some((k) => k.n.includes(g.n)));
  for (const g of loose.sort((a, b) => b.n.length - a.n.length)) {
    if (out.some((o) => o.unconfirmed && norm(o.text).includes(g.n))) continue;
    const ext = keep.find((k) => g.n.includes(k.n) && g.n.length > k.n.length);
    if (!ext && garbled(g.n)) { log(`Verminkte lezing weggelaten (lijkt op een bevestigde code): ${g.text}`); continue; }
    out.push({ type: g.type, text: g.text, confidence: "low", unconfirmed: true, source: ext ? `${whereOf(g.n)}, langere lezing van de bevestigde code, 1× gelezen, niet bevestigd` : `${whereOf(g.n)}, 1× gelezen, niet bevestigd` });
  }
  return out;
}

/** Labelkant met PaddleOCR: label rechtzetten, alle tekstregels zoeken en lezen. Rechtop
 *  of op zijn kop is niet aan de tekstrichting te zien: beide standen lezen en de stand
 *  met de hoogste zekerheid houden. Geeft alleen wat er echt staat, zonder te raden
 *  wat elke regel betekent. */
async function readLabelPaddle(path) {
  const d = await loadDisc(path);
  let best = null;
  try {
    const t = labelTextAngle(d.bmp, d.pxPerMm, d.x, d.y);
    const rots = t.strength >= 1.15 ? [-t.angle, 180 - t.angle] : [0, 90, 180, 270];
    for (const rot of rots) {
      const shot = fullDiscImage(d.bmp, d.pxPerMm, d.x, d.y, 1600, "", rot);
      const im = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + shot.base64)).blob());
      const c = document.createElement("canvas"); c.width = im.width; c.height = im.height;
      c.getContext("2d").drawImage(im, 0, 0);
      im.close();
      const all = (await Paddle.readAll(c)).filter((x) => x.conf >= 0.8 && norm(x.text).length >= 2 && !looksInvented(x.text));
      const score = all.reduce((a, x) => a + x.conf * norm(x.text).length, 0);
      if (!best || score > best.score) best = { score, lines: all };
    }
  } finally {
    d.bmp.close();
  }
  return best ? best.lines : [];
}

/** Wat PaddleOCR op het label las, als lezingen: alleen herkenbare vormen (catalogusnummer,
 *  labelcode, "Made in"), de rest blijft tekst om uitgaven mee te controleren. */
function labelPaddleCodes(lines) {
  const codes = [];
  for (const l of lines) {
    const t = l.text.trim();
    const lc = t.match(/\bLC\s?-?\s?(\d{3,5})\b/i);
    if (lc) codes.push({ type: "label_code", text: `LC ${lc[1]}`, engine: "paddle" });
    if (/^[A-Z]{2,6}[\s-]?\d[\d\s.\/-]{3,}\d$/i.test(t) && !/^(LC|IFPI)/i.test(t)) codes.push({ type: "catno", text: t, engine: "paddle", conf: l.conf, searchable: l.conf >= 0.95 });
    const mi = t.match(/MADE IN ([A-Z][A-Za-z ]+)/i);
    if (mi) codes.push({ type: "other", field: "made_in", text: `Made in ${mi[1].trim()}`, engine: "paddle" });
  }
  return codes;
}

/** Labelkant: rechtgezet lezen (beide kanten op, want op zijn kop is niet te zien
 *  zonder te lezen), dan de beste stand nog eens op hogere resolutie. Een waarde geldt als
 *  feit als minstens twee lezingen precies gelijk zijn; anders onbevestigd. */
async function readLabelSide(path, onPart) {
  const d = await loadDisc(path);
  const answers = [];
  let lastErr = "";
  const filled = (a) => LABEL_FIELDS.filter((f) => norm(a[f]).length >= 2).length;
  try {
    const ask = async (rot, px) => {
      const img = fullDiscImage(d.bmp, d.pxPerMm, d.x, d.y, px, "", rot).base64;
      try {
        const a = await invoke("ollama_read", { images: [img], prompt: LABEL_PROMPT, schema: LABEL_SCHEMA });
        answers.push({ ...a, rot });
      } catch (e) {
        lastErr = String(e);
      }
    };
    // Eerst de richting van de tekstregels bepalen (zonder AI) en het label rechtzetten:
    // dan blijft alleen de vraag of het op zijn kop staat (twee lezingen). Is de richting
    // niet duidelijk, dan in vier standen.
    const t = labelTextAngle(d.bmp, d.pxPerMm, d.x, d.y);
    const rots = t.strength >= 1.15 ? [-t.angle, 180 - t.angle] : [0, 90, 180, 270];
    log(t.strength >= 1.15 ? `Labelkant: tekst staat ${t.angle.toFixed(1)}° gedraaid, wordt rechtgezet.` : "Labelkant: richting van de tekst niet duidelijk, lezen in vier standen.");
    for (const [i, rot] of rots.entries()) {
      onPart && onPart(i);
      await ask(rot, 800);
    }
    if (answers.length) {
      onPart && onPart(4);
      const best = answers.reduce((a, b) => (filled(b) > filled(a) ? b : a));
      await ask(best.rot, 1400);
    }
  } finally {
    d.bmp.close();
  }
  if (!answers.length) throw new Error(lastErr || "geen antwoord");
  const codes = [], doubts = [];
  const type = { artist: "artist", title: "title", catno: "catno", label_code: "label_code" };
  const what = { artist: "artiest", title: "titel", catno: "catalogusnummer", label_code: "labelcode", label: "label", rights: "rechtenorganisatie", made_in: "land van herkomst" };
  for (const f of LABEL_FIELDS) {
    const vals = answers.map((a) => String(a[f] || "").trim().replace(/\s+/g, " ")).filter((v) => norm(v).length >= 2 && !looksInvented(v));
    if (!vals.length) continue;
    const count = new Map();
    for (const v of vals) count.set(norm(v), [...(count.get(norm(v)) || []), v]);
    let ranked = [...count.values()].sort((a, b) => b.length - a.length);
    // "Austria" en "Made in Austria": de een staat in de ander, dat is hetzelfde.
    const merged = [];
    for (const r of ranked.sort((a, b) => norm(b[0]).length - norm(a[0]).length)) {
      const into = merged.find((m) => norm(m[0]).includes(norm(r[0])));
      if (into) into.push(...r); else merged.push([...r]);
    }
    ranked = merged.sort((a, b) => b.length - a.length);
    const t = type[f] || "other";
    if (ranked[0].length >= 2) {
      codes.push({ type: t, text: ranked[0][0], confidence: "high", source: `labelkant, ${ranked[0].length}× gelijk gelezen`, field: f });
    } else {
      for (const v of ranked.slice(0, 2)) codes.push({ type: t, text: v[0], confidence: "low", unconfirmed: true, source: "labelkant, 1× gelezen, niet bevestigd", field: f });
      // Alleen waarschuwen als het om een herkenningsgegeven gaat: op een label staan vaak
      // meerdere namen of teksten die allemaal kloppen (CBS en Epic).
      if (ranked.length > 1 && ["artist", "title", "catno", "label_code"].includes(f)) doubts.push(`De ${what[f]} op het label is verschillend gelezen: ${ranked.slice(0, 3).map((v) => `"${v[0]}"`).join(", ")}. Kijk zelf op het label.`);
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
function activeCodes(codes, mcn) {
  const active = codes.filter((c) => c.type === "labeltext" || (norm(c.text).length >= 3 && !looksInvented(c.text)));
  // De barcode uit het subkanaal van de cd is een hard gegeven.
  if (mcn && /^\d{12,13}$/.test(mcn) && !/^0+$/.test(mcn)) active.unshift({ type: "barcode", text: mcn, confidence: "high", source: "subkanaal van de cd" });
  return active;
}

/** Verminkte varianten van dezelfde code (onbevestigde lezingen die op een andere lezing
 *  lijken) samenvoegen tot één rij: de bevestigde code, of anders de langste lezing. */
function collapseVariants(codes) {
  const out = [], sims = (a, b) => containsSimilarity(fuzzyNorm(a).slice(0, 12), fuzzyNorm(b)) >= 0.6 || containsSimilarity(fuzzyNorm(b).slice(0, 12), fuzzyNorm(a)) >= 0.6;
  const matrix = codes.filter((c) => c.type === "matrix" || (c.type === "mastering_sid" && /\d/.test(c.text) === false && c.unconfirmed));
  const sorted = [...codes].sort((a, b) => (a.unconfirmed ? 1 : 0) - (b.unconfirmed ? 1 : 0) || norm(b.text).length - norm(a.text).length);
  for (const c of sorted) {
    if (c.unconfirmed && c.type === "matrix") {
      const host = out.find((o) => o.type === "matrix" && sims(o.text, c.text));
      if (host) { host.variants = (host.variants || 0) + 1; log(`Afwijkende lezing samengevoegd met "${host.text}": ${c.text}`); continue; }
    }
    out.push({ ...c });
  }
  for (const o of out) if (o.variants) o.source += ` (+${o.variants} afwijkende lezing${o.variants > 1 ? "en" : ""}, zie logboek)`;
  // Volgorde zoals eerder: in de oorspronkelijke volgorde van de codes.
  return codes.filter((c) => out.some((o) => o.text === c.text && o.type === c.type)).map((c) => out.find((o) => o.text === c.text && o.type === c.type));
}

/** Uitgaven die (bijna) gelijk bovenaan staan. */
const matrixHit = (x) => (x.details || []).some((m) => m.code.type === "matrix" && !m.absent && m.sim >= 0.95);
/** Sorteren op score; bij gelijke score eerst de uitgave waarvan de matrixcode klopt. */
function sortResults(results) {
  results.sort((a, b) => (a.otherAlbum ? 1 : 0) - (b.otherAlbum ? 1 : 0) || b.score - a.score || (matrixHit(b) ? 1 : 0) - (matrixHit(a) ? 1 : 0) || (b.ripHint ? 1 : 0) - (a.ripHint ? 1 : 0));
}

function tiedResults(results) {
  const top = results[0];
  if (!top || top.score < 50) return [];
  // Een uitgave waarvan de matrixcode echt klopt, staat niet gelijk met een uitgave waarvan
  // Discogs geen matrixcode kent (die krijgt alleen een kanttekening, zie hieronder).
  return results.filter((x) => top.score - x.score <= 5 && matrixHit(x) === matrixHit(top));
}

/** Gelijkspel: het album is dan wel zeker, de persing niet. Geen 100% tonen als niets
 *  de uitgaven onderscheidt. */
function applyTie(info) {
  const tied = tiedResults(info.results);
  if (tied.length > 1) {
    for (const x of tied) { x.tie = tied.length; x.score = Math.min(x.score, 60); }
    sortResults(info.results);
    const lands = [...new Set(tied.map((x) => x.rel.country).filter(Boolean))].join(", ");
    info.doubts.push(`${tied.length} uitgaven van dit album komen even goed overeen (${lands}). Wat ze onderscheidt is meestal de matrixcode op de speelkant: scan die eventueel opnieuw, of vergelijk zelf met Discogs.`);
  }
}

const CHOICE_PROMPT = (opts) => `This image shows one line of text engraved in the inner ring of an audio CD, straightened. Which ONE of the following texts is engraved here? Compare character by character; small differences in spacing do not matter, other characters do.
${opts.map((o, i) => `${i + 1}. ${o}`).join("\n")}
If none of them clearly matches the engraved text, answer "none". Do not guess.`;

/** Bekende matrixcodes van de gelijk staande uitgaven laten herkennen. */
async function verifyKnownCodes(results, lines, reads) {
  const opts = [];
  for (const x of tiedResults(results).slice(0, 8)) {
    for (const id of x.rel.identifiers || []) {
      if (!/matrix|runout/i.test(id.type || "")) continue;
      const v = String(id.value || "").trim();
      if (norm(v).length >= 5 && !opts.some((o) => norm(o) === norm(v))) opts.push(v);
    }
  }
  if (!opts.length || opts.length > 14) return null;
  // Welke regel: de regel waarvan de vrije lezing het meest op een optie lijkt.
  const simTo = (t, o) => Math.max(containsSimilarity(norm(t), norm(o)), containsSimilarity(norm(o), norm(t)));
  const pickLine = (set) => {
    let best = null, bs = -1;
    for (const [i, l] of set.each.entries()) {
      const rs = reads.filter((r) => r.line === `${set.tag}${i}`);
      const sc = Math.max(0, ...rs.flatMap((r) => opts.map((o) => simTo(r.text, o))));
      if (sc > bs) { bs = sc; best = l; }
    }
    return best;
  };
  const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string", enum: [...opts, "none"] } } };
  const answers = [];
  const la = pickLine(lines[0]);
  // Dezelfde regel op de andere schaal: de regel met de dichtstbijzijnde straal.
  const lb = la && lines[1].each.reduce((p, q) => (!p || Math.abs(q.r - la.r) < Math.abs(p.r - la.r) ? q : p), null);
  for (const l of [la, lb]) {
    if (!l) continue;
    try {
      const res = await invoke("ollama_read", { images: [l.plain], prompt: CHOICE_PROMPT(opts), schema });
      answers.push(String(res.answer || "none"));
    } catch (_) {
      answers.push("none");
    }
  }
  log(`Bekende matrixcodes (${opts.length}) vergeleken met de speelkant: gekozen ${answers.map((a) => `"${a}"`).join(" en ")}.`);
  const [x, y] = answers;
  if (!x || x === "none" || x !== y) return null;
  // Moet ook lijken op wat het model zelf vrij las: anders telt de keuze niet.
  const own = Math.max(0, ...reads.map((r) => simTo(r.text, x)));
  if (own < 0.6) {
    log(`Gekozen code "${x}" lijkt te weinig op de eigen lezing (${Math.round(own * 100)}%): niet meegeteld.`);
    return null;
  }
  return { type: "matrix", text: x, confidence: "high", source: `speelkant: herkend uit de bekende codes van dit album, 2× gelijk gekozen, past bij eigen lezing (${Math.round(own * 100)}%)` };
}

/** Opnieuw scoren zonder opnieuw te zoeken (na een extra bevestigde code). */
function rescore(results, codes, mcn) {
  const active = activeCodes(codes, mcn);
  for (const x of results) {
    delete x.tie;
    Object.assign(x, scoreRelease(x.rel, active));
  }
  sortResults(results);
}

async function findReleases(codes, ripCands, onStatus, mcn) {
  const active = activeCodes(codes, mcn);
  const cand = new Map(); // id -> hits
  const hit = (id, w) => cand.set(id, (cand.get(id) || 0) + w);
  const queries = buildQueries(active);
  for (const [i, q] of queries.entries()) {
    if (q.fallbackOnly && cand.size) continue;
    onStatus(`Zoeken op Discogs ${i + 1}/${queries.length}: "${q.q}"`);
    const params = q.catno ? { catno: q.q, type: "release", format: "CD", per_page: 50 } : { barcode: q.q, type: "release", format: "CD", per_page: 50 };
    const data = await discogsApi("/database/search", params).catch(() => ({ results: [] }));
    log(`Zoeken op ${q.catno ? "catalogusnummer" : "code"} "${q.q}": ${(data.results || []).length} uitgaven.`);
    for (const r of data.results || []) hit(r.id, q.weight);
  }
  // Zoeken op artiest en titel van het label, ook als die maar één keer gelezen zijn:
  // een zoekvraag verzint niets, de score blijft streng.
  const pick = (t) => (active.find((c) => c.type === t && !c.unconfirmed) || active.find((c) => c.type === t))?.text;
  let artist = pick("artist"), title = pick("title");
  const lt = active.find((c) => c.type === "labeltext");
  if (!artist && lt && lt.big.length) {
    // Zonder leesmodel: de twee grootste regels op het label zijn meestal artiest en titel.
    // Alleen als zoekvraag; de score controleert daarna letterlijk.
    onStatus(`Zoeken op Discogs: ${lt.big.join(" ")}`);
    const data = await discogsApi("/database/search", { q: lt.big.join(" "), type: "release", format: "CD", per_page: 50 }).catch(() => ({ results: [] }));
    log(`Zoeken op "${lt.big.join(" ")}": ${(data.results || []).length} uitgaven.`);
    for (const r of data.results || []) hit(r.id, 0.4);
    const m = (data.results || []).find((r) => r.master_id);
    if (m) { artist = m.title.split(" - ")[0]; title = m.title.split(" - ").slice(1).join(" - "); }
  }
  if (artist && !/^various/i.test(artist)) {
    onStatus(`Zoeken op Discogs: ${artist}${title ? " – " + title : ""}`);
    const params = { artist, type: "release", format: "CD", per_page: 50 };
    if (title) params.release_title = title;
    const data = await discogsApi("/database/search", params).catch(() => ({ results: [] }));
    for (const r of data.results || []) hit(r.id, 0.5);
    // Album gevonden: alle cd-versies van dat album (de "master") ophalen en binnen
    // die set verfijnen op catalogusnummer en land. Zo valt de juiste persing niet
    // buiten de zoekresultaten.
    const masters = new Map();
    for (const r of data.results || []) if (r.master_id) masters.set(r.master_id, (masters.get(r.master_id) || 0) + 1);
    const master = [...masters.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
    if (title && master) {
      onStatus(`Alle cd-versies van ${artist} – ${title} bekijken`);
      const v = await discogsApi(`/masters/${master}/versions`, { format: "CD", per_page: 100 }).catch(() => ({ versions: [] }));
      log(`Alle versies van het album (master ${master}): ${(v.versions || []).length}.`);
      const catnos = active.filter((c) => c.type === "catno").map((c) => norm(c.text));
      const made = norm(active.find((c) => c.field === "made_in")?.text || "").replace(/^MADEIN/, "");
      for (const ver of v.versions || []) {
        if (!/CD/i.test(`${ver.format || ""} ${(ver.major_formats || []).join(" ")}`)) continue;
        const cn = norm(ver.catno);
        let w = 0.4;
        if (cn && catnos.some((x) => x === cn || (Math.min(x.length, cn.length) >= 6 && levenshtein(x, cn) <= 1))) w += 2;
        if (made && norm(ver.country).includes(made)) w += 0.5;
        hit(ver.id, w);
      }
    }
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
  sortResults(out);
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
  const cls = sure === "feit" ? "" : sure === "twijfel" || sure === "onbevestigd" ? "err" : "muted";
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
    if (c.type === "labeltext") { rows.push(factRow("Tekst op het label", c.text, "gelezen", "PaddleOCR, letterlijk")); continue; }
    const name = { label: "Label", rights: "Rechtenorganisatie", made_in: "Land van herkomst" }[c.field] || CodeTypes[c.type] || c.type;
    rows.push(factRow(name, c.text, c.unconfirmed ? "onbevestigd" : "feit", `${c.source}, lokaal gelezen`));
  }
  const sureCodes = info.codes.filter((c) => !c.unconfirmed);
  const plant = plantOf(sureCodes);
  if (plant) rows.push(factRow("Persfabriek", plant.name, "waarschijnlijk", `afgeleid uit "${plant.from}"`));
  const hasIfpi = sureCodes.some((c) => /IFPI/i.test(c.text));
  if (hasIfpi) rows.push(factRow("Periode", "na ± 1994 (heeft IFPI-codes)", "waarschijnlijk", "IFPI-codes bestaan sinds 1994"));
  else if (sureCodes.some((c) => c.type === "matrix")) rows.push(factRow("Periode", "mogelijk vóór ± 1995 (geen IFPI-code gelezen)", "twijfel", "IFPI-codes bestaan sinds 1994"));
  if (best) {
    const rel = best.rel;
    rows.push(factRow("Uitgave", `${relLabel(rel)}, ${rel.country || "?"} ${rel.released || rel.year || ""}`, best.score >= 80 ? "waarschijnlijk" : "twijfel", `Discogs ${rel.id} (${best.score}%)`));
  }
  $("cd-facts").innerHTML = rows.join("") || `<tr><td colspan="4" class="muted">Nog geen gegevens.</td></tr>`;
  $("cd-summary").textContent = summaryText(f, info, best, plant);
  $("cd-doubts").innerHTML = (info.doubts || []).map((t) => `<div class="err" style="margin-bottom:4px">⚠ ${esc(t)}</div>`).join("");
  const linkable = !!r && f.discs === 1 && !info.linked;
  // Uitgaven van een ander album (artiest of titel klopt niet met het label) staan
  // ingeklapt onder één regel; ze zijn alleen ter controle.
  const same = info.results.filter((x) => !x.otherAlbum);
  const other = info.results.filter((x) => x.otherAlbum);
  const shown = (same.length ? same : other).filter((x, i) => x.score >= 15 || x.ripHint || i < 3);
  const otherRow = same.length && other.length
    ? `<tr><td colspan="4"><a href="#" data-other="1" class="muted">${showOther ? "▾" : "▸"} ${other.length} uitgave${other.length > 1 ? "n" : ""} van een ander album (andere artiest of titel dan op het label) ${showOther ? "verbergen" : "tonen"}</a></td></tr>`
    : "";
  const row = (x) => {
      const rel = x.rel;
      const why = [
        ...(x.details || []).filter((m) => !m.info && m.sim >= 0.95).map((m) => `✓ ${m.code.text}`),
        ...(x.details || []).filter((m) => !m.info && m.sim >= 0.85 && m.sim < 0.95 && m.matchedValue).map((m) => `≈ ${m.code.text} (${m.matchedValue})`),
        ...(x.details || []).filter((m) => !m.info && !m.absent && !m.code.unconfirmed && m.sim < 0.85 && m.code.type !== "artist" && m.code.type !== "title").map((m) => `✗ ${m.code.text}`),
        x.ripHint ? `💿 ${x.ripHint}` : "",
        x.tie ? `= gelijk met ${x.tie - 1} andere` : "",
      ].filter(Boolean).join(" · ");
      const btn = info.linked === rel.id ? "✓ gekoppeld" : linkable ? `<button data-link="${rel.id}">Dit is mijn cd</button>` : "";
      return `<tr${x.otherAlbum && same.length ? ' class="muted"' : ""}><td class="num"><b>${x.score}%</b></td><td><a href="#" data-open="${rel.id}">${esc(relArtist(rel))} – ${esc(rel.title)}</a><br><span class="muted">${esc(relLabel(rel))} · ${esc(rel.country || "?")} ${esc(rel.released || rel.year || "")}</span></td><td style="font-size:12px">${esc(why)}</td><td>${btn}</td></tr>`;
  };
  $("cd-cands").innerHTML = shown.map(row).join("") + otherRow + (showOther && same.length ? other.map(row).join("") : "") || `<tr><td colspan="4" class="muted">${info.state === "busy" ? "Zoeken…" : "Nog geen uitgaven gevonden."}</td></tr>`;
  // Tijdens lezen en zoeken geen andere acties: dat leidt af.
  $("cd-again").disabled = cdBusy;
  $("cd-next").disabled = cdBusy;
  $("cd-notfound").disabled = cdBusy || !linkable;
  $("cd-folder").disabled = cdBusy || !info.dir && !(r && r.image_dir);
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
    if (best.tie) {
      parts.push(`Het album is ${relArtist(rel)} – ${rel.title}. Welke uitgave (persing) het precies is, staat nog niet vast: ${best.tie} uitgaven passen even goed.`);
      if (plant) parts.push(`Geperst bij ${plant.name}.`);
      if (info.linked) parts.push("Gekoppeld: de bestanden zijn getagd en hernoemd.");
      if (!r && info.state === "done") parts.push("Deze cd is niet geript (scannen zonder rip), dus koppelen kan hier niet.");
      return parts.join(" ");
    }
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
    { id: "paddle", label: "Speelkant lezen met PaddleOCR", secs: 8 },
    { id: "model", label: "Leesmodel laden (eerste keer enkele minuten)", secs: 60 },
    { id: "play1", label: "Speelkant lezen, regel voor regel", secs: 30 },
    { id: "play2", label: "Speelkant lezen, op zijn kop", secs: 10 },
    { id: "play3", label: "Speelkant ter controle nog eens lezen", secs: 10 },
    ...[1, 2, 3, 4].map((n) => ({ id: "ring" + n, label: `Ring op de labelkant lezen (${n}/4)`, secs: 10 })),
    { id: "labelocr", label: "Labelkant lezen met PaddleOCR", secs: 8 },
    ...[1, 2, 3].map((n) => ({ id: "label" + n, label: `Labelkant lezen met het leesmodel (${n}/3)`, secs: 12 })),
    { id: "search", label: "Zoeken op Discogs", secs: 25 },
    { id: "verify", label: "Bekende matrixcodes van dit album vergelijken", secs: 10 },
  ]);
  const rr = new RingReader();
  let lines = null;
  // Het leesmodel laden op de achtergrond, terwijl PaddleOCR al leest.
  const modelReady = (async () => {
    const st = await invoke("ollama_status");
    if (!st.running || !st.model) throw new Error(st.message);
    await invoke("ollama_load");
  })();
  modelReady.catch(() => {});
  const hasMatrixIn = (codes) => codes.some((c) => c.type === "matrix" && !c.unconfirmed);
  const hasMatrix = () => hasMatrixIn(info.codes);
  try {
    // 1. PaddleOCR (snel, verzint niets) op de rechtgezette regels van de speelkant, op
    //    twee schalen; niets gevonden, dan ook gespiegeld (PDO).
    cdSteps.step("paddle");
    let a, b, mirrorWorks = false;
    try {
      [a, b] = await ringLines(sp.play, [{ pxPerMm: 22 }, { pxPerMm: 28, maxW: 1400 }]);
      a.tag = "a"; b.tag = "b";
      lines = [a, b];
      log(`Speelkant: ${a.lines} tekstregel(s) gevonden in de ring.`);
      let p = (await rr.paddle(a, "speelkant", false)) + (await rr.paddle(b, "speelkant", false));
      if (!p) {
        p = (await rr.paddle(a, "speelkant", true)) + (await rr.paddle(b, "speelkant", true));
        mirrorWorks = p > 0;
      }
      log(`PaddleOCR: ${p} lezing(en) op de speelkant${p ? ": " + [...new Set(rr.reads.map((r) => r.text))].slice(0, 5).join(" | ") : ""}.`);
    } catch (e) {
      log(`PaddleOCR werkte niet: ${e.message || e}`);
    }
    info.codes = confirmCodes(rr.reads);
    renderCd(k);
    // 2. Het leesmodel: nodig voor het label, en voor de speelkant alleen als PaddleOCR
    //    daar geen matrixcode twee keer gelijk las.
    cdSteps.step("model");
    let modelOk = true;
    try {
      await modelReady;
    } catch (e) {
      modelOk = false;
      info.doubts.push(`Het leesmodel (Ollama) is niet beschikbaar: ${e.message || e}. Alleen PaddleOCR is gebruikt; het label is niet gelezen.`);
    }
    if (modelOk && a && !hasMatrix()) {
      try {
        let n = 0;
        const each = a.each.slice(0, 8);
        const m = mirrorWorks;
        for (const [i, l] of each.entries()) n += await rr.read(m ? l.mirrored : l.plain, "speelkant", m, () => cdSteps.step("play1", `Speelkant lezen, regel ${i + 1} van ${each.length}`), `a${i}`);
        n += await rr.read(m ? a.mirroredTurned : a.turned, "speelkant", m, () => cdSteps.step("play2", "Speelkant lezen, op zijn kop"));
        if (!n && !m) {
          for (const [i, img] of [a.mirrored, a.mirroredTurned].entries()) n += await rr.read(img, "speelkant", true, () => cdSteps.step("play2", `Speelkant gespiegeld lezen (${i + 1}/2)`));
          mirrorWorks = n > 0;
        }
        await rr.read(mirrorWorks ? b.mirrored : b.plain, "speelkant", mirrorWorks, () => cdSteps.step("play3", "Speelkant ter controle nog eens lezen"));
        rr.summary("speelkant");
      } catch (e) {
        info.doubts.push(`De speelkant kon niet gelezen worden: ${e.message || e}`);
      }
    } else if (hasMatrix()) {
      log("Speelkant: PaddleOCR las de matrixcode twee keer gelijk; het leesmodel hoeft de speelkant niet te lezen.");
    }
    if (!rr.reads.length) info.doubts.push("Op de speelkant is niets gelezen.");
    info.codes = confirmCodes(rr.reads);
    renderCd(k);
    if (sp.label) {
      {
        try {
          // De ring door het plastic van de labelkant: PaddleOCR altijd (snel), op twee
          // schalen; het leesmodel alleen als er dan nog geen matrixcode vaststaat.
          const [l, l2] = await ringLines(sp.label, [{ pxPerMm: 22 }, { pxPerMm: 28, maxW: 1400 }]);
          l.tag = "l"; l2.tag = "m";
          await rr.paddle(l, "labelkant (ring)", false).catch(() => 0);
          await rr.paddle(l2, "labelkant (ring)", false).catch(() => 0);
          if (!modelOk || hasMatrixIn(confirmCodes(rr.reads))) throw new Error("klaar");
          const views = (img, mirror) => (mirror ? [[img.mirrored, true], [img.mirroredTurned, true]] : [[img.plain, false], [img.turned, false]]);
          for (const [i, [img, m]] of [...views(l, false), ...views(l, true)].entries()) await rr.read(img, "labelkant (ring)", m, () => cdSteps.step("ring" + (i + 1)));
          rr.summary("labelkant (ring)");
        } catch (_) { /* alleen ter bevestiging */ }
        info.codes = confirmCodes(rr.reads);
        renderCd(k);
      }
      // Het label: eerst PaddleOCR (alle tekst), het leesmodel alleen als terugval.
      cdSteps.step("labelocr");
      try {
        info.labelText = await readLabelPaddle(sp.label);
        log(`PaddleOCR labelkant: ${info.labelText.map((x) => x.text).join(" | ")}`);
      } catch (e) {
        info.labelText = [];
        log(`PaddleOCR labelkant werkte niet: ${e.message || e}`);
      }
      const pc = labelPaddleCodes(info.labelText);
      const enough = info.labelText.length >= 3 && pc.some((c) => c.type === "catno");
      for (const c of pc) info.codes.push({ ...c, confidence: "low", unconfirmed: true, source: "labelkant (PaddleOCR), 1× gelezen" });
      if (modelOk && !enough) try {
        const lab = await readLabelSide(sp.label, (i) => cdSteps.step("label" + (i + 1)));
        // Wat het leesmodel las en ook letterlijk in de PaddleOCR-tekst staat, is bevestigd.
        for (const c of lab.codes) {
          if (c.unconfirmed && inLabelText(info.labelText, c.text)) {
            c.unconfirmed = false; c.confidence = "high"; c.source = "labelkant, leesmodel én PaddleOCR";
          }
        }
        info.codes = info.codes.filter((x) => !(x.engine === "paddle" && lab.codes.some((c) => c.type === x.type && !c.unconfirmed && sameText(c.text, x.text))));
        info.codes.push(...lab.codes);
        info.doubts.push(...lab.doubts);
      } catch (e) {
        info.doubts.push(`De labelkant kon niet gelezen worden: ${e.message || e}`);
      }
      // Een PaddleOCR-catalogusnummer dat het leesmodel ook zo las: feit.
      for (const c of info.codes) {
        if (c.engine === "paddle" && c.unconfirmed && info.codes.some((o) => o !== c && o.engine !== "paddle" && o.type === c.type && sameText(o.text, c.text))) {
          c.unconfirmed = false; c.confidence = "high"; c.source = "labelkant, leesmodel én PaddleOCR";
        }
      }
      if (info.labelText.length) info.codes.push({ type: "labeltext", text: info.labelText.map((x) => x.text).join(" · "), lines: info.labelText.map((x) => x.text), big: [...info.labelText].filter((x) => /^[^\d]{3,}$/.test(x.text) && !/^(COMPACT|DISC|DIGITAL AUDIO|STEREO|MONO|ADD|DDD|AAD)$/i.test(x.text.trim()) && !/BIEM|GEMA|STEMRA|MCPS|SACEM|RIGHTS|MADE IN|INC\.?$|LTD/i.test(x.text)).sort((a, b) => b.box.h - a.box.h).slice(0, 2).sort((a, b) => a.box.y - b.box.y).map((x) => x.text), confidence: "high", source: "labelkant (PaddleOCR)" });
      renderCd(k);
    }
    info.codes = collapseVariants(info.codes);
    if (!info.codes.some((c) => c.type === "matrix" && !c.unconfirmed)) info.doubts.push("Op de speelkant is geen matrixcode betrouwbaar (twee keer gelijk) gelezen. Scan de speelkant eventueel opnieuw.");
    if (info.codes.some((c) => c.unconfirmed)) info.doubts.push("Wat maar één keer gelezen is, staat als onbevestigd in de lijst. Het telt alleen mee als het precies op een uitgave staat.");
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
    const mcn = cdFacts[k] && cdFacts[k].disc && cdFacts[k].disc.mcn;
    info.results = await findReleases(info.codes, ripCands, (t) => ($("cd-progress-text").textContent = t), mcn);
    // Gelijkspel? Dan de bekende matrixcodes van die uitgaven laten herkennen op de
    // speelkant. Een code telt alleen als het model hem twee keer kiest (op twee
    // verschillende uitsneden) én hij lijkt op wat het model zelf vrij las.
    if (lines && tiedResults(info.results).length > 1) {
      cdSteps.step("verify");
      const got = await verifyKnownCodes(info.results, lines, rr.reads);
      if (got) {
        info.codes.push(got);
        rescore(info.results, info.codes, mcn);
        renderCd(k);
      }
    }
    applyTie(info);
    // Wat PaddleOCR of het leesmodel maar één keer las en letterlijk zo bij de gekozen
    // uitgave staat, is daarmee bevestigd. Artiest en titel die letterlijk op het label
    // staan, komen als feit in de lijst.
    const top1 = info.results[0];
    if (top1 && top1.score >= 50 && !top1.tie) {
      const rel = top1.rel;
      const vals = { catno: (rel.labels || []).map((l) => l.catno), label_code: (rel.identifiers || []).filter((i) => /label code/i.test(i.type)).map((i) => i.value), artist: (rel.artists || []).map((a) => a.name.replace(/\s*\(\d+\)$/, "")), title: [rel.title] };
      vals.matrix = (rel.identifiers || []).filter((i) => /matrix|runout/i.test(i.type)).map((i) => i.value);
      for (const c of info.codes) {
        if (!c.unconfirmed || !vals[c.type]) continue;
        // Een matrixcode alleen bij precies dezelfde tekens (minstens 8), niet bij "bijna".
        if (c.type === "matrix") {
          if (norm(c.text).length >= 8 && vals.matrix.some((v) => norm(v).includes(norm(c.text)))) { c.unconfirmed = false; c.confidence = "high"; c.source += "; staat precies zo bij de uitgave op Discogs"; }
          continue;
        }
        if (vals[c.type].some((v) => sameText(v, c.text))) { c.unconfirmed = false; c.confidence = "high"; c.source += "; staat letterlijk zo bij de uitgave op Discogs"; }
      }
      info.codes = collapseVariants(info.codes);
      const lt = info.codes.find((c) => c.type === "labeltext");
      for (const t of ["artist", "title"]) {
        if (!lt || info.codes.some((c) => c.type === t && !c.unconfirmed)) continue;
        const v = vals[t].find((x) => inLabelText(lt.lines, x));
        if (v) info.codes.push({ type: t, text: v, confidence: "high", source: "labelkant (PaddleOCR): staat letterlijk op het label en bij de uitgave" });
      }
      renderCd(k);
    }
    // Rust de beste uitgave op een matrixcode, dan kunnen versies met hetzelfde
    // catalogusnummer waarvan Discogs geen matrixcode kent, niet worden uitgesloten.
    const best = info.results[0];
    if (best && !best.tie && best.score >= 50) {
      const cn = (r) => (r.labels || []).map((l) => norm(l.catno));
      const sib = info.results.filter((x) => x !== best && cn(x.rel).some((c) => cn(best.rel).includes(c)) && !(x.rel.identifiers || []).some((i) => /matrix|runout/i.test(i.type)));
      if (sib.length) {
        best.score = Math.min(best.score, 85);
        for (const x of sib) x.score = Math.min(x.score, 75);
        sortResults(info.results);
        info.doubts.push(`${sib.length} andere versie(s) met hetzelfde catalogusnummer hebben op Discogs geen matrixcode (${[...new Set(sib.map((x) => x.rel.country).filter(Boolean))].join(", ")}). Die zijn niet uit te sluiten; daarom niet hoger dan 85%.`);
      }
    }    if (top && top.score < 50) info.doubts.push("Geen uitgave komt sterk overeen met de codes.");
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
  const o = e.target.closest("a[data-other]");
  if (o) {
    e.preventDefault();
    showOther = !showOther;
    return renderCd();
  }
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
