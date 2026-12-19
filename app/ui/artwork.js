// Artwork: de inlay en beide kanten van de cd rechtgezet en bijgesneden, verliesvrij (PNG)
// op de resolutie van de scan, in de map Artwork naast de rip.
// - Inlay: rechtgezet op de randen van het kaartje, witranden weg, 3 pixels ruimte rondom.
// - Cd: rechtgezet, alles buiten de cd wit, bijgesneden tot de cd met 3 pixels ruimte rondom.

const ART_MARGIN = 3; // pixels tussen de rand (van inlay of cd) en de snijlijn

/** De kleur van de klep: de mediaan van de randen van de scan (wat spierwit is, zoals de
 *  strook buiten de glasplaat, telt niet mee). Zonder klepkleur: wit. */
function artBackground(d, W, H) {
  const rs = [], gs = [], bs = [];
  const band = Math.max(2, Math.round(Math.min(W, H) * 0.03));
  const take = (x, y) => { const i = 4 * (y * W + x); if (Math.min(d[i], d[i + 1], d[i + 2]) >= 248) return; rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]); };
  const step = Math.max(1, Math.round(Math.min(W, H) / 400));
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) if (x < band || y < band || x >= W - band || y >= H - band) take(x, y);
  if (rs.length < 50) return { r: 255, g: 255, b: 255 };
  const med = (a) => a.sort((p, q) => p - q)[a.length >> 1];
  return { r: med(rs), g: med(gs), b: med(bs) };
}

/** Hoort deze pixel bij het voorwerp (niet de klep, niet spierwit)? */
function artIsObject(d, i, bg) {
  const r = d[i], g = d[i + 1], b = d[i + 2];
  if (Math.min(r, g, b) >= 248) return false;
  return Math.max(Math.abs(r - bg.r), Math.abs(g - bg.g), Math.abs(b - bg.b)) > 12;
}

/** Het grote vlak op een scan van de glasplaat dat van de klep afwijkt (de inlay). Geeft de punten
 *  (in pixels van bmp) van het grootste samenhangende vlak, of null. */
function artBlob(bmp, pxPerMm) {
  const W = bmp.width, H = bmp.height;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const x = c.getContext("2d", { willReadFrequently: true }); x.drawImage(bmp, 0, 0);
  const d = x.getImageData(0, 0, W, H).data;
  c.width = c.height = 0;
  // Anders dan de klep (de kleur aan de randen gemeten).
  const bg = artBackground(d, W, H);
  const dark = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) dark[i] = artIsObject(d, 4 * i, bg) ? 1 : 0;
  // Cellen van ~2 mm: een cel telt als er genoeg niet-wit in zit (stofjes vallen weg).
  const cs = Math.max(2, Math.round(2 * pxPerMm)), gw = Math.ceil(W / cs), gh = Math.ceil(H / cs);
  const cell = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let n = 0, t = 0;
    for (let y = gy * cs; y < Math.min(H, gy * cs + cs); y++) for (let xx = gx * cs; xx < Math.min(W, gx * cs + cs); xx++) { n += dark[y * W + xx]; t++; }
    cell[gy * gw + gx] = n > t * 0.04 ? 1 : 0;
  }
  // Het grootste samenhangende vlak (cellen die elkaar raken, ook schuin).
  const lab = new Int32Array(gw * gh); let best = 0, bestN = 0, id = 0;
  for (let i = 0; i < gw * gh; i++) {
    if (!cell[i] || lab[i]) continue;
    id++; let n = 0; const st = [i]; lab[i] = id;
    while (st.length) {
      const j = st.pop(); n++;
      const jx = j % gw, jy = (j / gw) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = jx + dx, ny = jy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const k = ny * gw + nx;
        if (cell[k] && !lab[k]) { lab[k] = id; st.push(k); }
      }
    }
    if (n > bestN) { bestN = n; best = id; }
  }
  if (!best) return null;
  // Gaten binnen het vlak (witte stukken op de inlay) doen niet mee: alleen de rand telt.
  const pts = [];
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    if (lab[gy * gw + gx] !== best) continue;
    for (let y = gy * cs; y < Math.min(H, gy * cs + cs); y++) for (let xx = gx * cs; xx < Math.min(W, gx * cs + cs); xx++) if (dark[y * W + xx]) pts.push(xx, y);
  }
  return pts;
}

/** De draaiing (graden, -8…8) waarbij het vlak de kleinste rechthoek vult, en die rechthoek
 *  (in het gedraaide assenstelsel). */
