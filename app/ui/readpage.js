// CD-Ripper – na het scannen: het label rechtzetten (opgeslagen als PNG) en alles wat op
// de cd staat lezen met PaddleOCR (lokaal, gratis, geen taalmodel: het verzint niets).
// Vaste regels zetten elke gelezen regel in een rij van de tabel. Wat de cd zelf
// tijdens het rippen gaf (barcode, ISRC, disc-ID) staat er ook bij.

/** Per cd van het project: de ingelezen cd (read_disc) van de rip. */
const ripInfo = {};
/** Per cd: de gelezen gegevens. */
const readInfo = {};
let readShown = 0;
let readBusy = false;

const readSteps = new Steps($("read-bar"), $("read-progress-text"));

/** De rijen van de tabel, zoals Discogs ze bij een cd vermeldt. */
const READ_ROWS = [
  ["artist", "Artiest"],
  ["title", "Titel"],
  ["label", "Label"],
  ["catno", "Catalogusnummer"],
  ["barcode", "Barcode"],
  ["barcode_country", "Barcode: land van inschrijving"],
  ["label_code", "Labelcode (LC)"],
  ["rights", "Rechtenorganisatie"],
  ["made_in", "Land (Made in)"],
  ["market", "Markt (verkoopland)"],
  ["year", "Copyright (℗ / ©, jaar)"],
  ["period", "Periode"],
  ["company", "Marketed / distributed by"],
  ["credits", "Credits (produced by …)"],
  ["price_code", "Prijscode"],
  ["sparscode", "AAD / ADD / DDD"],
  ["format", "Formaat"],
  ["tracks", "Tracklijst"],
  ["matrix", "Matrix / runout"],
  ["mastering_sid", "Mastering SID-code"],
  ["mould_sid", "Mould SID-code"],
  ["plant", "Perserij / mastering"],
  ["plant_name", "Perserij (naam)"],
  ["mastering_name", "Mastering (afgeleid)"],
  ["engraved", "Gegraveerde tekens / stempelnummers"],
  ["clamp", "Klemring (kleine cijfers)"],
  ["print_code", "Drukcodes in de opdruk"],
  ["design", "Ontwerp en kleuren van de opdruk"],
  ["isrc", "ISRC"],
  ["isrc_country", "ISRC: land van de opname-eigenaar"],
  ["disc_id", "Disc-ID (AccurateRip / CDDB)"],
  ["other", "Overige tekst"],
];

/** De rijen van de kolom Cd-scan: alleen wat de persing bepaalt, in deze volgorde. */
const PRESS_ROWS = [
  ["matrix", "Matrix / runout (met suffix)"],
  ["mastering_sid", "Mastering SID (IFPI Lxxx)"],
  ["mould_sid", "Mould SID (IFPI xxxx)"],
  ["plant", "Perserij (tekst op de ring)"],
  ["plant_name", "Perserij (naam, afgeleid)"],
  ["mastering_name", "Mastering (afgeleid)"],
  ["engraved", "Gegraveerde tekens / stempelnummers"],
  ["clamp", "Klemring (kleine cijfers)"],
  ["catno", "Catalogusnummer (labelopdruk)"],
  ["label_code", "LC (labelopdruk)"],
  ["rights", "Rechtenorganisatie (labelopdruk)"],
  ["made_in", "Made in (labelopdruk)"],
  ["print_code", "Drukcodes in de opdruk"],
  ["design", "Ontwerp en kleuren van de opdruk"],
];
const PRESS_FIELDS = new Set(PRESS_ROWS.map(([f]) => f));
/** Afgeleide rijen die bij de persing horen (uit de SID-codes). */
const PRESS_DERIVED = new Set(["plant_name", "mastering_name", "plant"]);
/** Persing-rijen die van de labelopdruk komen (niet van de binnenring). */
const LABEL_PRESS = new Set(["catno", "label_code", "rights", "made_in", "print_code"]);

const RIGHTS = /\b(BIEM|GEMA|STEMRA|SACEM|SDRM|S\.?I\.?A\.?E\.?|SGAE|SABAM|JASRAC|MCPS|PRS|NCB|AKM|AUSTRO\s?MECHANA|SUISA|AEPI|APRA|AMCOS|ASCAP|BMI|HFA|CMRRA|SPA|ZAIKS|ARTISJUS|OSA|SOCAN|TEOSTO|STIM|KODA|TONO|IFPI)\b/gi;
const PLANTS = /\b(SONY\s?DADC|DADC|PDO|PMDC|PHILIPS|DUPLI\s?COLOR|SONOPRESS|ZYX|WME|WEA\s?MANUFACTURING|EMI\s?(SWINDON|UDEN)?|NIMBUS|DISCTRONICS|OPTIMAL|OPTIMES|MPO|DOCDATA|JVC|DENON|TECHNICOLOR|CINRAM|MDS|DISC\s?CENTER|EDC|POLYGRAM|MASTERED\s?BY|MASTERING|DIGITAL\s?AUDIO\s?MASTERING)\b/i;

const clean = (t) => String(t || "").replace(/\s+/g, " ").trim();
/** Alleen Latijns schrift, cijfers en leestekens: het leesmodel kent ook Chinese tekens en
 *  kiest er soms een bij twijfel (用, 血). Die horen niet op een westerse cd. */
const latin = (t) => clean(String(t || "").replace(/[^\p{Script=Latin}\p{N}\p{P}\p{Zs}℗©®+=<>|~^$&]/gu, " "));

/** Hoe sterk twee lezingen op elkaar lijken (0..1), op letters en cijfers. */
function likeness(a, b) {
  a = key(a); b = key(b);
  if (!a || !b) return 0;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.5 ? 1 : 0.6;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}
const key = (t) => clean(t).toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Labelnamen die als logo op een cd staan: de lijst bij de labelcodes plus wat vaak voorkomt. */
const KNOWN_LABELS = (() => {
  const names = new Set(["ARCADE", "GRAPEVINE", "GUARDIAN", "GOLD CASTLE", "EPIC", "COLUMBIA", "CBS", "SONY MUSIC", "VIRGIN", "ISLAND", "A&M", "RCA", "BMG", "ARISTA", "GEFFEN", "SIRE", "WEA", "WARNER BROS", "ATLANTIC", "ELEKTRA", "REPRISE", "MERCURY", "POLYDOR", "PHILIPS", "DECCA", "EMI", "PARLOPHONE", "CAPITOL", "MCA", "UNIVERSAL", "CHRYSALIS", "VANGUARD", "DINO", "TELSTAR", "K-TEL", "ZOMBA", "JIVE", "MOTOWN", "PROJECT", "ARIOLA", "HANSA", "METRONOME", "INTERCORD", "BELLAPHON", "EDEL", "ZYX", "RED BULLET", "CNR", "DURECO", "SPV", "ROADRUNNER", "NUCLEAR BLAST", "CENTURY MEDIA", "RHINO", "LEGACY", "VERVE", "BLUE NOTE", "ECM", "CHANDOS", "NAXOS", "ERATO", "TELDEC", "DEUTSCHE GRAMMOPHON", "HYPERION"]);
  const stop = /^(AUSTRIA|GERMANY|HOLLAND|MUSIC|CLASSIC|INTERNATIONAL|STEREO|DIGITAL|RECORDS|SOUND|SOUL|TRACK|ROYAL|GLOBE|ANGEL|STYLE|SESSION|SIGNATURE|MONITOR|DIAMOND|VICTORY|CHORUS|CENTRUM|IDEAL|DYNAMIC|STATUS|SUMMIT|TEMPO|TRAUM|DESIGN|SHOUT|ENCORE|FINALE|SMASH|COMMAND|CIRCUS|REQUEST|ROYAL|SPECIAL RECORD|MUSIC SHOP)$/;
  if (typeof LC_LABELS === "object") for (const v of Object.values(LC_LABELS)) for (const n of v.split(/\s*\/\s*/)) if (n.length >= 5 && !stop.test(n.toUpperCase())) names.add(n.toUpperCase());
  return [...names].map((n) => n.replace(/[^A-Z0-9]/g, "")).filter((n) => n.length >= 3);
})();
function isKnownLabel(text) {
  const k = key(text);
  if (k.length < 4 || k.length > 20 || /\d/.test(k)) return false;
  return KNOWN_LABELS.some((n) => n === k || (n.length >= 6 && Math.abs(n.length - k.length) <= 1 && likeness(n, k) >= 0.85));
}

/** Een cd-scan laden en het midden van de cd zoeken. */
async function loadDisc(path) {
  const { bytes, bmp } = await loadScan(path);
  const fileDpi = readDpi(bytes);
  const pxPerMm = (fileDpi >= 150 ? fileDpi : settings.scan_dpi || 1200) / 25.4;
  // Scan Binnenring: alleen het midden van de cd, geen hele schijf om te zoeken. Het midden
  // precies bepalen op de rand van het middengat.
  if (/binnenring-/i.test(String(path))) return { bmp, bytes, dpi: pxPerMm * 25.4, pxPerMm, ...hubCenter(bmp, pxPerMm), found: true };
  return { bmp, bytes, dpi: pxPerMm * 25.4, pxPerMm, ...singleDisc(bmp, pxPerMm) };
}

/** Het midden van een scan van alleen de binnenring: het punt waar de ringen van de cd
 *  (straal 10–24 mm) het scherpst rond lopen. Eerst grof (±4 mm), dan fijn. */
function hubCenter(bmp, pxPerMm) {
  const q = 12 / pxPerMm, W = Math.round(bmp.width * q), H = Math.round(bmp.height * q), ppm = 12;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.imageSmoothingQuality = "high"; x.drawImage(bmp, 0, 0, W, H);
  const d = x.getImageData(0, 0, W, H).data;
  const g = (px, py) => { const X = Math.round(px), Y = Math.round(py); if (X < 0 || Y < 0 || X >= W || Y >= H) return 0; const i = 4 * (Y * W + X); return d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11; };
  // Hoe scherp de ringen rond dit punt zijn: het gemiddelde over alle hoeken per straal
  // (10–24 mm) wisselt sterk als het midden klopt, en vervaagt als het ernaast ligt.
  const score = (cx, cy) => {
    const prof = [];
    for (let r = 10; r <= 24; r += 0.1) {
      let sum = 0;
      for (let k = 0; k < 120; k++) { const a = (k * Math.PI) / 60; sum += g(cx + Math.cos(a) * r * ppm, cy + Math.sin(a) * r * ppm); }
      prof.push(sum / 120);
    }
    let s = 0;
    for (let i = 1; i < prof.length; i++) s += Math.abs(prof[i] - prof[i - 1]);
    return s;
  };
  let best = { x: W / 2, y: H / 2, s: -1 };
  for (const [span, step] of [[4, 0.25], [0.4, 0.05]]) {
    const bx = best.x, by = best.y;
    for (let dy = -span; dy <= span + 1e-9; dy += step) for (let dx = -span; dx <= span + 1e-9; dx += step) {
      const s = score(bx + dx * ppm, by + dy * ppm);
      if (s > best.s) best = { x: bx + dx * ppm, y: by + dy * ppm, s };
    }
  }
  return { x: best.x / q, y: best.y / q };
}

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

/** Een regelbeeld (base64 JPEG) in een andere stand en/of bewerkt, weer als base64 JPEG.
 *  stand: 0 gewoon, 1 op zijn kop, 2 gespiegeld, 3 gespiegeld op zijn kop.
 *  bewerking: "" niets, "inv" omgekeerd (licht op donker), "contrast" sterk lokaal contrast,
 *  "edge" randfilter langs de letters (gegraveerde tekst), "up" 2× opgeschaald. */
/** CLAHE (lokaal contrast, begrensd): per vak van ongeveer de regelhoogte breed een eigen
 *  histogram-egalisatie met afgetopte pieken, tussen de vakken vloeiend overgeblend. */
