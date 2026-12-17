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
    this.pool = []; // alle lezingen, ook half goede: aanwijzingen om tussen Discogs-versies te kiezen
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
      this.pool.push({ text, from: `${side}, leesmodel` });
      n++;
    }
    return n;
  }
  /** PaddleOCR (gewone tekstherkenning, verzint niets) op elke regel, gewoon en 180°
   *  gedraaid. Telt als aparte, onafhankelijke lezing. */
  /** PaddleOCR (gewone tekstherkenning, verzint niets) op elke regel, in alle vier de
   *  standen: gewoon, op zijn kop, gespiegeld (speelkant: de tekst staat vanaf die kant
   *  in spiegelschrift) en gespiegeld op zijn kop. Per regel telt de stand met de hoogste
   *  zekerheid; die is een aparte, onafhankelijke lezing. */
  async paddle(set, side) {
    let n = 0;
    for (const [i, l] of set.each.slice(0, 10).entries()) {
      let best = null;
      try {
        const views = [[l.plain, false], [l.turned, false], [l.mirrored, true], [await flipV(l.plain), true]];
        for (const [img, mirror] of views) {
          const res = await Paddle.read(img);
          const text = res.text.replace(/\s+/g, " ").trim();
          if (norm(text).length < 4 || looksInvented(text)) continue;
          if (!best || res.conf > best.conf) best = { text, conf: res.conf, mirror };
        }
      } catch (e) {
        this.failed.push(`PaddleOCR: ${e.message || e}`);
        return n;
      }
      if (!best || best.conf < 0.5) continue;
      const { text, conf, mirror } = best;
      this.pool.push({ text, from: `${side}${mirror ? " gespiegeld" : ""}, PaddleOCR ${Math.round(conf * 100)}%` });
      if (conf < 0.8 || /[^\x20-\x7E]/.test(text)) continue;
      const type = /IFPI\s*L/i.test(text) ? "mastering_sid" : /IFPI/i.test(text) ? "mould_sid" : /^LC\s*\d/i.test(text) ? "label_code" : /\d/.test(text) ? "matrix" : "other";
      this.reads.push({ type, text, mirror, who: this.who++, side: `${side} (PaddleOCR)`, line: `${set.tag}${i}`, engine: "paddle" });
      n++;
    }
    return n;
  }
  summary(side) {
    const mine = this.reads.filter((r) => r.side === side);
    log(`${side}: ${mine.length} lezing(en)${mine.length ? ": " + [...new Set(mine.map((r) => r.text))].slice(0, 6).join(" | ") : ""}${this.failed.length ? `; ${this.failed.length} stuk(ken) mislukt (${this.failed[0]})` : ""}.`);
  }
}

/** Beeld verticaal spiegelen (= gespiegeld én op zijn kop). */
async function flipV(b64) {
  const im = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
  const c = document.createElement("canvas");
  c.width = im.width; c.height = im.height;
  const x = c.getContext("2d");
  x.translate(0, c.height); x.scale(1, -1);
  x.drawImage(im, 0, 0);
  im.close();
  return c.toDataURL("image/jpeg", 0.92).split(",")[1];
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
      const all = (await Paddle.readAll(c)).filter((x) => x.conf >= 0.5 && norm(x.text).length >= 2 && !looksInvented(x.text));
      const score = all.reduce((a, x) => a + x.conf * norm(x.text).length, 0);
      if (!best || score > best.score) best = { score, lines: all, rot };
    }
  } finally {
    d.bmp.close();
  }
  const lines = best ? best.lines : [];
  lines.rot = best ? best.rot : 0;
  return lines;
}

/** PNG zonder pHYs (canvas.toBlob) krijgt de resolutie terug, anders weet de app bij
 *  het opnieuw lezen niet hoeveel pixels een millimeter is. */