function artFit(pts, scale = 1) {
  const box = (a) => {
    const co = Math.cos(a), si = Math.sin(a);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      const x = pts[i] * scale, y = pts[i + 1] * scale;
      const rx = x * co - y * si, ry = x * si + y * co;
      if (rx < x0) x0 = rx; if (rx > x1) x1 = rx; if (ry < y0) y0 = ry; if (ry > y1) y1 = ry;
    }
    return { x0, x1, y0, y1, area: (x1 - x0) * (y1 - y0) };
  };
  let best = { deg: 0, ...box(0) };
  for (const step of [0.5, 0.1, 0.02]) {
    const c = best.deg;
    for (let d = c - step * 10; d <= c + step * 10 + 1e-9; d += step) {
      if (Math.abs(d) > 8) continue;
      const b = box((d * Math.PI) / 180);
      if (b.area < best.area) best = { deg: d, ...b };
    }
  }
  return best;
}

async function artPng(canvas, dpi) {
  const blob = await new Promise((ok) => canvas.toBlob(ok, "image/png"));
  return pngWithDpi(new Uint8Array(await blob.arrayBuffer()), dpi);
}

async function artSave(disc, name, png) {
  return invoke("art_write", png, { headers: { "x-disc": String(disc), "x-name": name } });
}

/** De inlay: van de scan het kaartje rechtzetten en uitsnijden, naar de map Artwork. */
async function inlayArtwork(disc, path) {
  const { bytes, bmp } = await loadScan(path);
  try {
    const dpi = readDpi(bytes) || settings.scan_dpi || 1200;
    // Zoeken op een kleine versie (max. 1500 px), uitsnijden op de volle scan.
    const s = Math.min(1, 1500 / Math.max(bmp.width, bmp.height));
    const small = await createImageBitmap(bmp, { resizeWidth: Math.round(bmp.width * s), resizeHeight: Math.round(bmp.height * s), resizeQuality: "high" });
    const pts = artBlob(small, (dpi / 25.4) * s);
    // De klepkleur van deze scan (aan de randen), om straks precies tot de inlay bij te snijden.
    const sc = document.createElement("canvas"); sc.width = small.width; sc.height = small.height;
    sc.getContext("2d").drawImage(small, 0, 0);
    const bg = artBackground(sc.getContext("2d").getImageData(0, 0, sc.width, sc.height).data, sc.width, sc.height);
    sc.width = sc.height = 0;
    small.close();
    if (!pts || pts.length < 200) throw new Error("geen inlay gevonden op de scan");
    // Precies op de volle scan: de rechthoek in volle pixels (punten uit de kleine versie,
    // terugschalen; een halve cel naar buiten zodat er niets van de rand afvalt).
    const fit = artFit(pts, 1 / s);
    const pad = 0.5 / s;
    const a = (fit.deg * Math.PI) / 180;
    const W = Math.round(fit.x1 - fit.x0 + 2 * pad) + 2 * ART_MARGIN, H = Math.round(fit.y1 - fit.y0 + 2 * pad) + 2 * ART_MARGIN;
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = "high";
    ctx.translate(ART_MARGIN + pad - fit.x0, ART_MARGIN + pad - fit.y0);
    ctx.rotate(a);
    ctx.drawImage(bmp, 0, 0);
    // De rand nog eens precies: na het draaien de witte rand eromheen tot op de pixel weg.
    const tight = artTrim(c, ART_MARGIN, bg);
    const png = await artPng(tight, dpi);
    c.width = c.height = 0; tight.width = tight.height = 0;
    // Het origineel in de map Scans blijft zoals de scanner het gaf.
    await artSave(disc, "inlay", png);
    return { path, deg: fit.deg, w: W, h: H };
  } finally {
    bmp.close();
  }
}

/** Snijdt de witte rand van een canvas weg tot op `margin` pixels van het eerste niet-witte. */
function artTrim(c, margin, bg) {
  const W = c.width, H = c.height;
  const d = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const nonWhite = (x, y) => artIsObject(d, 4 * (y * W + x), bg);
  // Een rij/kolom telt als er meer dan een paar niet-witte pixels in staan (geen stofje).
  const rowHas = (y) => { let n = 0; for (let x = 0; x < W; x++) if (nonWhite(x, y) && ++n > 3) return true; return false; };
  const colHas = (x) => { let n = 0; for (let y = 0; y < H; y++) if (nonWhite(x, y) && ++n > 3) return true; return false; };
  let y0 = 0, y1 = H - 1, x0 = 0, x1 = W - 1;
  while (y0 < y1 && !rowHas(y0)) y0++;
  while (y1 > y0 && !rowHas(y1)) y1--;
  while (x0 < x1 && !colHas(x0)) x0++;
  while (x1 > x0 && !colHas(x1)) x1--;
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1 + 2 * margin; out.height = y1 - y0 + 1 + 2 * margin;
  const o = out.getContext("2d");
  o.fillStyle = "#fff"; o.fillRect(0, 0, out.width, out.height);
  o.drawImage(c, x0, y0, x1 - x0 + 1, y1 - y0 + 1, margin, margin, x1 - x0 + 1, y1 - y0 + 1);
  return out;
}