function clahe(L, W, H, clip = 2.5) {
  const tw = Math.max(16, H), nt = Math.max(1, Math.round(W / tw)), maps = [];
  for (let t = 0; t < nt; t++) {
    const x0 = Math.floor((t * W) / nt), x1 = Math.floor(((t + 1) * W) / nt);
    const h = new Float32Array(256); let n = 0;
    for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) { h[Math.max(0, Math.min(255, L[y * W + x] | 0))]++; n++; }
    const lim = (clip * n) / 256; let ex = 0;
    for (let i = 0; i < 256; i++) if (h[i] > lim) { ex += h[i] - lim; h[i] = lim; }
    const m = new Float32Array(256); let acc = 0;
    for (let i = 0; i < 256; i++) { acc += h[i] + ex / 256; m[i] = (acc / n) * 255; }
    maps.push({ c: (x0 + x1) / 2, m });
  }
  const out = new Float32Array(W * H);
  for (let x = 0; x < W; x++) {
    let j = 0; while (j < maps.length - 1 && maps[j + 1].c < x) j++;
    const a = maps[j], b = maps[Math.min(maps.length - 1, j + 1)];
    const f = b === a ? 0 : Math.max(0, Math.min(1, (x - a.c) / (b.c - a.c)));
    for (let y = 0; y < H; y++) { const v = Math.max(0, Math.min(255, L[y * W + x] | 0)); out[y * W + x] = a.m[v] * (1 - f) + b.m[v] * f; }
  }
  return out;
}

async function lineVariant(b64, o, fx) {
  const im = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
  const k = fx === "up" ? 2 : 1;
  const c = document.createElement("canvas"); c.width = im.width * k; c.height = im.height * k;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.imageSmoothingQuality = "high";
  if (o === 1) { x.translate(c.width, c.height); x.rotate(Math.PI); }
  else if (o === 2) { x.translate(c.width, 0); x.scale(-1, 1); }
  else if (o === 3) { x.translate(0, c.height); x.scale(1, -1); }
  x.drawImage(im, 0, 0, c.width, c.height);
  im.close();
  if (fx === "inv" || fx === "contrast" || fx === "edge" || fx === "clahe" || fx === "sharp") {
    x.setTransform(1, 0, 0, 1, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height), p = d.data, W = c.width, H = c.height;
    const L = new Float32Array(W * H);
    for (let q = 0; q < W * H; q++) L[q] = 0.299 * p[q * 4] + 0.587 * p[q * 4 + 1] + 0.114 * p[q * 4 + 2];
    let out = L;
    if (fx === "inv") out = L.map((v) => 255 - v);
    else if (fx === "sharp") {
      // Lichte unsharp mask: origineel + 0,8 × (origineel − 3×3-gemiddelde). Alleen een extra
      // variant; het origineel wordt altijd ook gelezen.
      out = new Float32Array(W * H);
      for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) {
        let s2 = 0, n2 = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xq = xx + dx; if (yy >= 0 && yy < H && xq >= 0 && xq < W) { s2 += L[yy * W + xq]; n2++; } }
        const v = L[y * W + xx]; out[y * W + xx] = Math.max(0, Math.min(255, v + 0.8 * (v - s2 / n2)));
      }
    }
    else if (fx === "clahe") out = clahe(L, W, H);
    else if (fx === "contrast") {
      // Per kolomvenster (±H) naar het volle bereik rekken: zwakke gravure wordt zichtbaar.
      out = new Float32Array(W * H);
      const r = Math.max(8, H);
      const cmin = new Float32Array(W), cmax = new Float32Array(W);
      for (let xx = 0; xx < W; xx++) { let lo = 255, hi = 0; for (let y = 0; y < H; y++) { const v = L[y * W + xx]; if (v < lo) lo = v; if (v > hi) hi = v; } cmin[xx] = lo; cmax[xx] = hi; }
      for (let xx = 0; xx < W; xx++) {
        let lo = 255, hi = 0;
        for (let d2 = -r; d2 <= r; d2++) { const z = Math.min(W - 1, Math.max(0, xx + d2)); if (cmin[z] < lo) lo = cmin[z]; if (cmax[z] > hi) hi = cmax[z]; }
        const span = Math.max(24, hi - lo);
        for (let y = 0; y < H; y++) out[y * W + xx] = ((L[y * W + xx] - lo) / span) * 255;
      }
    } else {
      // Randfilter (Sobel, beide richtingen): de randen van gegraveerde letters donker op wit.
      out = new Float32Array(W * H).fill(255);
      let mx = 1;
      const g = new Float32Array(W * H);
      for (let y = 1; y < H - 1; y++) for (let xx = 1; xx < W - 1; xx++) {
        const a = (yy, xq) => L[yy * W + xq];
        const gx = a(y - 1, xx + 1) + 2 * a(y, xx + 1) + a(y + 1, xx + 1) - a(y - 1, xx - 1) - 2 * a(y, xx - 1) - a(y + 1, xx - 1);
        const gy = a(y + 1, xx - 1) + 2 * a(y + 1, xx) + a(y + 1, xx + 1) - a(y - 1, xx - 1) - 2 * a(y - 1, xx) - a(y - 1, xx + 1);
        const m = Math.hypot(gx, gy); g[y * W + xx] = m; if (m > mx) mx = m;
      }
      for (let q = 0; q < W * H; q++) out[q] = 255 - Math.min(255, (g[q] / mx) * 400);
    }
    for (let q = 0; q < W * H; q++) { const v = Math.max(0, Math.min(255, out[q])); p[q * 4] = p[q * 4 + 1] = p[q * 4 + 2] = v; }
    x.putImageData(d, 0, 0);
  }
  return c.toDataURL("image/jpeg", 0.92).split(",")[1];
}

/** Een vingerafdruk van de binnenring rond de cd (randenergie per halve graad, in 6
 *  banden van de straal): om de draaiing tussen twee scans van dezelfde kant te vinden. */
function ringSignature(d, rMax = 40) {
  // 15–40 mm: buiten het gat (dat is overal gelijk), met de binnenring en de rand van het label.
  // Is een van de twee een Scan Binnenring (alleen 60 × 60 mm rond het midden), dan 15–29 mm,
  // want beide vingerafdrukken moeten hetzelfde stuk van de cd beslaan.
  const ppm = 4, rMin = 15, a0 = -Math.PI / 2;
  const half = (rMax + 1) * d.pxPerMm, scale = Math.min(1, (ppm * 2) / d.pxPerMm), sp = Math.round(2 * half * scale);
  const c = document.createElement("canvas"); c.width = c.height = sp;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(d.bmp, d.x - half, d.y - half, 2 * half, 2 * half, 0, 0, sp, sp);
  const st = unwrapRing(ctx.getImageData(0, 0, sp, sp).data, sp, sp, sp / 2, sp / 2, d.pxPerMm * scale, rMin, rMax, a0, a0 + 2 * Math.PI, ppm);
  const W = st.width, H = st.height, N = 720, bands = 6, sig = new Float32Array(bands * N);
  const lum = (q) => 0.299 * st.data[q * 4] + 0.587 * st.data[q * 4 + 1] + 0.114 * st.data[q * 4 + 2];
  for (let y = 0; y < H - 1; y++) {
    const b = Math.min(bands - 1, Math.floor((y / H) * bands));
    for (let x = 0; x < W; x++) {
      const q = y * W + x, e = Math.abs(lum(y * W + ((x + 1) % W)) - lum(q)) + Math.abs(lum(q + W) - lum(q));
      sig[b * N + Math.floor((x / W) * N)] += e;
    }
  }
  // Per band normaliseren (gemiddelde eraf), zodat helderheid en licht niet meetellen.
  for (let b = 0; b < bands; b++) {
    let m = 0; for (let i = 0; i < N; i++) m += sig[b * N + i]; m /= N;
    let v = 0; for (let i = 0; i < N; i++) { sig[b * N + i] -= m; v += sig[b * N + i] ** 2; }
    v = Math.sqrt(v) || 1; for (let i = 0; i < N; i++) sig[b * N + i] /= v;
  }
  return sig;
}

/** De draaiing tussen twee scans uit de gelezen tekst: stukken met dezelfde tekens (min. 3)
 *  op beide scans geven elk een draaiing. Pas als minstens twee VERSCHILLENDE teksten op
 *  dezelfde draaiing (±3°) uitkomen, telt het: één toevallige overeenkomst bewijst niets. */
function textOffset(a, b) {
  const cand = [];
  for (const p of a) for (const q of b) {
    if (p.deg == null || q.deg == null) continue;
    const k = key(p.text);
    if (k.length < 3 || k !== key(q.text)) continue;
    cand.push({ k, deg: (((q.deg - p.deg) % 360) + 360) % 360 });
  }
  let best = null;
  for (const c of cand) {
    const near = cand.filter((x) => Math.min(Math.abs(x.deg - c.deg), 360 - Math.abs(x.deg - c.deg)) <= 3);
    const keys = new Set(near.map((x) => x.k));
    if (keys.size >= 2 && (!best || keys.size > best.n)) {
      // Gemiddelde over de cirkel.
      const sx = near.reduce((t, x) => t + Math.cos((x.deg * Math.PI) / 180), 0), sy = near.reduce((t, x) => t + Math.sin((x.deg * Math.PI) / 180), 0);
      best = { deg: (((Math.atan2(sy, sx) * 180) / Math.PI) + 360) % 360, n: keys.size };
    }
  }
  return best ? { deg: best.deg, sure: 1, by: "tekst" } : null;
}

/** Hoeveel graden scan B gedraaid is ten opzichte van scan A, en hoe zeker (0..1). */
function ringOffset(a, b) {
  const N = 720, bands = a.length / N;
  let best = -Infinity, at = 0;
  const all = new Float32Array(N);
  for (let off = 0; off < N; off++) {
    let s = 0;
    for (let bnd = 0; bnd < bands; bnd++) for (let i = 0; i < N; i++) s += a[bnd * N + i] * b[bnd * N + ((i + off) % N)];
    all[off] = s;
    if (s > best) { best = s; at = off; }
  }
  // Zekerheid: hoe ver de piek boven de rest uitsteekt (buiten ±5°).
  let second = -Infinity;
  for (let off = 0; off < N; off++) { const dd = Math.min(Math.abs(off - at), N - Math.abs(off - at)); if (dd > 10 && all[off] > second) second = all[off]; }
  return { deg: at / 2, sure: best > 0 ? Math.max(0, Math.min(1, (best - second) / best)) : 0 };
}

/** Streepjesbanden (een rij dunne, even lange streepjes rond de ring, zoals een barcode) zijn
 *  geen tekst en worden wit gemaakt voordat er tekst gezocht wordt. De band wordt in stroken
 *  van `h` pixels hoog bekeken, elke strook in vakjes zo breed als hoog. Een vakje is streepjes
 *  als het veel overgangen licht/donker heeft (≥ 6, dus ≥ 3 streepjes; een letter heeft er
 *  hoogstens 4), boven en onder hetzelfde patroon (streepjes lopen over de hele hoogte) en
 *  vooral verticale randen (≥ 2× de horizontale; tekst haalt hooguit 1,4×). Alleen reeksen
 *  van twee of meer vakjes tellen (een losse "1" of "I" is geen streepjesband).
 *  Past het canvas ter plekke aan; geeft het aantal witgemaakte vakjes. */