function pngWithDpi(b, dpi) {
  const crcTable = pngWithDpi.t || (pngWithDpi.t = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  }));
  const ppm = Math.round(dpi / 0.0254);
  const chunk = new Uint8Array(21);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
  let c = 0xFFFFFFFF;
  for (let i = 4; i < 17; i++) c = crcTable[(c ^ chunk[i]) & 0xFF] ^ (c >>> 8);
  dv.setUint32(17, (c ^ 0xFFFFFFFF) >>> 0);
  const at = 8 + 25; // na de handtekening en IHDR
  const out = new Uint8Array(b.length + 21);
  out.set(b.subarray(0, at)); out.set(chunk, at); out.set(b.subarray(at), at + 21);
  return out;
}

/** Zet de labelscan zelf recht (geen tweede bestand): draait de volle scan om het
 *  midden van de cd en overschrijft het bestand verliesvrij als PNG. Geeft het pad. */
async function saveLabelUpright(path, rot) {
  const r = ((rot % 360) + 360) % 360;
  if (Math.min(r, 360 - r) < 0.5) return path;
  const { bytes, bmp } = await loadScan(path);
  try {
    const dpi = readDpi(bytes) || settings.scan_dpi || 1200;
    const { x, y } = singleDisc(bmp, dpi / 25.4);
    const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = "high";
    ctx.translate(x, y); ctx.rotate(r * Math.PI / 180); ctx.translate(-x, -y);
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
    c.width = c.height = 0;
    const png = pngWithDpi(new Uint8Array(await blob.arrayBuffer()), dpi);
    return await invoke("scan_write", png, { headers: { "x-path": encodeURIComponent(path) } });
  } finally {
    bmp.close();
  }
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
  const texts = answers.flatMap((a) => LABEL_FIELDS.map((f) => String(a[f] || "").trim()).filter((v) => norm(v).length >= 2 && !looksInvented(v)).map((text) => ({ text, from: "labelkant, leesmodel" })));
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
    let t = type[f] || "other";
    // Een "labelcode" zonder LC ervoor (zoals "CPCD 71363") is geen labelcode maar een
    // persingscode: als tekst op het label bewaren, niet als labelcode vergelijken.
    if (f === "label_code" && !/^\s*LC\s?-?\s?\d/i.test(ranked[0][0])) t = "other";
    const fld = t === "other" && f === "label_code" ? "printed_code" : f;
    if (ranked[0].length >= 2) {
      codes.push({ type: t, text: ranked[0][0], confidence: "high", source: `labelkant, ${ranked[0].length}× gelijk gelezen`, field: fld });
    } else {
      for (const v of ranked.slice(0, 2)) codes.push({ type: t, text: v[0], confidence: "low", unconfirmed: true, source: "labelkant, 1× gelezen, niet bevestigd", field: fld });
      // Alleen waarschuwen als het om een herkenningsgegeven gaat: op een label staan vaak
      // meerdere namen of teksten die allemaal kloppen (CBS en Epic).
      if (ranked.length > 1 && ["artist", "title", "catno", "label_code"].includes(f)) doubts.push(`De ${what[f]} op het label is verschillend gelezen: ${ranked.slice(0, 3).map((v) => `"${v[0]}"`).join(", ")}. Kijk zelf op het label.`);
    }
  }
  return { codes, doubts, texts };
}

// ---------------------------------------------------------------- Discogs
let lastDiscogsCall = 0;
async function discogsApi(path, params = {}, tries = 0) {
  const wait = lastDiscogsCall + 1100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastDiscogsCall = Date.now();
  const url = new URL("https://api.discogs.com" + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("token", settings.discogs_token);
  // Nooit eindeloos wachten: een vraag die na 30 s geen antwoord heeft, geeft het op
  // (anders bleef het herkennen hangen).
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) }).catch((e) => {
    log(`Discogs gaf geen antwoord op ${path}: ${e.name === "TimeoutError" ? "na 30 s opgegeven" : e.message || e}`);
    throw e;
  });
  if (res.status === 429 && tries < 6) {
    await sleep(5000 * (tries + 1));
    return discogsApi(path, params, tries + 1);
  }
  if (!res.ok) throw new Error(`Discogs ${res.status}`);
  return res.json();
}