/** Een kant van de cd: gedraaid (rot graden rechtsom), alles buiten de cd wit, bijgesneden
 *  tot de cd met 3 pixels ruimte. */
async function discArtwork(disc, path, name, rot = 0) {
  const { bytes, bmp } = await loadScan(path);
  try {
    const dpi = readDpi(bytes) || settings.scan_dpi || 1200;
    const ppm = dpi / 25.4;
    const { x, y } = singleDisc(bmp, ppm);
    const R = Math.ceil(CD_GEOM.outerR * ppm) + 1;
    const S = 2 * R + 2 * ART_MARGIN;
    const c = document.createElement("canvas"); c.width = c.height = S;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, S, S);
    ctx.save();
    ctx.beginPath(); ctx.arc(S / 2, S / 2, R, 0, 2 * Math.PI); ctx.clip();
    ctx.imageSmoothingQuality = "high";
    ctx.translate(S / 2, S / 2); ctx.rotate((rot * Math.PI) / 180); ctx.translate(-x, -y);
    ctx.drawImage(bmp, 0, 0);
    ctx.restore();
    const png = await artPng(c, dpi);
    c.width = c.height = 0;
    return await artSave(disc, name, png);
  } finally {
    bmp.close();
  }
}

/** Namen in de map Artwork (en Scans) per scan. */
const ART_NAMES = { inlay: "inlay", label: "labelkant", label2: "labelkant-2", hub_label: "binnenring-labelkant", hub_play: "binnenring-speelkant", play: "speelkant", play2: "speelkant-2" };

/** De binnenring-scan (3200 dpi, 60 × 60 mm): een cirkel van 30 mm rond het midden van de
 *  cd, gedraaid (rot graden rechtsom), buiten de cirkel wit, 3 pixels rand. */
async function hubArtwork(disc, path, name, rot = 0) {
  const d = await loadDisc(path);
  try {
    const R = Math.floor(Math.min(30 * d.pxPerMm, d.x, d.y, d.bmp.width - d.x, d.bmp.height - d.y));
    const S = 2 * R + 2 * ART_MARGIN;
    const c = document.createElement("canvas"); c.width = c.height = S;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, S, S);
    ctx.save();
    ctx.beginPath(); ctx.arc(S / 2, S / 2, R, 0, 2 * Math.PI); ctx.clip();
    ctx.imageSmoothingQuality = "high";
    ctx.translate(S / 2, S / 2); ctx.rotate((rot * Math.PI) / 180); ctx.translate(-d.x, -d.y);
    ctx.drawImage(d.bmp, 0, 0);
    ctx.restore();
    const png = await artPng(c, d.dpi);
    c.width = c.height = 0;
    return await artSave(disc, name, png);
  } finally {
    d.bmp.close();
  }
}

/** De Artwork-versie van één scan (slot zoals in de scanvolgorde). */
async function slotArtwork(disc, slot, path, rot = 0) {
  if (slot === "inlay") return (await inlayArtwork(disc, path)).path;
  if (/^hub_/.test(slot)) return hubArtwork(disc, path, ART_NAMES[slot], rot);
  return discArtwork(disc, path, ART_NAMES[slot], rot);
}

/** Op de prescan: waar ligt de inlay? Het gebied (mm) met 5 mm extra aan elke kant, of null. */
function inlayRegion(bmp, pxPerMm) {
  const pts = artBlob(bmp, pxPerMm);
  if (!pts || pts.length < 100) return null;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < pts.length; i += 2) { const x = pts[i], y = pts[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const mm = (v) => v / pxPerMm, Wm = mm(bmp.width), Hm = mm(bmp.height);
  if (mm(x1 - x0) < 60 || mm(y1 - y0) < 60) return null;
  const gx = Math.max(0, Math.floor(mm(x0) - 5)), gy = Math.max(0, Math.floor(mm(y0) - 5));
  return { x: gx, y: gy, w: Math.min(Math.ceil(Wm - gx), Math.ceil(mm(x1) + 5 - gx)), h: Math.min(Math.ceil(Hm - gy), Math.ceil(mm(y1) + 5 - gy)) };
}

/** Op een overzichtsscan: ligt er een inlay (rechthoek van ongeveer 151×118 mm) in plaats van
 *  een cd? Geeft { w, h } in mm of null. */
async function inlayOnPreview(bmp, pxPerMm) {
  const pts = artBlob(bmp, pxPerMm);
  if (!pts || pts.length < 100) return null;
  const fit = artFit(pts);
  const w = (fit.x1 - fit.x0) / pxPerMm, h = (fit.y1 - fit.y0) / pxPerMm;
  const big = Math.max(w, h), small = Math.min(w, h);
  // Een cd is rond en 120 mm; een inlay is rechthoekig en duidelijk breder.
  return big >= 135 && big / small >= 1.15 && big / small <= 1.5 ? { w: Math.round(w), h: Math.round(h) } : null;
}