function maskStripes(c, h) {
  const W = c.width, H = c.height;
  h = Math.max(8, Math.round(h));
  if (H < h || W < h * 2) return 0;
  const x = c.getContext("2d", { willReadFrequently: true });
  const im = x.getImageData(0, 0, W, H), d = im.data;
  const gray = new Float32Array(W * H);
  let bg = 0;
  for (let i = 0; i < W * H; i++) { gray[i] = d[4 * i] * 0.3 + d[4 * i + 1] * 0.59 + d[4 * i + 2] * 0.11; }
  const sorted = Float32Array.from(gray).sort();
  bg = sorted[Math.floor(sorted.length * 0.9)]; // lichte achtergrond van de ring
  const corr = (a, b) => { const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n; let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; } return saa && sbb ? sab / Math.sqrt(saa * sbb) : 0; };
  const marks = [];
  for (let top = 0; top + h <= H; top += h >> 1) {
    const m = Math.max(1, Math.round(h * 0.15)), y0 = top + m, y1 = top + h - m, mid = (y0 + y1) >> 1;
    const flags = [];
    for (let x0 = 0; x0 + h <= W; x0 += h) {
      let gx = 0, gy = 0;
      const pa = new Float32Array(h), pb = new Float32Array(h);
      for (let yy = y0; yy < y1; yy++) for (let xx = 0; xx < h; xx++) {
        const v = gray[yy * W + x0 + xx];
        if (xx + 1 < h) gx += Math.abs(gray[yy * W + x0 + xx + 1] - v);
        if (yy + 1 < y1) gy += Math.abs(gray[(yy + 1) * W + x0 + xx] - v);
        (yy < mid ? pa : pb)[xx] += v;
      }
      const prof = pa.map((v, i) => v + pb[i]);
      let lo = Infinity, hi = -Infinity;
      for (const v of prof) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      let tr = 0;
      if ((hi - lo) / (y1 - y0) > 25) { const th = (hi + lo) / 2; for (let i = 1; i < h; i++) if ((prof[i] > th) !== (prof[i - 1] > th)) tr++; }
      flags.push(tr >= 6 && gx >= 2 * gy && corr(pa, pb) >= 0.85);
    }
    flags.forEach((f, i) => { if (f && (flags[i - 1] || flags[i + 1])) marks.push([i * h, top]); });
  }
  // Ruim (een halve vakmaat rondom): de randen van de streepjes horen erbij.
  for (const [mx, my] of marks) for (let yy = Math.max(0, my - (h >> 1)); yy < Math.min(H, my + h + (h >> 1)); yy++) for (let xx = Math.max(0, mx - (h >> 1)); xx < Math.min(W, mx + h + (h >> 1)); xx++) { const j = 4 * (yy * W + xx); d[j] = d[j + 1] = d[j + 2] = bg; }
  if (marks.length) x.putImageData(im, 0, 0);
  return marks.length;
}

/** Eén scan: alle regels van de binnenring. Per band van de ring zoekt PaddleOCR v6 eerst
 *  waar de tekst precies staat (een band bevat vaak meerdere regels: de code, "MADE IN …",
 *  een IFPI-code); elk gevonden stuk wordt in vier standen gelezen, in de beste stand zo
 *  nodig ook bewerkt, en daarna door v4 nog eens gelezen als controle. Lukt het zoeken niet,
 *  dan wordt de hele band gelezen zoals voorheen. Geeft { pieces, sig }. */
async function readRingScan(path, withSig, opts = {}) {
  const d = await loadDisc(path);
  let sets, sig = null;
  try {
    // Scan Binnenring (3200 dpi): de stroken op hogere resolutie uitrollen.
    const hub = d.pxPerMm > 80;
    sets = (hub ? [{ pxPerMm: 30, maxW: 2200 }, { pxPerMm: 40, maxW: 2800 }] : [{ pxPerMm: 22 }, { pxPerMm: 28, maxW: 1400 }]).map((o) => ringTextLines(d.bmp, d.pxPerMm, d.x, d.y, { ...o, blurMm: opts.blurMm }));
    if (withSig) sig = ringSignature(d, opts.sigMax || 40);
  } finally {
    d.bmp.close();
  }
  const out = [];
  const ok = (t) => key(t).length >= 3 || (key(t).length === 2 && /\d/.test(t));
  // Eén plaatje (base64) in vier standen lezen, in de beste stand ook bewerkt.
  // Op de ring staan alleen hoofdletters, cijfers en een paar tekens: het model mag niets anders kiezen.
  const RING_CHARS = /^[A-Z0-9 .\/+&-]$/;
  // Eerst vrij lezen: bestaat dat vooral uit andere tekens (kleine letters, rommel), dan is het
  // geen ringtekst en blijft die lezing staan (de rommelfilter gooit hem weg). Anders opnieuw
  // met alleen de ringtekens, zodat een "l" of "é" geen "1" of "E" verdringt.
  const ringRead = async (img) => {
    const r = await Paddle.read(img, "v6", null, { gapSpaces: true });
    const t = r.text.replace(/\s/g, "");
    const bad = [...t].filter((ch) => !RING_CHARS.test(ch)).length;
    if (!t || bad === 0 || bad > t.length * 0.25) return r;
    return Paddle.read(img, "v6", RING_CHARS, { gapSpaces: true });
  };
  const readBest = async (plain) => {
    let best = null;
    const imgs = [plain, await lineVariant(plain, 1, ""), await lineVariant(plain, 2, ""), await flipV(plain)];
    for (let o = 0; o < imgs.length; o++) {
      const r = await ringRead(imgs[o]);
      const text = latin(r.text);
      // Korte stukjes ("12", "B9") alleen als er een cijfer in staat.
      if (!ok(text)) continue;
      // Gedraaid of gespiegeld gelezen: de tekst loopt dan tegen de richting van de ring in.
      if (!best || r.conf > best.conf) best = { text, conf: r.conf, o, img: imgs[o], back: o === 1 || o === 2 };
    }
    if (!best || best.conf < 0.9) {
      const tries = best ? [best.o] : [0, 1, 2, 3];
      for (const o of tries) for (const fx of ["contrast", "edge", "inv", "up", "clahe", "sharp"]) {
        const img = await lineVariant(plain, o, fx);
        const r = await ringRead(img);
        const text = latin(r.text);
        if (!ok(text)) continue;
        if (!best || r.conf > best.conf + 0.02) best = { text, conf: r.conf, o, img, back: o === 1 || o === 2, fx };
      }
    }
    if (!best || best.conf < 0.5) return null;
    // Controle door het tweede model, op precies hetzelfde plaatje.
    best.check = await Paddle.check(best.img, best.text, RING_CHARS);
    best.check.text = latin(best.check.text);
    return best;
  };
  // Een plaatje van (een stuk van) de ring: tekst zoeken met v6 en elk gevonden stuk lezen.
  // l: { canvas of plain, deg, W, gap, ppm, r1 }. Geeft het aantal gelezen stukken.
  const fromStrip = async (l, c) => {
    const boxes = (await Paddle.detect(c, true)).filter((b) => b.w >= b.h * 1.2 && b.h >= 6);
    let found = 0;
    for (const b of boxes) {
      // Begint het stuk pas na een hele ronde, dan is het de overlap over de naad: dat stuk
      // is aan het begin van de strook al gelezen.
      if (b.x - l.gap >= l.W) continue;
      const k = document.createElement("canvas"); k.width = Math.round(b.w); k.height = Math.round(b.h);
      k.getContext("2d").drawImage(c, b.x, b.y, b.w, b.h, 0, 0, k.width, k.height);
      const best = await readBest(k.toDataURL("image/jpeg", 0.92).split(",")[1]);
      if (!best) continue;
      found++;
      // Plek in de ring: kolom → graden (met de klok mee vanaf boven), rij → straal.
      const deg = (((l.deg + ((b.x - l.gap) / l.W) * 360) % 360) + 360) % 360;
      const r = l.r1 - (b.y + b.h / 2 - l.gap) / l.ppm;
      out.push({ ...best, r, deg, span: (b.w / l.W) * 360 });
    }
    return found;
  };
  for (const set of sets) {
    // Eerst elke band helemaal rond; alleen als daar niets uit komt de losse stukken.
    let found = 0;
    for (const band of set.bands || []) {
      // Streepjesbanden eerst wit maken: dan leest geen van beide passen er "tekst" in.
      maskStripes(band.canvas, 1.5 * (band.ppm || 22));
      found += await fromStrip(band, band.canvas);
      // Nog eens zonder de grote lichte vlakken (blokjesring): alleen de gegraveerde tekst.
      found += await fromStrip(band, ringTopHat(band.canvas, band.ppm || 22));
    }
    if (found) continue;
    for (const l of (set.each || []).slice(0, 10)) {
      const im = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + l.plain)).blob());
      const c = document.createElement("canvas"); c.width = im.width; c.height = im.height;
      c.getContext("2d").drawImage(im, 0, 0);
      im.close();
      if (await fromStrip(l, c)) continue;
      const best = await readBest(l.plain);
      if (best) out.push({ ...best, r: l.r, deg: l.deg, span: l.span });
    }
  }
  return { pieces: out, sig, geo: { cx: d.x, cy: d.y, ppm: d.pxPerMm } };
}

/** De binnenring van een kant, uit één of twee scans (de tweede met de cd gedraaid). De
 *  draaiing wordt zelf bepaald; per plek in de ring telt de best leesbare lezing. Daarna
 *  vormen stukken op dezelfde ring één regel. Geeft [{ text, conf, pieces?, imgs? }]. */
async function readRing(path, extraPath, note, opts = {}) {
  // Eén of meer extra scans van dezelfde kant (de cd gedraaid, of een andere resolutie).
  const extras = (Array.isArray(extraPath) ? extraPath : [extraPath]).filter(Boolean);
  // Een Scan Binnenring met een hele cd-scan erbij: de vingerafdruk binnen 29 mm houden.
  if (extras.length && /binnenring-/i.test([path, ...extras].join(" "))) opts = { ...opts, sigMax: 29 };
  const a = await readRingScan(path, extras.length > 0, opts);
  // Waar op de scan (voor Check with Discogs): het midden van de cd en per stuk straal en hoek.
  const geo = { path, ...a.geo };
  let all = a.pieces.map((p) => ({ ...p, scan: 1 }));
  // Per scan hoeveel graden hij gedraaid is ten opzichte van de eerste (null = niet te bepalen).
  const offsets = { [path]: 0 };
  for (const [i, extra] of extras.entries()) {
    offsets[extra] = null;
    try {
      const b = await readRingScan(extra, true, opts);
      // De draaiing: eerst uit de vingerafdruk van de ring; lukt dat niet (een heldere binnenring
      // heeft weinig kenmerken), dan uit de tekst zelf.
      let off = ringOffset(a.sig, b.sig);
      if (off.sure < 0.15) { const t = textOffset(a.pieces, b.pieces); if (t) off = t; }
      const name = String(extra).split(/[\\/]/).pop();
      if (note) note(`${name}: gedraaid ${Math.round(off.deg)}° (${off.sure >= 0.15 ? "zeker" : "onzeker"}${off.by ? `, gevonden uit de ${off.by}` : ""})`);
      // Pas als de draaiing duidelijk is, tellen de stukken van deze scan op hun plek mee.
      if (off.sure >= 0.15) {
        offsets[extra] = off.deg;
        all = all.concat(b.pieces.map((p) => ({ ...p, deg: (((p.deg - off.deg) % 360) + 360) % 360, scan: i + 2 })));
      }
    } catch (e) {
      if (note) note(`extra scan niet te gebruiken (${e.message || e})`);
    }
  }
  // Dezelfde plek in de ring (twee schalen, twee scans) is dezelfde tekst: alleen de zekerste lezing.
  const overlap1 = (p, q) => {
    const dd = (((q.deg - p.deg) % 360) + 360) % 360; // q begint dd graden na het begin van p
    const lo = Math.max(0, dd), hi = Math.min(p.span, dd + q.span);
    return hi - lo > 0.4 * Math.min(p.span, q.span);
  };
  // In beide richtingen (een stuk van bijna 360° en een kort stuk aan het eind ervan).
  const overlap = (p, q) => p.deg != null && q.deg != null && Math.abs(p.r - q.r) <= 1.2 && (overlap1(p, q) || overlap1(q, p));
  const kept = [];
  for (const r of all.sort((x, y) => y.conf - x.conf)) {
    const i = kept.findIndex((k) => overlap(k, r));
    if (i < 0) { kept.push(r); continue; }
    // Een langere lezing van dezelfde plek die de kortere helemaal bevat ("IFPI" ⊂ "IFPI L134")
    // is beter, ook al is het model er iets minder zeker van.
    const kk = key(kept[i].text), kr = key(r.text);
    if (kr.length > kk.length && kr.includes(kk) && r.conf >= 0.6) kept[i] = r;
  }
  // Bevestigd, en hoe: door v4 (zelfde plaatje, ander model) en/of door de tweede scan (de cd
  // gedraaid, v6 las op dezelfde plek in de ring precies hetzelfde).
  for (const k of kept) {
    const second = all.some((o) => o !== k && o.scan !== k.scan && overlap(k, o) && fold(o.text) === fold(k.text));
    k.via = [...(k.check && k.check.same ? ["v4"] : []), ...(second ? ["tweede scan"] : [])];
  }
  const lines = joinRing(kept);
  for (const p of lines) if (p.spots && p.spots.length) p.geo = geo;
  lines.offsets = offsets;
  return lines;
}