/** Zoekt kandidaten en scoort ze op de gelezen codes. */
function activeCodes(codes, mcn) {
  const active = codes.filter((c) => c.type === "labeltext" || (norm(c.text).length >= 3 && !looksInvented(c.text)));
  // De barcode uit het subkanaal van de cd is een hard gegeven.
  // Langere matrixlezingen die niet bevestigd zijn, mogen ook zoeken (een zoekvraag
  // verzint niets); hooguit vier, om Discogs niet te overvragen.
  active.filter((c) => c.type === "matrix" && c.unconfirmed && norm(c.text).length >= 8 && /\d/.test(c.text)).slice(0, 4).forEach((c) => (c.searchable = true));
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

/** Sorteren: uitgaven die een feit tegenspreekt en andere albums onderaan, verder op
 *  punten (hoeveel van hun Discogs-gegevens in de scan terugkomen). */
function sortResults(results) {
  results.sort((a, b) => (a.excluded ? 1 : 0) - (b.excluded ? 1 : 0) || (a.otherAlbum ? 1 : 0) - (b.otherAlbum ? 1 : 0) || b.score - a.score || b.points - a.points || (b.ripHint ? 1 : 0) - (a.ripHint ? 1 : 0));
}

/** Zekerheid = voorsprong van nr. 1 op nr. 2 (in punten; matrix telt 4, barcode 3,
 *  catalogusnummer 2, titel 1,5 …). */
function judge(info) {
  const ok = info.results.filter((x) => !x.excluded && !x.otherAlbum);
  const top = ok[0], next = ok[1];
  for (const x of info.results) delete x.tie;
  if (!top || top.score < 35) { info.certainty = "onzeker"; info.margin = 0; return; }
  // Voorsprong in punten op de sterkste andere uitgave (die kan door een hoger
  // percentage lager staan, maar meer bewijs hebben: dan is het twijfel).
  info.margin = next ? top.points - Math.max(...ok.slice(1).map((x) => x.points)) : top.points;
  info.certainty = info.margin >= 1.5 ? "vrijwel zeker" : info.margin >= 0.6 ? "waarschijnlijk" : "twijfel";
  if (info.certainty === "twijfel") {
    const tied = ok.filter((x) => top.points - x.points < 0.6);
    for (const x of tied) x.tie = tied.length;
  }
}

/** Aanwijzingen voor het vergelijken: alles wat gelezen is, ook half goed. */
function evidence(info, rr, labelPool, mcn) {
  return {
    facts: info.codes.filter((c) => !c.unconfirmed),
    ring: rr.pool.concat(info.codes.filter((c) => c.type !== "labeltext" && !c.field && c.type !== "artist" && c.type !== "title" && c.type !== "catno").map((c) => ({ text: c.text, from: c.source }))),
    label: labelPool.concat(info.codes.filter((c) => c.field || ["artist", "title", "catno", "label_code"].includes(c.type)).map((c) => ({ text: c.text, from: c.source }))),
    mcn: mcn && /^\d{12,13}$/.test(mcn) && !/^0+$/.test(mcn) ? mcn : "",
  };
}

async function findReleases(codes, ripCands, onStatus, mcn, ev) {
  const active = activeCodes(codes, mcn);
  const cand = new Map(); // id -> hits
  const hit = (id, w) => cand.set(id, (cand.get(id) || 0) + w);
  const queries = buildQueries(active);
  // Catalogusnummer + labelnaam van het label (beide zeker gelezen): de meest gerichte
  // zoekvraag, dus als eerste.
  const factCat = active.find((c) => c.type === "catno" && !c.unconfirmed);
  const factLabel = active.find((c) => c.field === "label" && !c.unconfirmed);
  if (factCat && factLabel && norm(labelCore(factLabel.text)).length >= 3) {
    const lab = labelCore(factLabel.text);
    onStatus(`Zoeken op Discogs: ${factCat.text} van ${lab}`);
    const data = await discogsApi("/database/search", { catno: factCat.text, label: lab, type: "release", format: "CD", per_page: 50 }).catch(() => ({ results: [] }));
    log(`Zoeken op catalogusnummer "${factCat.text}" + label "${lab}": ${(data.results || []).length} uitgaven.`);
    for (const r of data.results || []) hit(r.id, 3);
  }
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
      const s = matchRelease(rel, ev);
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
  const cls = sure === "feit" ? "" : sure === "twijfel" ? "err" : "muted";
  return `<tr><td>${esc(name)}</td><td>${esc(value)}</td><td class="${cls}">${esc(sure)}</td><td class="muted">${esc(source)}</td></tr>`;
}

/** Per uitgave: welke Discogs-gegevens kwamen terug in de scan. Bij een bijna-treffer
 *  scan en Discogs naast elkaar, met de afwijkende tekens gemarkeerd. */
function marked(text, set) {
  return [...String(text)].map((ch, i) => (set.has(i) ? `<mark>${esc(ch)}</mark>` : esc(ch))).join("");
}
function candidateWhy(x) {
  const out = [];
  if (x.excluded) out.push(`<span class="err">✗ ${esc(x.excluded)}</span>`);
  for (const f of x.fields || []) {
    if (f.absent || f.against) continue;
    if (f.summary) { out.push(`${f.credit >= 0.8 ? "✓" : f.credit > 0 ? "≈" : "✗"} ${esc(f.name)}: ${esc(f.seen)}`); continue; }
    if (f.sim >= 0.999) out.push(`✓ ${esc(f.name)} ${esc(f.value)}`);
    else if (f.sim >= 0.6 && f.seen) {
      const d = diffMarks(f.seen, f.value);
      out.push(`≈ ${esc(f.name)}: scan <code>${marked(f.seen, d.a)}</code> ↔ Discogs <code>${marked(f.value, d.b)}</code>${f.factNear ? " (de scan is zeker gelezen: ander stempel)" : ""}`);
    } else if (["matrix", "catno", "title"].includes(f.kind)) out.push(`<span class="muted">– ${esc(f.name)} ${esc(f.value)} niet teruggevonden</span>`);
  }
  if (x.ripHint) out.push(`💿 ${esc(x.ripHint)}`);
  if (x.tie) out.push(`= bijna gelijk met ${x.tie - 1} andere`);
  return out.join(" · ");
}

function renderCd(k = cdShown) {
  cdShown = k;
  const f = cdFacts[k] || {};
  const info = cdInfo[k] || { codes: [], results: [], doubts: [] };
  const r = f.result, d = f.disc;
  const top = info.results.find((x) => !x.excluded && !x.otherAlbum);
  const best = info.chosen || (top && info.certainty && info.certainty !== "onzeker" ? top : null);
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
  // Twee lagen: feiten (digitaal gelezen of twee keer gelijk) en aanwijzingen (niet
  // helemaal goed gelezen; helpen alleen kiezen tussen versies op Discogs).
  const hintRows = [];
  for (const c of info.codes) {
    if (c.type === "labeltext") { hintRows.push(factRow("Tekst op het label", c.text, "aanwijzing", "PaddleOCR, letterlijk")); continue; }
    const name = { label: "Label", rights: "Rechtenorganisatie", made_in: "Land van herkomst", printed_code: "Code op het label" }[c.field] || CodeTypes[c.type] || c.type;
    if (c.unconfirmed) hintRows.push(factRow(name, c.text, "aanwijzing", `${c.source}, lokaal gelezen`));
    else rows.push(factRow(name, c.text, "feit", `${c.source}, lokaal gelezen`));
  }
  const sureCodes = info.codes.filter((c) => !c.unconfirmed);
  const plant = plantOf(sureCodes);
  if (plant) rows.push(factRow("Persfabriek", plant.name, "waarschijnlijk", `afgeleid uit "${plant.from}"`));
  const hasIfpi = sureCodes.some((c) => /IFPI/i.test(c.text));
  if (hasIfpi) rows.push(factRow("Periode", "na ± 1994 (heeft IFPI-codes)", "waarschijnlijk", "IFPI-codes bestaan sinds 1994"));
  else if (sureCodes.some((c) => c.type === "matrix")) rows.push(factRow("Periode", "mogelijk vóór ± 1995 (geen IFPI-code gelezen)", "twijfel", "IFPI-codes bestaan sinds 1994"));
  if (best) {
    const rel = best.rel;
    rows.push(factRow("Uitgave", `${relLabel(rel)}, ${rel.country || "?"} ${rel.released || rel.year || ""}`, info.certainty === "vrijwel zeker" || info.certainty === "waarschijnlijk" ? info.certainty : "twijfel", `Discogs ${rel.id}: ${info.certainty || "?"}, ${best.score}% van de gegevens teruggevonden, ${(info.margin || 0).toFixed(1)} punt voor op nr. 2`));
  }
  if (hintRows.length) rows.push(`<tr><td colspan="4" class="muted" style="padding-top:10px"><b>Aanwijzingen</b>: niet helemaal goed gelezen. Bewijzen niets over de cd, maar helpen kiezen tussen de versies op Discogs (sluiten nooit iets uit).</td></tr>`, ...hintRows);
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
      const why = candidateWhy(x);
      const btn = info.linked === rel.id ? "✓ gekoppeld" : linkable ? `<button data-link="${rel.id}">Dit is mijn cd</button>` : "";
      return `<tr${x.otherAlbum && same.length ? ' class="muted"' : ""}><td class="num"><b>${x.score}%</b></td><td><a href="#" data-open="${rel.id}">${esc(relArtist(rel))} – ${esc(rel.title)}</a><br><span class="muted">${esc(relLabel(rel))} · ${esc(rel.country || "?")} ${esc(rel.released || rel.year || "")}</span></td><td style="font-size:12px">${why}</td><td>${btn}</td></tr>`;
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
    if (best.tie && !info.chosen) {
      parts.push(`Het album is ${relArtist(rel)} – ${rel.title}. Welke uitgave (persing) het precies is, staat nog niet vast: ${best.tie} uitgaven passen even goed.`);
      if (plant) parts.push(`Geperst bij ${plant.name}.`);
      if (info.linked) parts.push("Gekoppeld: de bestanden zijn getagd en hernoemd.");
      if (!r && info.state === "done") parts.push("Deze cd is niet geript (scannen zonder rip), dus koppelen kan hier niet.");
      return parts.join(" ");
    }
    const sure = { "vrijwel zeker": "Vrijwel zeker", waarschijnlijk: "Waarschijnlijk" }[info.certainty] || "Mogelijk";
    const lead = info.margin ? ` Voorsprong op nr. 2: ${info.margin.toFixed(1)} punt.` : "";
    parts.push(`${sure} is dit de uitgave ${relLabel(rel)} uit ${rel.country || "onbekend land"} (${rel.released || rel.year || "jaar onbekend"}): ${best.score}% van wat Discogs over deze uitgave weet, komt terug in de scan.${lead}`);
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
    { id: "ring1", label: "Ring op de labelkant lezen met PaddleOCR", secs: 5 },
    { id: "labelocr", label: "Labelkant lezen met PaddleOCR", secs: 8 },
    ...[1, 2, 3].map((n) => ({ id: "label" + n, label: `Labelkant lezen met het leesmodel (${n}/3)`, secs: 12 })),
    { id: "search", label: "Zoeken op Discogs en vergelijken", secs: 25 },
  ]);
  const rr = new RingReader();
  const labelPool = [];
  // Het leesmodel pas laden als het nodig is (meestal niet).
  const modelReady = async () => {
    const st = await invoke("ollama_status");
    if (!st.running || !st.model) throw new Error(st.message);
    await invoke("ollama_load");
  };
  const hasMatrixIn = (codes) => codes.some((c) => c.type === "matrix" && !c.unconfirmed);
  const hasMatrix = () => hasMatrixIn(info.codes);
  try {
    // 1. PaddleOCR (snel, verzint niets) op de rechtgezette regels van de speelkant, op
    //    twee schalen, in alle standen (ook gespiegeld).
    cdSteps.step("paddle");
    let a, b, mirrorWorks = false;
    try {
      [a, b] = await ringLines(sp.play, [{ pxPerMm: 22 }, { pxPerMm: 28, maxW: 1400 }]);
      a.tag = "a"; b.tag = "b";
      log(`Speelkant: ${a.lines} tekstregel(s) gevonden in de ring.`);
      const p = (await rr.paddle(a, "speelkant")) + (await rr.paddle(b, "speelkant"));
      mirrorWorks = rr.reads.some((r) => r.mirror);
      log(`PaddleOCR: ${p} lezing(en) op de speelkant${p ? ": " + [...new Set(rr.reads.map((r) => r.text))].slice(0, 5).join(" | ") : ""}.`);
    } catch (e) {
      log(`PaddleOCR werkte niet: ${e.message || e}`);
    }
    info.codes = confirmCodes(rr.reads);
    renderCd(k);
    // 2. Het leesmodel (traag) alleen als PaddleOCR op de speelkant helemaal geen code
    //    vond: elke PaddleOCR-lezing telt als aanwijzing, ook een half goede.
    let modelOk = null;
    const needModel = async () => {
      if (modelOk !== null) return modelOk;
      cdSteps.step("model");
      try {
        await modelReady();
        modelOk = true;
      } catch (e) {
        modelOk = false;
        info.doubts.push(`Het leesmodel (Ollama) is niet beschikbaar: ${e.message || e}. Alleen PaddleOCR is gebruikt.`);
      }
      return modelOk;
    };
    const paddleCode = rr.pool.some((p) => /^speelkant/.test(p.from) && norm(p.text).length >= 8 && /\d/.test(p.text));
    if (a && !hasMatrix() && !paddleCode && (await needModel())) {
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
    } else if (paddleCode || hasMatrix()) {
      log("Speelkant: PaddleOCR vond een code; het leesmodel hoeft de speelkant niet te lezen.");
    }
    if (!rr.reads.length) info.doubts.push("Op de speelkant is niets gelezen.");
    info.codes = confirmCodes(rr.reads);
    renderCd(k);
    if (sp.label) {
      {
        try {
          // De ring door het plastic van de labelkant: PaddleOCR altijd (snel), op twee
          // schalen; het leesmodel alleen als er dan nog geen matrixcode vaststaat.
          cdSteps.step("ring1");
          const [l, l2] = await ringLines(sp.label, [{ pxPerMm: 22 }, { pxPerMm: 28, maxW: 1400 }]);
          l.tag = "l"; l2.tag = "m";
          await rr.paddle(l, "labelkant (ring)").catch(() => 0);
          await rr.paddle(l2, "labelkant (ring)").catch(() => 0);
          // Het leesmodel leest de ring niet meer: te traag voor wat het toevoegt.
        } catch (_) { /* alleen ter bevestiging */ }
        info.codes = confirmCodes(rr.reads);
        renderCd(k);
      }
      // Het label: eerst PaddleOCR (alle tekst), het leesmodel alleen als terugval.
      cdSteps.step("labelocr");
      try {
        const allLines = await readLabelPaddle(sp.label);
        labelPool.push(...allLines.map((x) => ({ text: x.text, from: `labelkant, PaddleOCR ${Math.round(x.conf * 100)}%` })));
        info.labelText = allLines.filter((x) => x.conf >= 0.8);
        log(`PaddleOCR labelkant: ${info.labelText.map((x) => x.text).join(" | ")}`);
        // Het label rechtgezet opslaan in hetzelfde bestand (Bas: geen tweede afbeelding).
        if (allLines.length && allLines.rot) {
          try {
            const np = await saveLabelUpright(sp.label, allLines.rot);
            if (np && np !== sp.label) sp.label = np;
            log(`Labelkant rechtgezet opgeslagen (${(((allLines.rot % 360) + 360) % 360).toFixed(1)}°).`);
          } catch (e) { log(`Labelkant rechtzetten lukte niet: ${e.message || e}`); }
        }
      } catch (e) {
        info.labelText = [];
        log(`PaddleOCR labelkant werkte niet: ${e.message || e}`);
      }
      const pc = labelPaddleCodes(info.labelText);
      const enough = info.labelText.length >= 3;
      for (const c of pc) info.codes.push({ ...c, confidence: "low", unconfirmed: true, source: "labelkant (PaddleOCR), 1× gelezen" });
      if (!enough && (await needModel())) try {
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
        labelPool.push(...lab.texts);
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
    if (info.codes.some((c) => c.unconfirmed)) info.doubts.push("Wat niet zeker gelezen is, staat bij de aanwijzingen. Dat helpt alleen kiezen tussen de versies op Discogs en sluit niets uit.");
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
    const ev = evidence(info, rr, labelPool, mcn);
    log(`Aanwijzingen: ${ev.ring.length} lezing(en) van de ring, ${ev.label.length} van het label${ev.mcn ? ", barcode " + ev.mcn : ""}.`);
    info.results = await findReleases(info.codes, ripCands, (t) => ($("cd-progress-text").textContent = t), mcn, ev);
    judge(info);
    // Wat maar één keer gelezen is en letterlijk zo bij de gekozen uitgave staat, is
    // daarmee bevestigd (komt bij de feiten).
    const top1 = info.results[0];
    if (top1 && (info.certainty === "vrijwel zeker" || info.certainty === "waarschijnlijk")) {
      const rel = top1.rel;
      const vals = { catno: (rel.labels || []).map((l) => l.catno), label_code: (rel.identifiers || []).filter((i) => /label code/i.test(i.type)).map((i) => i.value), artist: (rel.artists || []).map((a) => a.name.replace(/\s*\(\d+\)$/, "")), title: [rel.title] };
      vals.matrix = (rel.identifiers || []).filter((i) => /matrix|runout/i.test(i.type)).map((i) => i.value);
      for (const c of info.codes) {
        if (!c.unconfirmed || !vals[c.type]) continue;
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
      // Versies met hetzelfde catalogusnummer waarvan Discogs geen matrixcode kent: niet
      // uit te sluiten. Alleen melden.
      const cn = (r) => (r.labels || []).map((l) => norm(l.catno));
      const sib = info.results.filter((x) => x !== top1 && cn(x.rel).some((c) => cn(rel).includes(c)) && !(x.rel.identifiers || []).some((i) => /matrix|runout/i.test(i.type)));
      if (sib.length) info.doubts.push(`${sib.length} andere versie(s) met hetzelfde catalogusnummer hebben op Discogs geen matrixcode (${[...new Set(sib.map((x) => x.rel.country).filter(Boolean))].join(", ")}). Die zijn niet helemaal uit te sluiten.`);
    }
    if (info.certainty === "twijfel") info.doubts.push(`Nr. 1 en nr. 2 liggen dicht bij elkaar (${info.margin.toFixed(1)} punt verschil). Vergelijk de aanwijzingen per uitgave rechts, of scan de speelkant opnieuw.`);
    if (info.certainty === "onzeker") info.doubts.push("Geen uitgave komt sterk overeen met wat er gelezen is.");
    renderCd(k);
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