/** Is (een deel van) een lezing bevestigd door het tweede model (v4)? Dat las dan precies
 *  dezelfde letters en cijfers op hetzelfde plaatje (spaties en leestekens tellen niet). */
const fold = (t) => key(String(t || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, ""));
function confirmedBy(check, text) {
  if (!check) return false;
  const k = fold(text);
  return !!k && (check.same || fold(check.text).includes(k));
}

/** Stukken op dezelfde ring (zelfde afstand tot het midden) horen bij één regel, hoe groot
 *  het gat ertussen ook is: "CDEPC-463390", "12" en "B9" worden "CDEPC-463390 12 B9".
 *  Ze zijn dan nooit losse codes van elders op de cd. IFPI-codes blijven apart, dat zijn
 *  eigen codes. Volgorde: rond de ring in leesrichting, beginnend na het grootste gat. */
function joinRing(pieces) {
  // IFPI-codes en perserijtekst ("MASTERED BY DADC AUSTRIA", ook verlezen) zijn eigen regels.
  const ifpi = (p) => /IFPI/i.test(p.text) || classifyRing(p.text) === "plant" || /TERED|MASTER|MANUFACT|PRESSED|MADE\s?IN|AUSTR|GERMAN|HOLLAND|ENGLAND|FRANCE/i.test(p.text);
  // Rommel (krassen, kloktekens, balken die als letters gelezen worden: "mmmim", "00000C",
  // "AOALLALAAL…", "o08") hoort niet bij een code: die blijft een losse regel (Overige tekst).
  const junk = (p) => {
    const t = String(p.text).replace(/\s+/g, ""), k = key(t);
    if (!k) return true;
    if (/([A-Z])\1{2,}|(\d)\2{4,}/.test(k)) return true; // AAA… of 00000… (A0000141433 mag wel)
    if (/[a-z]/.test(t) && !/[A-Z]{2}/.test(t)) return true; // kleine letters: geen matrixtekst
    if (k.length >= 8 && new Set(k).size / k.length < 0.35) return true; // weinig verschillende tekens
    // Zonder cijfer alleen korte stukken (zoals "ZYX" achter een code).
    return !/\d/.test(k) && k.length > 4;
  };
  // Ruis: een lange "regel" die vooral uit nullen bestaat (een rij blokjes rond de ring die als
  // 0000 00 000 gelezen is). Dat is geen tekst: weg ermee.
  const ruis = (p) => { const k = key(p.text); return /^0+$/.test(k) || (k.length >= 10 && (k.match(/0/g) || []).length / k.length >= 0.5); };
  pieces = pieces.filter((p) => !ruis(p));
  const out = pieces.filter((p) => ifpi(p) || p.deg == null || junk(p));
  // Hetzelfde stuk twee keer (over de naad heen, of door twee schalen): één keer.
  const restAll = pieces.filter((p) => !ifpi(p) && p.deg != null && !junk(p)).sort((a, b) => key(b.text).length - key(a.text).length || b.conf - a.conf);
  const restKept = [];
  for (const p of restAll) {
    const k = key(p.text);
    if (restKept.some((q) => Math.abs(q.r - p.r) <= 1.2 && (key(q.text) === k || (k.length >= 4 && key(q.text).includes(k))))) continue;
    restKept.push(p);
  }
  const rest = restKept.sort((a, b) => a.r - b.r);
  const groups = [];
  for (const p of rest) {
    const g = groups.find((g) => Math.abs(g.r - p.r) <= 1.2);
    if (g) { g.items.push(p); g.r = g.items.reduce((a, x) => a + x.r, 0) / g.items.length; } else groups.push({ r: p.r, items: [p] });
  }
  for (const g of groups) {
    if (g.items.length === 1) { out.push(g.items[0]); continue; }
    const mid = (p) => (p.deg + p.span / 2) % 360;
    const back = g.items.filter((p) => p.back).length > g.items.length / 2;
    const items = [...g.items].sort((a, b) => (back ? mid(b) - mid(a) : mid(a) - mid(b)));
    // Begin na het grootste gat rond de ring.
    let gapAt = 0, gapMax = -1;
    for (let i = 0; i < items.length; i++) {
      const a = mid(items[i]), b = mid(items[(i + 1) % items.length]);
      const gap = (((back ? a - b : b - a) % 360) + 360) % 360 || 360;
      if (gap > gapMax) { gapMax = gap; gapAt = (i + 1) % items.length; }
    }
    const ordered = [...items.slice(gapAt), ...items.slice(0, gapAt)];
    // Het midden van de regel rond de ring (graden), voor het rechtzetten van de speelkant.
    const sx = ordered.reduce((a, p) => a + Math.sin((mid(p) * Math.PI) / 180) * key(p.text).length, 0), sy = ordered.reduce((a, p) => a + Math.cos((mid(p) * Math.PI) / 180) * key(p.text).length, 0);
    out.push({ spots: ordered.filter((p) => p.deg != null).map((p) => ({ r: p.r, deg: p.deg, span: p.span || 0 })), text: ordered.map((p) => p.text).join(" "), conf: Math.min(...ordered.map((p) => p.conf)), r: g.r, mid: ((Math.atan2(sx, sy) * 180) / Math.PI + 360) % 360, pieces: ordered.map((p) => p.text), imgs: ordered.map((p) => p.img).filter(Boolean),
      check: { text: ordered.map((p) => (p.check ? p.check.text : "")).join(" "), same: ordered.every((p) => p.check && p.check.same) },
      // Bevestigd als elk stuk bevestigd is (op welke manier dan ook).
      via: ordered.every((p) => p.via && p.via.length) ? [...new Set(ordered.flatMap((p) => p.via))] : [] });
  }
  // Een los "IFPI" met vlak ernaast op dezelfde straal een kort codestuk ("L002", "01M8"):
  // samen één SID-code ("IFPI L002"). Bevestigd als beide stukken het zijn.
  for (const a of out.filter((p) => key(p.text) === "IFPI" && p.r != null)) {
    const near = (p) => p !== a && p.r != null && Math.abs(p.r - a.r) <= 0.8 && /^[A-Z0-9]{3,5}$/.test(key(p.text)) && /\d/.test(p.text) &&
      (p.deg == null || a.deg == null || Math.min(Math.abs(p.deg - a.deg), 360 - Math.abs(p.deg - a.deg)) <= 40);
    const b = out.find(near);
    if (!b) continue;
    out.splice(out.indexOf(b), 1);
    a.text = `IFPI ${key(b.text)}`;
    a.conf = Math.min(a.conf, b.conf);
    a.imgs = [...(a.imgs || (a.img ? [a.img] : [])), ...(b.imgs || (b.img ? [b.img] : []))];
    a.check = { text: `${a.check ? a.check.text : ""} ${b.check ? b.check.text : ""}`.trim(), same: !!(a.check && a.check.same && b.check && b.check.same) };
    a.via = (a.via || []).length && (b.via || []).length ? [...new Set([...a.via, ...b.via])] : [];
    a.spots = [...(a.spots || (a.deg != null ? [{ r: a.r, deg: a.deg, span: a.span || 0 }] : [])), ...(b.spots || (b.deg != null ? [{ r: b.r, deg: b.deg, span: b.span || 0 }] : []))];
  }
  for (const p of out) {
    if (!p.spots && p.deg != null) p.spots = [{ r: p.r, deg: p.deg, span: p.span || 0 }];
  }
  return out;
}

/** "LC" en "PC" staan op een label vaak in een logo (rondje) vlak voor het nummer; de
 *  tekstzoeker ziet dat als twee stukken. Een los "LC"/"PC" met rechts ernaast, op dezelfde
 *  hoogte, een nummer wordt één regel ("LC 5896"). Bevestigd als beide stukken het zijn. */
function joinLogoCodes(lines) {
  const used = new Set(), out = [];
  for (const a of lines) {
    if (used.has(a) || !/^(LC|PC)$/.test(key(a.text)) || !a.box) continue;
    const ay = a.box.y + a.box.h / 2;
    const b = lines.filter((x) => x !== a && !used.has(x) && x.box && /^\d{1,5}$/.test(key(x.text)) && Math.abs(x.box.y + x.box.h / 2 - ay) < a.box.h * 0.6 && x.box.x > a.box.x && x.box.x - (a.box.x + a.box.w) < a.box.h * 3)
      .sort((p, q) => p.box.x - q.box.x)[0];
    if (!b) continue;
    used.add(a); used.add(b);
    const check = { text: `${a.check ? a.check.text : ""} ${b.check ? b.check.text : ""}`.trim(), same: !!(a.check && a.check.same && b.check && b.check.same) };
    out.push({ text: `${key(a.text)} ${key(b.text)}`, conf: Math.min(a.conf, b.conf), check, box: a.box });
  }
  return [...lines.filter((x) => !used.has(x)), ...out];
}

/** Het label: de richting van de tekst bepalen (zonder AI), rechtop zetten en lezen; op
 *  zijn kop of niet beslist PaddleOCR (de stand die het best leest). Geeft de regels en de
 *  draaiing. */
async function readLabel(path) {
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
      const all = joinLogoCodes((await Paddle.readAll(c)).filter((x) => x.conf >= 0.5 && key(x.text).length >= 1).map((x) => ({ ...x, text: latin(x.text) })).filter((x) => key(x.text).length >= 1)).filter((x) => key(x.text).length >= 2);
      const score = all.reduce((a, x) => a + x.conf * key(x.text).length, 0);
      if (!best || score > best.score) best = { score, lines: all, rot, size: c.width };
    }
  } finally {
    d.bmp.close();
  }
  return best || { lines: [], rot: 0 };
}

/** Het inlaykaartje (achterkant uit het doosje): de stand bepalen (de breedste regels in vier
 *  standen lezen, zonder controle), dan alles lezen met v6 en v4 als controle. */
async function readInlay(path) {
  const { bmp } = await loadScan(path, 3200);
  let best = null;
  const turned = (rot) => {
    const swap = rot % 180 !== 0, c = document.createElement("canvas");
    c.width = swap ? bmp.height : bmp.width; c.height = swap ? bmp.width : bmp.height;
    const x = c.getContext("2d"); x.translate(c.width / 2, c.height / 2); x.rotate((rot * Math.PI) / 180);
    x.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
    return c;
  };
  try {
    for (const rot of [0, 90, 180, 270]) {
      const sample = await Paddle.readAll(turned(rot), { keepAspect: true, noCheck: true, limit: 12 });
      const score = sample.reduce((a, x) => a + x.conf * key(x.text).length, 0);
      if (!best || score > best.score) best = { score, rot };
    }
    const main = turned(best.rot);
    const all = await Paddle.readAll(main, { keepAspect: true });
    // Tekst die niet horizontaal staat (de ruggen van de inlay, 90° of 270° gedraaid): het
    // plaatje een kwartslag gedraaid nog eens doorzoeken, en alleen wat daar horizontaal staat
    // en niet al gelezen is erbij nemen. Een box in het gedraaide plaatje terug naar het rechte.
    const W = main.width, H = main.height;
    const back = (b, q) => (q === 90
      ? { x: b.y, y: H - b.x - b.w, w: b.h, h: b.w } // 90° rechtsom gedraaid → terug
      : { x: W - b.y - b.h, y: b.x, w: b.h, h: b.w });
    const overlaps = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)) > 0.3 * Math.min(a.w * a.h, b.w * b.h);
    // Beide kwartslagen lezen; op dezelfde plek wint de zekerste lezing (een rug die in de
    // verkeerde richting gelezen wordt, geeft onzin met een lagere zekerheid).
    const cand = [];
    for (const q of [90, 270]) {
      for (const l of await Paddle.readAll(turned((best.rot + q) % 360), { keepAspect: true })) {
        if (l.conf < 0.6 || key(l.text).length < 2) continue;
        const box = back(l.box, q);
        if (!all.some((m) => m.box && overlaps(m.box, box))) cand.push({ ...l, box, turned: q });
      }
    }
    const side = [];
    for (const l of cand.sort((a, b) => b.conf - a.conf)) if (!side.some((m) => overlaps(m.box, l.box))) side.push(l);
    const lines = joinLogoCodes([...all, ...side].filter((x) => x.conf >= 0.5 && key(x.text).length >= 1).map((x) => ({ ...x, text: latin(x.text) }))).filter((x) => key(x.text).length >= 2);
    return { lines, rot: best.rot, turned: side.length, W, H };
  } finally {
    bmp.close();
  }
}

/** Barcodes (EAN-13, UPC-A, EAN-8) in de regels: de cijfers van een regel, of van twee regels
 *  naast elkaar ("5 099746" + "339029"). Alleen met een kloppend controlecijfer. */
function findBarcodes(lines) {
  const valid = (d) => {
    if (![8, 12, 13].includes(d.length)) return false;
    const n = d.split("").map(Number), last = n.pop();
    let sum = 0;
    n.reverse().forEach((v, i) => { sum += v * (i % 2 === 0 ? 3 : 1); });
    return (10 - (sum % 10)) % 10 === last;
  };
  const digits = (t) => (/[A-Za-z]{2}/.test(t) ? "" : t.replace(/[^0-9]/g, ""));
  const out = [];
  const tryOne = (d, used) => { if (valid(d) && !out.some((o) => o.code === d)) out.push({ code: d, lines: used }); };
  for (const l of lines) tryOne(digits(l.text), [l]);
  for (const a of lines) for (const b of lines) {
    if (a === b || !a.box || !b.box) continue;
    const sameRow = Math.abs(a.box.y + a.box.h / 2 - (b.box.y + b.box.h / 2)) < a.box.h * 0.6;
    if (sameRow && b.box.x > a.box.x && b.box.x - (a.box.x + a.box.w) < a.box.h * 3) tryOne(digits(a.text) + digits(b.text), [a, b]);
  }
  return out;
}

/** De tekst langs de buitenrand van het label ("Made in Austria", copyrighttekst): die
 *  staat in een boog. De rand wordt afgerold tot een rechte strook en in stukken gelezen,
 *  gewoon en 180° gedraaid (tekst onderaan staat vanaf het midden op zijn kop). */
async function readRim(path) {
  const d = await loadDisc(path);
  const ppm = 12, rMin = 46, rMax = 59.5;
  let strip;
  try {
    const half = (rMax + 1) * d.pxPerMm, scale = Math.min(1, (ppm * 1.5) / d.pxPerMm), sp = Math.round(2 * half * scale);
    const c = document.createElement("canvas"); c.width = c.height = sp;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, sp, sp);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(d.bmp, d.x - half, d.y - half, 2 * half, 2 * half, 0, 0, sp, sp);
    const sd = ctx.getImageData(0, 0, sp, sp).data;
    // Iets meer dan een hele ronde, zodat tekst op de naad ook heel blijft.
    strip = unwrapRing(sd, sp, sp, sp / 2, sp / 2, d.pxPerMm * scale, rMin, rMax, -Math.PI / 2, 1.5 * Math.PI + 0.6, ppm);
  } finally {
    d.bmp.close();
  }
  const full = document.createElement("canvas"); full.width = strip.width; full.height = strip.height;
  full.getContext("2d").putImageData(new ImageData(strip.data, strip.width, strip.height), 0, 0);
  const out = [], step = 1100, w = 1500;
  for (let x0 = 0; x0 < full.width; x0 += step) {
    const cw = Math.min(w, full.width - x0);
    if (cw < 200) break;
    for (const turned of [false, true]) {
      const c = document.createElement("canvas"); c.width = cw; c.height = full.height;
      const ctx = c.getContext("2d");
      if (turned) { ctx.translate(cw, full.height); ctx.rotate(Math.PI); }
      ctx.drawImage(full, x0, 0, cw, full.height, 0, 0, cw, full.height);
      for (const l of await Paddle.readAll(c)) {
        const text = latin(l.text);
        if (l.conf >= 0.6 && key(text).length >= 4) out.push({ text, conf: l.conf, check: l.check });
      }
    }
  }
  return out;
}

/** Lezingen van dezelfde tekst (twee schalen, overlappende stukken) samenvoegen: per groep
 *  alleen de beste. `list`: [{ text, conf, side }]. */
function bestReadings(list, same = 0.55) {
  const kept = [];
  for (const r of [...list].sort((a, b) => b.conf - a.conf || key(b.text).length - key(a.text).length)) {
    // Twee IFPI-codes ("IFPI L134", "IFPI 0404") lijken op elkaar door het woord IFPI, maar
    // zijn verschillende codes: dan alleen het deel na IFPI vergelijken.
    const ifpi = (t) => (/IFPI/i.test(t) ? key(t).replace(/^.*IFPI/, "") : null);
    const host = kept.find((k) => (ifpi(k.text) !== null && ifpi(r.text) !== null ? likeness(ifpi(k.text), ifpi(r.text)) >= 0.8 : likeness(k.text, r.text) >= same));
    if (host) {
      if (!host.sides.includes(r.side)) host.sides.push(r.side);
      if (r.ok && key(r.text) === key(host.text)) { host.ok = true; host.via = [...new Set([...(host.via || []), ...(r.via || [])])]; }
      // Een langere lezing die de kortere helemaal bevat ("CDEPC-463390" ⊂ "CDEPC-46339012B9")
      // is beter: anders valt het stuk erachter (12 B9) weg.
      const kh = key(host.text), kr = key(r.text);
      if (kr.length > kh.length && kr.includes(kh) && r.conf >= 0.6) { host.text = r.text; host.conf = r.conf; }
      // Dezelfde letters, maar de ene lezing heeft de woorden gescheiden ("AN AMERICAN" tegen
      // "ANAMERICAN"): die met spaties, want spaties tellen bij de zekerheid niet mee.
      else if (kr === kh && (r.text.match(/\s/g) || []).length > (host.text.match(/\s/g) || []).length) host.text = r.text;
      continue;
    }
    kept.push({ ...r, sides: [r.side] });
  }
  return kept;
}

/** PNG zonder pHYs (canvas.toBlob) krijgt de resolutie terug, anders weet de app bij het
 *  opnieuw lezen niet hoeveel pixels een millimeter is. */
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

/** Zet de labelscan zelf recht (geen tweede bestand): draait de volle scan om het midden
 *  van de cd en overschrijft het bestand verliesvrij als PNG. Geeft het (nieuwe) pad. */
async function saveLabelUpright(path, rot) {
  const r = ((rot % 360) + 360) % 360;
  if (Math.min(r, 360 - r) < 0.5 && /\.png$/i.test(path)) return path;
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

// ---------------------------------------------------------------- Vaste regels

/** Labelregels in rijen zetten. `lines`: [{ text, box }] van boven naar beneden. */
function classifyLabel(lines, opts = {}) {
  const out = [];
  const put = (field, value) => value && out.push({ field, value: clean(value) });
  const used = new Set();
  const take = (i) => used.add(i);
  const trackLines = [];
  for (const [i, l] of lines.entries()) {
    let t = l.text;
    const next = lines[i + 1] ? lines[i + 1].text : "";
    // Labelcode: "LC 0381", ook als "LC" en "0381" twee losse stukjes zijn.
    let m = t.match(/\bL\s?C\s?-?\s?(\d{4,5})\b/i);
    if (m) { put("label_code", `LC ${m[1]}`); t = t.replace(m[0], " "); }
    // PaddleOCR leest het LC-logo vaak als "C0199": een C met vier cijfers die met 0 beginnen.
    else if ((m = clean(t).match(/^\(?L?C\)?\s?(0\d{3})$/i))) { put("label_code", `LC ${m[1]}`); take(i); continue; }
    else if (/^\(?L\s?C\)?$/i.test(t) && /^\d{4,5}$/.test(next.replace(/\s/g, ""))) { put("label_code", `LC ${next.replace(/\s/g, "")}`); take(i); take(i + 1); continue; }
    // Rechtenorganisaties.
    const rights = t.match(RIGHTS);
    if (rights) { for (const r of rights) if (!/IFPI/i.test(r)) put("rights", r.toUpperCase()); t = t.replace(RIGHTS, " "); }
    // Land.
    m = t.match(/\b(MADE|MANUFACTURED|PRINTED|PRESSED)\s+IN\s+([A-Z][A-Z. ]{1,30})/i);
    if (m) { put("made_in", `Made in ${clean(m[2]).replace(/[ .]+$/, "")}`); t = t.replace(m[0], " "); }
    // Marketed / distributed by (de naam staat soms op de volgende regel).
    m = t.match(/\b(MARKETED|DISTRIBUTED|MANUFACTURED|LICENSED)\s+(AND\s+\w+\s+)?BY\b:?\s*(.*)$/i);
    if (m) { put("company", clean(`${m[1]} by ${m[3] || next}`)); if (!m[3]) take(i + 1); take(i); continue; }
    // Credits ("Produced by Richard Clapton").
    m = t.match(/\b(PRODUCED|CO-PRODUCED|ARRANGED|RECORDED|MIXED|ENGINEERED|REMASTERED|WRITTEN|COMPOSED|CONDUCTED)\s+(AND\s+\w+\s+)?BY\b.*$/i);
    if (m) { put("credits", m[0]); take(i); continue; }
    // Prijscode ("PG 899", "PM 520").
    m = t.match(/\b(PG|PM|PL|PK|PD|PE|PC|PR|PS|PT|PB|PH|PY|PX|PZ|PA|PO|PU|PW)\s?(\d{2,3})\b/);
    if (m && clean(t).length <= 10) { put("price_code", `${m[1]} ${m[2]}`); take(i); continue; }
    // Jaar bij ℗ of ©.
    m = t.match(/(℗|©|\(P\)|\(C\)|^P\s|^C\s|\bP\b|\bC\b)\s*(\d{4})\b(.*)/i) || t.match(/\b(19[4-9]\d|20[0-4]\d)\b\s+(BY\s+)?([A-Z].*(RECORDS|MUSIC|INC|LTD|GMBH|SRL|B\.?V|CORP|ENTERTAINMENT).*)$/i);
    if (m) {
      const year = (m[0].match(/\b(19[4-9]\d|20[0-4]\d)\b/) || [])[0];
      if (year) { put("year", clean(m[0])); take(i); continue; }
    }
    // AAD / ADD / DDD.
    m = t.match(/\b(AAD|ADD|DDD)\b/);
    if (m) { put("sparscode", m[1]); t = t.replace(m[0], " "); }
    // Formaatlogo.
    if (/^(COMPACT|DISC|DIGITAL AUDIO|COMPACT DISC|COMPACT DISC DIGITAL AUDIO)$/i.test(clean(t))) { put("format", "Compact Disc Digital Audio (logo)"); take(i); continue; }
    if (/^(STEREO|MONO)$/i.test(clean(t))) { put("format", clean(t).toUpperCase()); take(i); continue; }
    // Tracks: "1. BE NOT TOO HARD 2:49 - 2. ELEANOR RIGBY 2:18".
    // Scheiding na het nummer: punt, haakje, sterretje, bolletje ("1*DISCOTHÈQUE", "2 • MOFO").
    if (/^\s*\d{1,2}\s*[.)*•·★☆]/.test(t) || /\b\d{1,2}\s?[.)*•·★☆]\s?[A-Z][^0-9]{2,}\s\d{1,2}[:.]\d{2}/i.test(t)) {
      for (const part of t.split(/(?=\b\d{1,2}\s?[.)*•·★☆]\s?[A-Z(À-Ý])/i).map(clean).filter((x) => /[A-Z]{2}/i.test(x))) put("tracks", part.replace(/[\s:;·.,-]+$/, "").replace(/^(\d{1,2})\s?[*•·★☆]\s?/, "$1. ").replace(/^(\d{1,2})\s?([.)])\s?/, "$1$2 "));
      trackLines.push({ out: out.length - 1, box: l.box });
      take(i); continue;
    }
    // Catalogusnummer: letters en cijfers, zoals "VMD 79240-2", "EPC 463390 2", "D2-71363".
    const rest = clean(t);
    if (/^[A-Z]{0,6}\d?[\s.-]?[A-Z]{0,3}[\s.-]?\d[\d\s./-]{3,}[\dA-Z]?$/i.test(rest) && /[A-Z]/i.test(rest) && /\d{4}/.test(rest.replace(/\D/g, ""))) { put("catno", rest); take(i); continue; }
    if (/^\d{3,}[\s.-]\d[\d\s.-]+$/.test(rest) && rest.replace(/\D/g, "").length >= 6 && rest.replace(/\D/g, "").length <= 11) { put("catno", rest); take(i); continue; }
    // Een bekende labelnaam als losse regel (logo): "ARCADE", "Grapevine" (ook licht verlezen).
    if (isKnownLabel(rest)) { put("label", rest); take(i); continue; }
    // Catalogusnummer van alleen cijfers zonder spatie ("9902281"), maar geen barcode.
    if (/^\d{6,10}$/.test(rest.replace(/\s/g, "")) && (l.conf ?? 1) >= 0.85) { put("catno", rest); take(i); continue; }
    // Label: een regel met een bedrijfswoord.
    if (/\b(RECORDS|RECORDINGS|MUSIC|ENTERTAINMENT|INC|LTD|GMBH|B\.?V\.?)\b/i.test(rest) && key(rest).length >= 4) {
      // "Label Ltd" alleen (een brokje van een logo) zegt niets.
      if (key(rest.replace(/\b(THE|LABEL|LTD|LIMITED|INC|RECORDS|RECORDINGS|MUSIC|GMBH|B\.?V\.?)\b/gi, "")).length >= 3) put("label", rest);
      take(i); continue;
    }
    if (key(rest).length < 2) { take(i); continue; }
    l.rest = rest;
  }
  // Copyrighttekst over meerdere regels ("1995 The copyright in this / sound recording is
  // owned by / Joan Baez under exclusive / licence to The Grapevine ..."): samen één regel.
  const COPY = /\bcopyright\b|\bsound recording\b|\bowned by\b|\bunder exclusive\b|\blicen[cs]ed?\b|\ball rights\b|\bunauthori[sz]ed\b/i;
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i) || !COPY.test(lines[i].text)) continue;
    const block = [i];
    for (let j = i + 1; j < lines.length && block.length < 8; j++) {
      if (used.has(j)) continue;
      const tx = clean(lines[j].text);
      if (COPY.test(tx) || /^[a-z]/.test(tx) || /\b(by|to|the|in|this|of|and|under)$/i.test(clean(lines[block[block.length - 1]].text))) block.push(j);
      else break;
    }
    const text = block.map((j) => clean(lines[j].text)).join(" ");
    put("year", text);
    block.forEach(take);
    // "licence to The Grapevine (Label)": dat is het label.
    const lic = text.match(/licen[cs]ed?\s+(to|from)\s+(the\s+)?(.+?)(\s+label\b.*|\s+ltd\b.*|\s+records\b.*|[.,;]|$)/i);
    if (lic && key(lic[3]).length >= 3) put("label", clean(lic[3]));
  }
  // Een korte regel "1995 Joan Baez" (het ℗-teken niet gelezen) is ook een copyrightregel.
  for (const [i, l] of lines.entries()) {
    if (used.has(i)) continue;
    const tx = clean(l.text);
    if (/^(19[4-9]\d|20[0-4]\d)\s+[A-Z][\w.&' -]{2,40}$/i.test(tx) && !/\d/.test(tx.slice(5))) { put("year", tx); take(i); }
  }
  // Afgebroken trackregels: een regel zonder nummer direct onder een track hoort erbij
  // ("3.AND THE BAND PLAYED" + "WALTZING MATILDA").
  for (const [i, l] of lines.entries()) {
    if (used.has(i) || !l.box || !l.box.h || /\d/.test(l.text)) continue;
    const tx = clean(l.text);
    const letters = tx.replace(/[^A-Za-z]/g, "");
    if (letters.length < 3 || letters.replace(/[^A-Z]/g, "").length < letters.length * 0.7) continue;
    // Geen losse brokjes ("AUSTA" van "Made in Austria"): minstens twee woorden of 8 letters,
    // en niet iets dat op een land of "Made in" lijkt.
    if (tx.split(/\s+/).length < 2 && letters.length < 8) continue;
    if (/\b(MADE|PRINTED|MANUFACTURED)\b/i.test(tx) || ["AUSTRIA", "GERMANY", "HOLLAND", "ENGLAND", "FRANCE", "EUROPE"].some((c) => likeness(c, tx) >= 0.6)) continue;
    const h = l.box.h;
    const above = trackLines.filter((t) => t.box && t.box.h && l.box.y - (t.box.y + t.box.h) > -0.4 * h && l.box.y - (t.box.y + t.box.h) < 1.3 * h && Math.abs(l.box.x - t.box.x) < 8 * h)
      .sort((a, b) => b.box.y - a.box.y)[0];
    if (above) { out[above.out].value = clean(`${out[above.out].value} ${tx}`); above.box = { ...above.box, y: l.box.y, h: l.box.h }; take(i); }
  }
  // Artiest en titel: de grootste regels die nog over zijn (artiest staat meestal boven).
  const left = lines.map((l, i) => ({ ...l, i })).filter((l) => !used.has(l.i) && l.rest && key(l.rest).length >= 2 && !/^\d+$/.test(key(l.rest)));
  // Artiest of titel: geen losse logo-brokjes ("+he", "label") of onzekere lezingen.
  // Nooit een catalogusnummer ("VCD-79306/7", 5+ cijfers) of een speelduur ("Total Time: 64:25").
  const codeLike = (t) => /[A-Z]{1,6}[-·.\/]?\d{4,}/i.test(t) || (t.match(/\d/g) || []).length >= 5 || /\b\d{1,3}:\d{2}\b/.test(t) || /\b(total|playing|running)\s*time\b/i.test(t);
  const nameLike = (l) => key(l.rest).length >= 4 && !codeLike(l.rest) && !/^\s*\d{1,2}\s*[^\w\s]/.test(l.rest) && !["AUSTRIA", "GERMANY", "HOLLAND", "ENGLAND", "FRANCE"].some((c) => likeness(c, l.rest) >= 0.6) && !/^(THE|LABEL|LTD|STEREO|MONO|DIGITAL|AUDIO|COMPACT|DISC)$/.test(key(l.rest)) && (l.conf ?? 1) >= 0.8;
  // Artiest en titel: de twee bovenste regels die groot gedrukt zijn (minstens half zo
  // hoog als de grootste); de bovenste is meestal de artiest.
  const names = left.filter(nameLike);
  const maxH = Math.max(0, ...names.map((l) => l.box.h));
  const pair = opts.noTitle ? [] : names.filter((l) => l.box.h >= maxH * 0.5).sort((a, b) => a.box.y - b.box.y).slice(0, 2);
  if (pair[0]) { put("artist", pair[0].rest); used.add(pair[0].i); }
  if (pair[1]) { put("title", pair[1].rest); used.add(pair[1].i); }
  // Overige tekst: geen losse brokjes ("ASTRA" van "Made in Austria"). Korte stukjes
  // zonder cijfers alleen als PaddleOCR er zeker van is.
  for (const l of left) {
    if (used.has(l.i)) continue;
    const n = key(l.rest).length;
    if (n >= 6 || (l.conf ?? 1) >= 0.9 || (/\d/.test(l.rest) && n >= 4)) put("other", l.rest);
  }
  // Dezelfde labelnaam twee keer (logo verlezen "Girapevine", in de tekst "Grapevine"): één keer.
  // De latere (uit de lopende tekst) is meestal goed gespeld; die houden we.
  return out.filter((c, i) => c.field !== "label" || !out.some((d, j) => j > i && d.field === "label" && likeness(c.value, d.value) >= 0.8));
}

/** Een ringregel die code en perserij samen bevat ("CDEPC-463390 12 B9 MASTERED BY DADC
 *  AUSTRIA") in twee stukken knippen. */
/** Bevestiging per code (zie pushRing). Alleen voor regels met minstens twee codes (woorden van
 *  5+ tekens): daar zijn losse korte stukjes geen deel van de code. Een regel met één code en
 *  korte stukjes erachter ("CDEPC-463390 12 B9") wordt nooit ingekort. Geeft null als het niet kan. */
function codeConfirm(text, v4) {
  if (!v4) return null;
  const a = clean(text).split(/\s+/).filter(Boolean), b = clean(v4).split(/\s+/).map(fold).filter(Boolean);
  if (a.filter((w) => key(w).length >= 5).length < 2) return null;
  // Langste gemeenschappelijke rij woorden (in volgorde).
  const n = a.length, m = b.length, L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = fold(a[i]) && fold(a[i]) === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const keep = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (fold(a[i]) && fold(a[i]) === b[j]) { keep.push(i); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }
  const dropped = a.filter((_, i) => !keep.includes(i));
  if (!dropped.length || dropped.some((w) => key(w).length > 2)) return null;
  return { text: keep.map((i) => a[i]).join(" "), dropped };
}

function splitRing(text) {
  const t = clean(text), m = t.match(/^(.*?\d.*?)\s*((MASTERED|MANUFACTURED|MADE|PRESSED)\s?(BY|IN)\b.*)$/i);
  return m && key(m[1]).length >= 5 ? [clean(m[1]), clean(m[2])] : [t];
}

/** Ringregels in rijen zetten. */
/** Ringtekst die geen tekst is: kleine letters, herhalingen, weinig verschillende tekens. */
function ringJunk(text) {
  const t = String(text).replace(/\s+/g, ""), k = key(t);
  if (k.length < 2) return true;
  if (/[a-z]/.test(t) && !/[A-Z]{2}|\d/.test(t)) return true;
  if (/([A-Z])\1{2,}/.test(k)) return true;
  return k.length >= 8 && new Set(k).size / k.length < 0.35;
}

/** Een SID-code na IFPI is één aaneengesloten code ("IFPI 01M8"): een spatie die uit de
 *  witruimte tussen de tekens kwam ("IFPI 01M 8") hoort daar niet. */
function sidCompact(text) {
  return String(text).replace(/\b(IFPI)\s*((?:[A-Z0-9]\s?){3,5}[A-Z0-9])(?![A-Z0-9])/gi, (m, w, c) => (c.replace(/\s/g, "").length <= 6 ? `${w} ${c.replace(/\s/g, "")}` : m));
}

function classifyRing(text) {
  const t = sidCompact(clean(text));
  // "MADE IN … BY …" is altijd de perserij, ook als de naam verlezen is (PMDC → PMDO).
  if (/\bMADE\s?IN\b.+\bBY\b/i.test(t)) return "plant";
  // SID's alleen in de vaste vorm: IFPI L + 3–4 tekens (mastering), IFPI + 4–5 tekens (mould).
  if (/\bIFPI\s?L\s?[A-Z0-9]{3,4}\b/i.test(t)) return "mastering_sid";
  if (/\bIFPI\s?(?!L)[A-Z0-9]{4,5}\b/i.test(t)) return "mould_sid";
  // Een code: een woord van 5+ tekens met een cijfer, of samen minstens 7 cijfers in
  // groepjes ("575 294-2 01 +").
  const hasCode = t.split(/\s+/).some((w) => key(w).length >= 5 && /\d/.test(w)) || (t.replace(/\D/g, "").length >= 7 && !/[A-Z]{4}/i.test(t));
  if (hasCode) return "matrix";
  if (PLANTS.test(t)) return "plant";
  // Verlezen "MASTERED BY DADC AUSTRIA" ("AGTERED BY DA AUSTRIA"): …TERED BY of BY + land.
  if (/[A-Z]{0,3}TERED\s?BY\b|\bBY\s+\S+\s+(AUSTRIA|GERMANY|HOLLAND|U\.?K|ENGLAND|FRANCE|USA)\b/i.test(t)) return "plant";
  return "other";
}

// ---------------------------------------------------------------- Lezen

/** Leest de scans van cd `k` en toont de tabel. */
async function readScans(k) {
  const sp = scanProj && scanProj.list.find((d) => d.disc === k);
  if (!sp || !(sp.hub_play || sp.play) || !sp.label || readBusy) return;
  readBusy = true;
  readShown = k;
  const info = (readInfo[k] = { rows: [], state: "busy", dir: sp.label.replace(/[\\/][^\\/]+$/, "") });
  showPage("page-read");
  renderRead();
  readSteps.start([
    { id: "paddle", label: "PaddleOCR laden", secs: 4 },
    { id: "label", label: "Label rechtzetten en lezen", secs: 25 },
    { id: "play", label: "Binnenring van de speelkant lezen", secs: 45 },
    { id: "ring", label: "Binnenring door het label heen lezen", secs: 45 },
    { id: "rim", label: "Tekst langs de rand van het label lezen", secs: 20 },
    ...(sp.inlay ? [{ id: "inlay", label: "Inlay lezen", secs: 60 }] : []),
  ]);
  // check: "ja" (v6 en v4 lazen hetzelfde), "nee" (alleen v6; v4 las iets anders), of leeg
  // (niet gescand). v4: wat het tweede model las, om te tonen.
  // via: hoe bevestigd ("v4", "tweede scan").
  const add = (field, value, side, how, pieces, check, v4, via, loc) => {
    if (!value) return;
    const locs = loc ? [loc] : [];
    // De inlay heeft een eigen kolom: inlayrijen worden nooit met cd-rijen samengevoegd.
    const same = info.rows.find((r) => r.field === field && key(r.value) === key(value) && (r.how === "inlay") === (how === "inlay"));
    if (same) {
      if (!same.sides.includes(side)) same.sides.push(side);
      if (locs.length) same.locs = [...(same.locs || []), ...locs];
      if (check === "ja") { same.check = "ja"; same.via = [...new Set([...(same.via || []), ...(via || [])])]; }
      return;
    }
    info.rows.push({ field, value: clean(value), sides: [side], how, ...(pieces ? { pieces } : {}), ...(check ? { check, v4: v4 || "", via: check === "ja" ? via || [] : [] } : {}), ...(locs.length ? { locs } : {}) });
  };
  // Een waarde van het label (soms uit meerdere regels samengesteld) is bevestigd als elke
  // regel waaruit hij bestaat door v4 hetzelfde gelezen is.
  const labelCheck = (value, lines) => {
    const k = key(value);
    const used = lines.filter((l) => key(l.text).length >= 2 && k.includes(key(l.text)));
    if (!used.length) {
      // Een waarde die een stuk van één regel is ("LC 0199" uit "℗ 1989 CBS … LC 0199").
      const host = lines.find((l) => k.length >= 2 && key(l.text).includes(k));
      return host ? [confirmedBy(host.check, value) ? "ja" : "nee", host.check ? host.check.text : "", ["v4"]] : ["nee", ""];
    }
    return [used.every((l) => confirmedBy(l.check, l.text)) ? "ja" : "nee", used.map((l) => (l.check ? l.check.text : "")).join(" "), ["v4"]];
  };
  // Waar een waarde op een plaatje staat: de regels waaruit hij bestaat (genormaliseerd 0–1).
  const boxesOf = (value, lines, W, H) => {
    const k = key(value);
    let used = lines.filter((l) => l.box && l.box.w && key(l.text).length >= 2 && k.includes(key(l.text)));
    if (!used.length) used = lines.filter((l) => l.box && l.box.w && k.length >= 2 && key(l.text).includes(k)).slice(0, 1);
    return used.map((l) => ({ x: l.box.x / W, y: l.box.y / H, w: l.box.w / W, h: l.box.h / H }));
  };
  const boxLoc = (img, value, lines, W, H, rot = 0) => { const boxes = boxesOf(value, lines, W, H); return boxes.length ? { kind: "box", img, rot, boxes } : null; };
  try {
    readSteps.step("paddle");
    await Paddle.load();
    // Het label: rechtzetten en lezen.
    readSteps.step("label");
    const lab = await readLabel(sp.label);
    log(`Label gelezen (${lab.lines.length} regels): ${lab.lines.map((x) => x.text).join(" | ")}`);
    // Korte losse codes met een cijfer in de opdruk zijn drukcodes.
    const printCode = (c) => (c.field === "other" && /\d/.test(c.value) && key(c.value).length >= 3 && key(c.value).length <= 12 ? "print_code" : c.field);
    for (const c of classifyLabel(lab.lines)) {
      const [ck, v4, via] = labelCheck(c.value, lab.lines);
      add(printCode(c), c.value, "labelkant", "scanner", "", ck, v4, via, boxLoc("label", c.value, lab.lines, lab.size || 1600, lab.size || 1600, lab.rot || 0));
    }
    renderRead();
    // De binnenring: op de speelkant, en door het doorzichtige plastic van de labelkant.
    // Per regel alleen de beste lezing (de andere schaal of stand gaf vaak een verminkte).
    readSteps.step("play");
    const ring = [];
    info.ringImgs = [];
    const keepImgs = (r, side) => { const imgs = r.imgs || (r.img ? [r.img] : []); if (imgs.length) info.ringImgs.push({ side, text: r.text, imgs }); };
    const turnNote = (side) => (t) => log(`${side}: extra scan ${t}.`);
    const pushRing = (r, side) => {
      // Bevestiging per code: lazen v6 en v4 dezelfde codes, en verschillen ze alleen in losse
      // korte stukjes (rommel als "2" of "11" uit puntjes en blokjes), dan blijven alleen de
      // codes die beide lazen over, en die zijn bevestigd.
      const pc = r.via && r.via.length ? null : codeConfirm(r.text, r.check && r.check.text);
      if (pc) { log(`${side}: bevestigd per code: "${pc.text}" (weggelaten, niet door v4 gelezen: ${pc.dropped.join(", ")}).`); r = { ...r, text: pc.text, via: ["v4 (per code)"] }; }
      const parts = splitRing(sidCompact(r.text));
      for (const part of parts) {
        const via = r.via && r.via.length ? r.via : confirmedBy(r.check, part) ? ["v4"] : [];
        ring.push({ text: part, conf: r.conf, side, r: r.r, pieces: parts.length === 1 ? r.pieces : null, ok: via.length > 0, via, v4: r.check ? r.check.text : "", loc: r.geo && r.spots ? { kind: "ring", ...r.geo, spots: r.spots } : null });
      }
    };
    let playMid = null; // waar de matrixregel op de eerste speelkant-scan staat (graden), voor de Artwork
    // Alle scans van de speelkant: de Scan Binnenring (3200 dpi) eerst, de andere bevestigen.
    const playRing = sp.hub_play || sp.play, playExtra = [sp.hub_play2, sp.hub_play ? sp.play : null, sp.play2].filter(Boolean);
    if (sp.hub_play) log("Speelkant: de binnenring wordt gelezen van de Scan Binnenring (hoge resolutie); de andere scans van de speelkant bevestigen.");
    const playLines = await readRing(playRing, playExtra, turnNote("Speelkant"));
    for (const r of playLines) {
      keepImgs(r, "speelkant"); pushRing(r, "speelkant (binnenring)");
      const m = r.mid != null ? r.mid : r.deg != null ? (r.deg + (r.span || 0) / 2) % 360 : null;
      if (m != null && classifyRing(r.text) === "matrix" && (playMid == null || key(r.text).length > playMid.n)) playMid = { deg: m, n: key(r.text).length };
    }
    readSteps.step("ring");
    // Door het label heen: de rasterpuntjes van de labeldruk eerst wegvagen.
    if (sp.hub_label) log("Labelkant: de binnenring wordt gelezen van de Scan Binnenring (hoge resolutie); de andere scans van de labelkant bevestigen.");
    const labelRing = sp.hub_label || sp.label, labelExtra = [sp.hub_label2, sp.hub_label ? sp.label : null, sp.label2].filter(Boolean);
    const labelLines = await readRing(labelRing, labelExtra, turnNote("Labelkant"), { blurMm: 0.045 });
    for (const r of labelLines) { keepImgs(r, "labelkant"); pushRing(r, "labelkant (binnenring)"); }
    // De gravure van de speelkant is door het plastic heen ook op de labelkant te zien: leest de
    // labelkant precies dezelfde tekst op dezelfde ring (±1 mm), dan is dat een tweede lezing.
    for (const a of ring) {
      if (a.ok || key(a.text).length < 5 || a.r == null) continue;
      const play = /^speelkant/.test(a.side);
      const b = ring.find((x) => x !== a && /^speelkant/.test(x.side) !== play && x.r != null && Math.abs(x.r - a.r) <= 1 && key(x.text) === key(a.text));
      if (b) { a.ok = true; a.via = [...(a.via || []), play ? "binnenring labelkant" : "binnenring speelkant"]; log(`Bevestigd door de andere kant: ${a.text} (${a.r.toFixed(1)} mm).`); }
    }
    for (const r of bestReadings(ring)) {
      // Uit welke stukken op de ring deze regel bestaat ("CDEPC-463390 + 12 + B9").
      const src = ring.find((x) => x.text === r.text && x.pieces && x.pieces.length > 1);
      // Overige ringtekst: op de klemring (straal tot 16,5 mm) of daarbuiten (gegraveerd).
      let f = classifyRing(r.text);
      if (f === "other") f = r.r != null && r.r < 16.5 ? "clamp" : "engraved";
      // Rommel (krassen, balken, kleine letters) is geen persingsgegeven.
      if (f !== "plant" && ringJunk(r.text)) continue;
      // Alle plekken waar deze regel gelezen is (speelkant en/of door het label heen).
      const locs = ring.filter((x) => x.loc && (x.text === r.text || likeness(x.text, r.text) >= 0.55)).map((x) => x.loc);
      for (const side of r.sides) if (r.ok || !/^labelkant/.test(side)) add(f, r.text, side, "scanner", src ? src.pieces.join(" + ") : "", r.ok ? "ja" : "nee", r.v4, r.via, locs.find((l) => l.path && (/^labelkant/.test(side) ? l.path === (sp.hub_label || sp.label) : l.path === playRing)) || null);
    }
    renderRead();
    readSteps.step("rim");
    const rim = bestReadings((await readRim(sp.label)).map((r) => ({ ...r, side: "labelkant (rand)" })));
    // Wat al op het label gelezen is (of een stukje daarvan), niet nog eens.
    const lines = rim.filter((r) => !info.rows.some((x) => likeness(x.value, r.text) >= 0.7)).map((r) => ({ text: r.text, check: r.check, box: { x: 0, y: 0, w: 0, h: 0 } }));
    for (const c of classifyLabel(lines, { noTitle: true })) add(c.field, c.value, "labelkant (rand)", "scanner", "", ...labelCheck(c.value, lines));
    // Losse brokjes van de randtekst die eerder op het label gelezen waren ("ASTRA", "OMPAC"):
    // nu de hele regel er staat, weg ermee.
    info.rows = info.rows.filter((x) => !(x.field === "other" && x.sides.includes("labelkant") && rim.some((r) => key(r.text).includes(key(x.value)) || likeness(r.text, x.value) >= 0.6)));
    // Artwork: alle scans van de cd rechtgezet (de originelen in Scans blijven zoals ze zijn).
    // Het label rechtop; de speelkant met de matrixregel bovenaan. De andere scans van een kant
    // draaien mee met de gemeten draaiing ten opzichte van de eerste.
    try {
      const turns = (lines, base) => (p) => { const o = lines.offsets && lines.offsets[p]; return base == null || o == null ? null : base - o; };
      const labelOff = labelLines.offsets || {};
      // Het label is rechtop met lab.rot; de eerste labelkant-scan van de ring is (als er een
      // binnenring-scan is) die binnenring, dan rekenen via de draaiing van labelkant.png.
      const labelBase = sp.hub_label ? (labelOff[sp.label] == null ? null : (lab.rot || 0) + labelOff[sp.label]) : lab.rot || 0;
      const lt = turns(labelLines, labelBase), pt = turns(playLines, playMid ? -playMid.deg : null);
      const done = [], plain = [];
      for (const [slot, rot] of [["label", lt(sp.label)], ["label2", lt(sp.label2)], ["hub_label", lt(sp.hub_label)], ["hub_play", pt(sp.hub_play)], ["play", pt(sp.play)], ["play2", pt(sp.play2)]]) {
        if (!sp[slot]) continue;
        await slotArtwork(k, slot, sp[slot], rot || 0);
        (rot == null ? plain : done).push(ART_NAMES[slot]);
      }
      try { info.design = await scanThumb(sp.label); } catch (_) { info.design = null; }
      log(`Artwork opgeslagen en rechtgezet: ${done.join(", ") || "geen"}${plain.length ? `; niet gedraaid (draaiing niet te bepalen): ${plain.join(", ")}` : ""}.`);
    } catch (e) {
      log(`Artwork van de cd opslaan lukte niet: ${e.message || e}`);
    }
    // Het inlaykaartje: apart gehouden (bron "inlay"), want het telt pas bij de laatste controle.
    if (sp.inlay) {
      readSteps.step("inlay");
      try {
        const inl = await readInlay(sp.inlay);
        info.inlayRead = true;
        log(`Inlay gelezen (${inl.lines.length} regels, waarvan ${inl.turned} gedraaid): ${inl.lines.map((x) => x.text).join(" | ")}`);
        for (const b of findBarcodes(inl.lines)) {
          const v4 = b.lines.every((l) => confirmedBy(l.check, l.text));
          add("barcode", b.code, "inlay", "inlay", "", "ja", b.lines.map((l) => (l.check ? l.check.text : "")).join(" "), ["controlecijfer klopt", ...(v4 ? ["v4"] : [])], { kind: "box", img: "inlay", rot: inl.rot, boxes: b.lines.filter((l) => l.box).map((l) => ({ x: l.box.x / inl.W, y: l.box.y / inl.H, w: l.box.w / inl.W, h: l.box.h / inl.H })) });
        }
        // De ruggen (gedraaide tekst: artiest, titel en nummer op één regel) niet indelen in
        // velden; die komen hieronder als hele regel bij Overige tekst.
        const cls = classifyLabel(inl.lines.filter((l) => !l.turned));
        for (const c of cls) {
          if (c.field === "barcode") continue;
          const [ck, v4, via] = labelCheck(c.value, inl.lines);
          add(c.field, c.value, "inlay", "inlay", "", ck, v4, via, boxLoc("inlay", c.value, inl.lines, inl.W, inl.H, inl.rot));
        }
        // Alle tekst van de inlay komt in de tabel: wat bij geen veld hoort onder Overige tekst.
        const usedKeys = [...cls.map((c) => key(c.value)), ...findBarcodes(inl.lines).map((b) => b.code)];
        for (const l of inl.lines) {
          const k = key(l.text);
          if (!l.turned && usedKeys.some((u) => u.includes(k) || (k.length >= 6 && k.includes(u) && u.length >= 6))) continue;
          if (/^\d+$/.test(k) && findBarcodes(inl.lines).some((b) => b.code.includes(k))) continue;
          add("other", l.text, "inlay", "inlay", "", confirmedBy(l.check, l.text) ? "ja" : "nee", l.check ? l.check.text : "", ["v4"], boxLoc("inlay", l.text, [l], inl.W, inl.H, inl.rot));
        }
      } catch (e) {
        log(`Inlay lezen lukte niet: ${e.message || e}`);
      }
    }
    // Wat de cd zelf gaf tijdens het rippen.
    const ri = ripInfo[k];
    if (ri) {
      if (ri.mcn && !/^0+$/.test(ri.mcn)) add("barcode", ri.mcn, "cd (subkanaal)", "rip");
      for (const t of ri.tracks || []) if (t.isrc) add("isrc", `${t.number}. ${t.isrc}`, "cd (subkanaal)", "rip");
      if (ri.ids) add("disc_id", `AccurateRip ${ri.ids.id1.toString(16).padStart(8, "0")} · CDDB ${ri.ids.cddb.toString(16).padStart(8, "0")}`, "cd (inhoudsopgave)", "rip");
    }
    // Wat met een vaste betekenis volgt uit het gelezene (lokale lijsten, geen internet).
    deriveRows(info, add);
    info.state = "done";
    await readSteps.done("Klaar");
  } catch (e) {
    info.state = "failed";
    readSteps.fail(`Lezen mislukt: ${e.message || e}`);
    log(`Lezen mislukt: ${e.message || e}`);
  }
  readBusy = false;
  renderRead();
}

function renderRead(k = readShown) {
  const info = readInfo[k] || { rows: [] };
  $("read-which").textContent = k ? `– cd ${k}` : "";
  $("read-again").disabled = readBusy || !k;
  $("read-folder").disabled = !info.dir;
  $("read-discogs").disabled = readBusy || info.state === "busy" || !info.rows.length;
  $("read-analyse").disabled = $("read-discogs").disabled;
  $("read-mb").disabled = readBusy || !k || !info.dir;
  if (typeof renderDiscogs === "function") renderDiscogs(info.discogs);
  const how = { rip: "gelezen van de cd tijdens het rippen", scanner: "gescand (PaddleOCR v6)", inlay: "gescand van de inlay (PaddleOCR v6), telt als laatste controle" };
  const howCell = (r) => {
    let h = esc(how[r.how] || r.how);
    if ((r.how === "scanner" || r.how === "inlay") && r.check === "ja") {
      const v = r.via && r.via.length ? r.via : ["v4"];
      const say = { v4: "v4 las hetzelfde", "tweede scan": "tweede scan las hetzelfde" };
      h += `<br><span class="ok">bevestigd: ${v.map((x) => say[x] || x).join(" en ")}</span>`;
    }
    else if ((r.how === "scanner" || r.how === "inlay") && r.check === "nee") h += `<br><span class="warn">onbevestigd: v4 las ${r.v4 ? `"${esc(r.v4)}"` : "niets"} en de tweede scan gaf niet hetzelfde</span>`;
    return h;
  };
  // Kolom MusicBrainz: alleen als de gebruiker na de rip "Ja" koos.
  const mb = typeof mbColumn === "function" && k ? mbColumn(k, info) : null;
  const mbState = typeof mbInfo === "object" && mbInfo[k];
  $("mb-head").innerHTML = mb ? mb.head
    : mbState && mbState.choice === "nee" ? `<span class="muted">MusicBrainz: je koos na de rip "Nee", dus de kolom MusicBrainz blijft leeg.</span>`
    : mbState && mbState.state !== "done" ? `<span class="muted">MusicBrainz: niets gevonden voor deze cd.</span>` : "";
  const mbCell = (field) => {
    if (!mb) return `<td></td>`;
    const v = mb.f[field] || [];
    if (!v.length) return `<td></td>`;
    let h = v.map(esc).join("<br>");
    if (mb.conflict[field]) h += `<br><span class="err">${esc(mb.conflict[field])}</span>`;
    if (mb.note && mb.note[field]) h += `<br><span class="muted">${esc(mb.note[field])}</span>`;
    if (mb.diff[field]) h += `<br><span class="muted">andere MB-uitgave(n) met deze disc-ID: ${mb.diff[field].map(esc).join("; ")}</span>`;
    return `<td class="mono mb-col">${h}</td>`;
  };
  const html = [];
  // Kolom Inlay: alles wat op de inlay gelezen is, per veld naast de waarde van de cd.
  const hasInlay = info.rows.some((r) => r.how === "inlay") || !!info.inlayRead;
  $("read-inlay-head").classList.toggle("hidden", !hasInlay);
  const inlayCell = (field, span) => {
    if (!hasInlay) return "";
    const v = info.rows.filter((r) => r.field === field && r.how === "inlay");
    const h = v.map((r) => `${esc(r.value)}<br><span class="${r.check === "ja" ? "ok" : "warn"}">${r.check === "ja" ? `bevestigd: ${(r.via && r.via.length ? r.via : ["v4"]).map((x) => (x === "v4" ? "v4 las hetzelfde" : x)).join(" en ")}` : `onbevestigd: v4 las ${r.v4 ? `"${esc(r.v4)}"` : "niets"}`}</span>`).join("<br>");
    return `<td class="mono inlay-col"${span}>${h}</td>`;
  };
  // Kolom Cd-scan: alleen wat op de cd zelf zegt wélke persing het is (binnenring en
  // labelopdruk). De rest van het label telt alleen op de achtergrond mee voor het zoeken.
  const derived = (r) => /^afgeleid/.test(r.how || "");
  const scanVals = (field) => info.rows.filter((r) => r.field === field && r.how !== "inlay" && r.how !== "rip" && (PRESS_FIELDS.has(field) ? (!derived(r) || PRESS_DERIVED.has(field)) && (!LABEL_PRESS.has(field) || derived(r) || r.sides.some((x) => /^labelkant/.test(x))) : false));
  const ripCell = (field, span, used) => {
    const v = info.rows.filter((r) => r.field === field && r.how !== "inlay" && !used.includes(r) && (r.how === "rip" || derived(r)));
    const h = v.map((r) => `${esc(r.value)}<br><span class="muted">${esc(r.how === "rip" ? `${r.sides.join(", ")}, tijdens het rippen` : r.how)}</span>`).join("<br>");
    return `<td class="mono"${span}>${h}</td>`;
  };
  const rowFor = (field, name, press) => {
    const rows = press ? scanVals(field) : [];
    if (field === "design") {
      html.push(`<tr><td>${esc(name)}</td><td>${info.design ? `<img src="${info.design}" style="width:160px;height:160px;border:1px solid #ccc"><br><span class="muted">niet als tekst te lezen; zie labelkant.png in de map Artwork</span>` : `<span class="muted">${info.state === "busy" ? "…" : "zie labelkant.png in de map Artwork"}</span>`}</td><td></td>${inlayCell(field, "")}${mbCell(field)}<td>${info.design ? "labelkant" : ""}</td><td>${info.design ? "gescand" : ""}</td></tr>`);
      return;
    }
    if (!rows.length) {
      const cd = press ? `<td class="muted">${info.state === "busy" ? "…" : "niet gevonden"}</td>` : `<td class="muted">–</td>`;
      html.push(`<tr${press ? "" : ' class="rest"'}><td>${esc(name)}</td>${cd}${ripCell(field, "", [])}${inlayCell(field, "")}${mbCell(field)}<td></td><td></td></tr>`);
      return;
    }
    const span = rows.length > 1 ? ` rowspan="${rows.length}"` : "";
    rows.forEach((r, i) => html.push(`<tr><td>${i ? "" : esc(name)}</td><td class="mono">${esc(r.value)}${r.pieces ? `<br><span class="muted">stukken op dezelfde ring: ${esc(r.pieces)}</span>` : ""}</td>${i ? "" : ripCell(field, span, rows)}${i ? "" : inlayCell(field, span)}${i ? "" : mbCell(field).replace("<td", `<td${span}`)}<td>${esc(r.sides.join(", "))}</td><td>${howCell(r)}</td></tr>`));
  };
  html.push(`<tr class="grp"><td colspan="7">Wat zegt welke persing het is (staat alleen op de cd zelf)</td></tr>`);
  for (const [field, name] of PRESS_ROWS) rowFor(field, name, true);
  html.push(`<tr class="grp"><td colspan="7">Overige gegevens (rip, inlay, MusicBrainz; de labeltekst telt alleen mee bij het zoeken)</td></tr>`);
  for (const [field, name] of READ_ROWS) if (!PRESS_FIELDS.has(field)) rowFor(field, name, false);
  $("read-rows").innerHTML = html.join("");
}

$("read-again").onclick = () => readShown && readScans(readShown);
$("read-folder").onclick = () => {
  const info = readInfo[readShown];
  if (info && info.dir) invoke("open_folder", { path: info.dir });
};
