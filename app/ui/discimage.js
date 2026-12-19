/* ===== SCAN LOGIC: find discs in a flatbed scan, crop the hub, unwrap the ring ===== */
// All sizes in millimetres; CD geometry per the Red Book (hole Ø15, data starts at Ø46).
const CD_GEOM = { holeR: 7.5, outerR: 60, ringMin: 7.8, ringMax: 24.5, hubHalf: 25.5 };

// Resolution stored in the file itself (JPEG JFIF density or PNG pHYs). 0 if unknown.
function readDpi(b) {
  if (b[0] === 0xFF && b[1] === 0xD8) {
    let i = 2;
    while (i + 14 < b.length && b[i] === 0xFF) {
      const marker = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
      if (marker === 0xE0 && b[i + 4] === 0x4A && b[i + 5] === 0x46 && b[i + 6] === 0x49 && b[i + 7] === 0x46) {
        const units = b[i + 11], xd = (b[i + 12] << 8) | b[i + 13];
        return units === 1 ? xd : units === 2 ? xd * 2.54 : 0;
      }
      if (marker === 0xDA) break;
      i += 2 + len;
    }
  } else if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) {
    let i = 8;
    while (i + 12 <= b.length) {
      const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
      const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
      if (type === "pHYs") {
        const ppm = ((b[i + 8] << 24) | (b[i + 9] << 16) | (b[i + 10] << 8) | b[i + 11]) >>> 0;
        return b[i + 16] === 1 ? ppm * 0.0254 : 0;
      }
      if (type === "IDAT" || type === "IEND") break;
      i += 12 + len;
    }
  }
  return 0;
}

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = -r; x <= r; x++) s += src[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = s / n;
      s += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / n;
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

// Radial-symmetry voting: every strong edge votes along its gradient line at distances dMin..dMax (px).
// All the concentric circles of a CD (hole, stacking ring, mirror band, outer edge) vote for the same point.
function radialVotes(gray, w, h, dMin, dMax, edgeFrac = 0.12) {
  const g = boxBlur(gray, w, h, 1);
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h), mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const a = g[i - w - 1], b = g[i - w], c = g[i - w + 1], d = g[i - 1], f = g[i + 1], p = g[i + w - 1], q = g[i + w], r = g[i + w + 1];
    gx[i] = (c + 2 * f + r) - (a + 2 * d + p);
    gy[i] = (p + 2 * q + r) - (a + 2 * b + c);
    mag[i] = Math.hypot(gx[i], gy[i]);
  }
  // Threshold: keep the strongest edgeFrac of pixels (estimated from a sample).
  const sample = [];
  const step = Math.max(1, Math.floor((w * h) / 40000));
  for (let i = 0; i < w * h; i += step) sample.push(mag[i]);
  sample.sort((a, b) => a - b);
  const thr = Math.max(1e-3, sample[Math.floor(sample.length * (1 - edgeFrac))]);
  const acc = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, m = mag[i];
    if (m < thr) continue;
    const ux = gx[i] / m, uy = gy[i] / m;
    for (let s = -1; s <= 1; s += 2) {
      for (let dd = dMin; dd <= dMax; dd++) {
        const vx = Math.round(x + s * ux * dd), vy = Math.round(y + s * uy * dd);
        if (vx < 0 || vy < 0 || vx >= w || vy >= h) break;
        acc[vy * w + vx] += 1;
      }
    }
  }
  return boxBlur(acc, w, h, 2);
}

// Coarse disc centres in a grayscale image at pxPerMm. Returns [{x, y, score}] in that image's pixels.
function findDiscCenters(gray, w, h, pxPerMm, maxDiscs = 6, minRel = 0.35) {
  const acc = radialVotes(gray, w, h, Math.round(6 * pxPerMm), Math.round(61 * pxPerMm));
  const sup = 105 * pxPerMm; // centres of two CDs are at least 120 mm apart
  const found = [];
  const work = acc.slice();
  for (let k = 0; k < maxDiscs; k++) {
    let best = -1, bi = -1;
    for (let i = 0; i < work.length; i++) if (work[i] > best) { best = work[i]; bi = i; }
    if (best <= 0 || (found.length && best < minRel * found[0].score)) break;
    const x = bi % w, y = Math.floor(bi / w);
    found.push({ x, y, score: best });
    const r = Math.ceil(sup);
    for (let yy = Math.max(0, y - r); yy < Math.min(h, y + r); yy++)
      for (let xx = Math.max(0, x - r); xx < Math.min(w, x + r); xx++)
        if ((xx - x) ** 2 + (yy - y) ** 2 < sup * sup) work[yy * w + xx] = 0;
  }
  return found;
}

// Precise centre within a crop that is centred on the coarse guess (searches ±maxShiftMm).
function refineCenter(gray, w, h, pxPerMm, maxShiftMm = 5) {
  const acc = radialVotes(gray, w, h, Math.round(6 * pxPerMm), Math.round(25 * pxPerMm), 0.1);
  const cx = w / 2, cy = h / 2, R = maxShiftMm * pxPerMm;
  let best = -1, bx = cx, by = cy;
  for (let y = Math.max(0, Math.floor(cy - R)); y < Math.min(h, cy + R); y++)
    for (let x = Math.max(0, Math.floor(cx - R)); x < Math.min(w, cx + R); x++) {
      const v = acc[y * w + x];
      if (v > best) { best = v; bx = x; by = y; }
    }
  return { x: bx, y: by };
}

// Cut the ring open: rows run from the outer radius (top) to the inner radius (bottom), columns run clockwise.
// Text written clockwise with its top facing outwards (the usual way) comes out upright.
function unwrapRing(src, sw, sh, cx, cy, srcPxPerMm, rMin, rMax, a0, a1, outPxPerMm) {
  const W = Math.round(rMax * (a1 - a0) * outPxPerMm), H = Math.round((rMax - rMin) * outPxPerMm);
  const out = new Uint8ClampedArray(W * H * 4);
  for (let j = 0; j < H; j++) {
    const r = (rMax - (j + 0.5) / outPxPerMm) * srcPxPerMm;
    for (let i = 0; i < W; i++) {
      const a = a0 + (i + 0.5) / W * (a1 - a0);
      const x = cx + r * Math.cos(a), y = cy + r * Math.sin(a);
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      const o = (j * W + i) * 4;
      if (x0 < 0 || y0 < 0 || x0 + 1 >= sw || y0 + 1 >= sh) { out[o + 3] = 255; continue; }
      for (let c = 0; c < 3; c++) {
        const p = (yy, xx) => src[(yy * sw + xx) * 4 + c];
        out[o + c] = (p(y0, x0) * (1 - fx) + p(y0, x0 + 1) * fx) * (1 - fy) + (p(y0 + 1, x0) * (1 - fx) + p(y0 + 1, x0 + 1) * fx) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return { data: out, width: W, height: H };
}

// Grayscale + stretch the 1st..99th percentile to full range: makes etched text stand out.
function stretchGray(img) {
  const d = img.data, n = d.length / 4, hist = new Uint32Array(256), lum = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const v = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) | 0; lum[i] = v; hist[v]++; }
  let lo = 0, hi = 255, s = 0;
  for (; lo < 255 && (s += hist[lo]) < n * 0.01; lo++);
  s = 0;
  for (; hi > 0 && (s += hist[hi]) < n * 0.01; hi--);
  const k = 255 / Math.max(1, hi - lo);
  for (let i = 0; i < n; i++) { const v = (lum[i] - lo) * k; d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; }
  return img;
}

// Local contrast: stretch each row using the brightness range of the rows around it (±win),
// so faint text in the dark mirror band and in the bright clear hub both stand out.
function localStretchGray(img, win = 20) {
  const { width: W, height: H, data: d } = img, lum = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) lum[i] = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) | 0;
  const hist = new Uint32Array(256);
  let count = 0;
  const addRow = (y, s) => { for (let x = 0; x < W; x++) hist[lum[y * W + x]] += s; count += s * W; };
  for (let y = 0; y < Math.min(H, win); y++) addRow(y, 1);
  for (let y = 0; y < H; y++) {
    if (y + win < H) addRow(y + win, 1);
    if (y - win - 1 >= 0) addRow(y - win - 1, -1);
    let lo = 0, hi = 255, acc = 0;
    for (; lo < 255 && (acc += hist[lo]) < count * 0.02; lo++);
    acc = 0;
    for (; hi > 0 && (acc += hist[hi]) < count * 0.02; hi--);
    const k = 255 / Math.max(70, hi - lo);
    for (let x = 0; x < W; x++) {
      const v = Math.max(0, Math.min(255, (lum[y * W + x] - lo) * k)), o = (y * W + x) * 4;
      d[o] = d[o + 1] = d[o + 2] = v; d[o + 3] = 255;
    }
  }
  return img;
}

/* --- Browser part (canvas) --- */
function grayFromBitmap(bmp, sx, sy, sw, sh, scale) {
  const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#808080"; ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data, g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
  return { g, w, h };
}

function locateDiscs(bmp, pxPerMm) {
  const coarse = Math.min(1, 4 / pxPerMm);
  const { g, w, h } = grayFromBitmap(bmp, 0, 0, bmp.width, bmp.height, coarse);
  return findDiscCenters(g, w, h, pxPerMm * coarse).map(c => refineDisc(bmp, pxPerMm, c.x / coarse, c.y / coarse));
}

function refineDisc(bmp, pxPerMm, x, y) {
  const half = 30 * pxPerMm, fine = Math.min(1, 12 / pxPerMm);
  const { g, w, h } = grayFromBitmap(bmp, x - half, y - half, 2 * half, 2 * half, fine);
  const r = refineCenter(g, w, h, pxPerMm * fine);
  return { x: x - half + r.x / fine, y: y - half + r.y / fine };
}

function canvasToShot(c, label) {
  const dataUrl = c.toDataURL("image/jpeg", 0.92);
  return { dataUrl, base64: dataUrl.split(",")[1], mediaType: "image/jpeg", label };
}

// Images for one disc: an overview of the hub and four overlapping unwrapped strips of the ring.
function discImages(bmp, pxPerMm, cx, cy) {
  const half = CD_GEOM.hubHalf * pxPerMm;
  const hubPx = Math.min(1500, Math.round(2 * half));
  const hubScale = hubPx / (2 * half);
  const hub = document.createElement("canvas"); hub.width = hub.height = hubPx;
  const hctx = hub.getContext("2d", { willReadFrequently: true });
  hctx.fillStyle = "#000"; hctx.fillRect(0, 0, hubPx, hubPx);
  hctx.imageSmoothingQuality = "high";
  hctx.drawImage(bmp, cx - half, cy - half, 2 * half, 2 * half, 0, 0, hubPx, hubPx);
  const shots = [canvasToShot(hub, "Overzicht van de hub (zoals gescand)")];

  // Sample the strips from a crop at (up to) 40 px/mm.
  const srcScale = Math.min(1, 40 / pxPerMm), sp = Math.round(2 * half * srcScale);
  const src = document.createElement("canvas"); src.width = src.height = sp;
  const sctx = src.getContext("2d", { willReadFrequently: true });
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(bmp, cx - half, cy - half, 2 * half, 2 * half, 0, 0, sp, sp);
  const sd = sctx.getImageData(0, 0, sp, sp).data;
  const outPx = Math.min(28, pxPerMm * srcScale);
  const seg = Math.PI / 2, overlap = 10 * Math.PI / 180;
  for (let k = 0; k < 4; k++) {
    const a0 = -Math.PI / 2 + k * seg - overlap / 2;
    const img = localStretchGray(unwrapRing(sd, sp, sp, sp / 2, sp / 2, pxPerMm * srcScale, CD_GEOM.ringMin, CD_GEOM.ringMax, a0, a0 + seg + overlap, outPx));
    // Top: the strip as scanned. Bottom: the same strip mirrored left-right, because some plants
    // (PDO, for one) engrave the text mirrored as seen from the playing side.
    const gap = 10, c = document.createElement("canvas"); c.width = img.width; c.height = 2 * img.height + gap;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#c00"; ctx.fillRect(0, 0, c.width, c.height);
    ctx.putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    const tmp = document.createElement("canvas"); tmp.width = img.width; tmp.height = img.height;
    tmp.getContext("2d").putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    ctx.save(); ctx.translate(img.width, img.height + gap); ctx.scale(-1, 1); ctx.drawImage(tmp, 0, 0); ctx.restore();
    shots.push(canvasToShot(c, `Ontrolde ring, deel ${k + 1} van 4 (vanaf ${["12", "3", "6", "9"][k]} uur met de klok mee; bovenkant = buitenrand; boven: zoals gescand, onder de rode lijn: gespiegeld)`));
  }
  return shots;
}
// The whole disc (one side) as a square crop, for reading the label and for the archive.
function fullDiscImage(bmp, pxPerMm, cx, cy, maxPx, label, rotateDeg = 0) {
  const half = (CD_GEOM.outerR + 1.5) * pxPerMm, px = Math.min(maxPx, Math.round(2 * half));
  const c = document.createElement("canvas"); c.width = c.height = px;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, px, px);
  ctx.imageSmoothingQuality = "high";
  if (rotateDeg) { ctx.translate(px / 2, px / 2); ctx.rotate(rotateDeg * Math.PI / 180); ctx.translate(-px / 2, -px / 2); }
  ctx.drawImage(bmp, cx - half, cy - half, 2 * half, 2 * half, 0, 0, px, px);
  return canvasToShot(c, label);
}
/* ===== END SCAN LOGIC ===== */

/* ===== SIDE DETECTION without AI =====
   The label side is printed: sharp edges (text, artwork) and often colour.
   The playing side is a smooth metallic mirror, at most with a soft rainbow sheen.
   Score = mean edge strength in the ring 26–56 mm from the centre, plus a little for colour
   variation. The two scans of one disc are compared with each other. */
function printedScore(bmp, pxPerMm, cx, cy) {
  return ringPrint(bmp, pxPerMm, cx, cy, 26, 56);
}

/** Hoe bedrukt is de ring van r0 tot r1 mm rond (cx, cy)? Randen (lichtsprongen) plus de
 *  spreiding van de kleurverzadiging: een bedrukt label scoort hoog, de glimmende speelkant laag.
 *  Voor de binnenring-scans (tot 30 mm) wordt de ring van 24 tot 29 mm gebruikt. */
function ringPrint(bmp, pxPerMm, cx, cy, r0mm, r1mm) {
  const s = Math.min(1, 4 / pxPerMm), R = (r1mm + 1) * pxPerMm;
  const w = Math.max(8, Math.round(2 * R * s));
  const c = document.createElement("canvas"); c.width = c.height = w;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#808080"; ctx.fillRect(0, 0, w, w);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, cx - R, cy - R, 2 * R, 2 * R, 0, 0, w, w);
  const d = ctx.getImageData(0, 0, w, w).data;
  const mm = w / (2 * (r1mm + 1)), r0 = r0mm * mm, r1 = r1mm * mm, mid = w / 2;
  const gray = i => d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
  let edge = 0, sat = 0, satSq = 0, n = 0;
  for (let y = 1; y < w - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const r = Math.hypot(x - mid, y - mid);
      if (r < r0 || r > r1) continue;
      const i = (y * w + x) * 4;
      const g = gray(i);
      edge += Math.abs(g - gray(i + 4)) + Math.abs(g - gray(i + 4 * w));
      const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      const sv = mx ? (mx - mn) / mx : 0;
      sat += sv; satSq += sv * sv; n++;
    }
  }
  if (!n) return 0;
  const satMean = sat / n, satStd = Math.sqrt(Math.max(0, satSq / n - satMean * satMean));
  return edge / n + 20 * satStd;
}

// Where is the disc on a single-disc scan? The detector, or else the middle of the scanned area.
function singleDisc(bmp, pxPerMm) {
  let found = [];
  try { found = locateDiscs(bmp, pxPerMm); } catch { found = []; }
  if (found.length) return { ...found[0], found: true };
  return { x: bmp.width / 2, y: bmp.height / 2, found: false };
}

// The ring cut open in four overlapping quarters, each as a single panel (and the same strip mirrored
// left-right as a separate image), sized for a local vision model: about `maxW` pixels wide.
function ringStrips(bmp, pxPerMm, cx, cy, maxW = 1200, offsetDeg = 0) {
  const half = CD_GEOM.hubHalf * pxPerMm;
  const seg = Math.PI / 2, overlap = 10 * Math.PI / 180;
  const outPx = Math.min(28, maxW / (CD_GEOM.ringMax * (seg + overlap)));
  const srcScale = Math.min(1, (outPx * 1.5) / pxPerMm), sp = Math.round(2 * half * srcScale);
  const src = document.createElement("canvas"); src.width = src.height = sp;
  const sctx = src.getContext("2d", { willReadFrequently: true });
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(bmp, cx - half, cy - half, 2 * half, 2 * half, 0, 0, sp, sp);
  const sd = sctx.getImageData(0, 0, sp, sp).data;
  const out = [];
  for (let k = 0; k < 4; k++) {
    const a0 = -Math.PI / 2 + k * seg - overlap / 2 + offsetDeg * Math.PI / 180;
    const img = localStretchGray(unwrapRing(sd, sp, sp, sp / 2, sp / 2, pxPerMm * srcScale, CD_GEOM.ringMin, CD_GEOM.ringMax, a0, a0 + seg + overlap, outPx));
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
    c.getContext("2d").putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    const m = document.createElement("canvas"); m.width = img.width; m.height = img.height;
    const mctx = m.getContext("2d"); mctx.translate(img.width, 0); mctx.scale(-1, 1); mctx.drawImage(c, 0, 0);
    out.push({ plain: c.toDataURL("image/jpeg", 0.92).split(",")[1], mirrored: m.toDataURL("image/jpeg", 0.92).split(",")[1] });
  }
  return out;
}

// Direction of the printed text lines on the label side, without AI: edge points of the
// label (ring 24–57 mm, outside the hub) projected onto a line at each angle; where the
// text lines line up, the projection is most peaked. Returns the clockwise screen angle
// (0..180) of the lines and how distinct the best angle is (best / median score).
function labelTextAngle(bmp, pxPerMm, cx, cy) {
  const W = 800, half = (CD_GEOM.outerR + 1.5) * pxPerMm, mm = W / (2 * (CD_GEOM.outerR + 1.5));
  const c = document.createElement("canvas"); c.width = c.height = W;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, W);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, cx - half, cy - half, 2 * half, 2 * half, 0, 0, W, W);
  const d = ctx.getImageData(0, 0, W, W).data;
  const g = new Float32Array(W * W);
  for (let i = 0; i < W * W; i++) g[i] = d[4 * i] * 0.3 + d[4 * i + 1] * 0.59 + d[4 * i + 2] * 0.11;
  const pts = [], mags = [];
  const m = W / 2;
  for (let y = 1; y < W - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const r = Math.hypot(x - m, y - m) / mm;
      if (r < 24 || r > 57) continue;
      const i = y * W + x;
      const v = Math.hypot(g[i + 1] - g[i - 1], g[i + W] - g[i - W]);
      mags.push(v);
      pts.push(x - m, y - m, v);
    }
  }
  const thr = [...mags].sort((a, b) => a - b)[Math.floor(mags.length * 0.9)];
  const X = [], Y = [], V = [];
  for (let k = 0; k < pts.length; k += 3) if (pts[k + 2] > thr) { X.push(pts[k]); Y.push(pts[k + 1]); V.push(pts[k + 2]); }
  const bins = new Float64Array(Math.ceil((2 * W) / 1.5));
  const score = (deg) => {
    const t = (deg * Math.PI) / 180, s = Math.sin(t), co = Math.cos(t);
    bins.fill(0);
    for (let k = 0; k < X.length; k++) bins[Math.floor((-X[k] * s + Y[k] * co + W) / 1.5)] += V[k];
    let e = 0;
    for (const b of bins) e += b * b;
    return e;
  };
  const coarse = [];
  for (let a = 0; a < 180; a += 1) coarse.push([score(a), a]);
  const sorted = coarse.map((x) => x[0]).sort((a, b) => a - b);
  let [best, angle] = coarse.reduce((a, b) => (b[0] > a[0] ? b : a));
  const a0 = angle;
  for (let k = -10; k <= 10; k++) {
    const sc = score(a0 + k / 10);
    if (sc > best) { best = sc; angle = a0 + k / 10; }
  }
  return { angle: (angle + 180) % 180, strength: best / sorted[Math.floor(sorted.length / 2)] };
}

// ---- Text lines of the mirror band, cut out whole ----
// The ring 7.8–24.5 mm holds a few thin bands of engraved text (matrix, IFPI codes, plant).
// Unrolling it in fixed quarters cuts long codes in two and leaves most of the picture empty.
// Here the text bands are found first (rows with many vertical strokes), each band is unrolled
// on its own radius all the way round, cut only where there is no text, and the pieces are
// stacked as lines in one picture. Text engraved upside down (seen from the centre) is handled
// by also offering the picture turned 180°.
function ringTextLines(bmp, pxPerMm, cx, cy, opts = {}) {
  const ppm = opts.pxPerMm || 22, maxW = opts.maxW || 1500;
  const half = CD_GEOM.hubHalf * pxPerMm;
  const srcScale = Math.min(1, (ppm * 1.6) / pxPerMm), sp = Math.round(2 * half * srcScale);
  const src = document.createElement("canvas"); src.width = src.height = sp;
  const sctx = src.getContext("2d", { willReadFrequently: true });
  sctx.imageSmoothingQuality = "high";
  // Labelkant: de binnenring is door het plastic heen te zien, maar de rasterpuntjes van de
  // labeldruk eromheen storen het lezen. Een lichte vervaging (0,045 mm) haalt ze weg.
  if (opts.blurMm) sctx.filter = `blur(${(opts.blurMm * pxPerMm * srcScale).toFixed(2)}px)`;
  sctx.drawImage(bmp, cx - half, cy - half, 2 * half, 2 * half, 0, 0, sp, sp);
  sctx.filter = "none";
  const sd = sctx.getImageData(0, 0, sp, sp).data;
  const spm = pxPerMm * srcScale;
  const lumOf = (img) => {
    const l = new Float32Array(img.width * img.height);
    for (let i = 0; i < l.length; i++) l[i] = img.data[4 * i] * 0.3 + img.data[4 * i + 1] * 0.59 + img.data[4 * i + 2] * 0.11;
    return l;
  };
  // 1. Bands: unroll the whole ring at a modest scale (radius vertical, angle horizontal).
  const rMin = CD_GEOM.ringMin, rMax = CD_GEOM.ringMax, a0 = -Math.PI / 2;
  const probe = unwrapRing(sd, sp, sp, sp / 2, sp / 2, spm, rMin, rMax, a0, a0 + 2 * Math.PI, 8);
  const pl = lumOf(probe), PW = probe.width, PH = probe.height;
  const rowE = new Float32Array(PH);
  // Per stuk van 15° rond de ring: een korte tekst (IFPI L002) op een verder lege straal
  // valt anders weg in het gemiddelde over de hele ronde.
  const SEG = 24, segW = Math.floor(PW / SEG);
  for (let y = 0; y < PH; y++) {
    let best = 0;
    for (let s0 = 0; s0 + segW <= PW; s0 += segW) {
      let e = 0;
      for (let x = s0; x < s0 + segW - 1; x++) e += Math.abs(pl[y * PW + x + 1] - pl[y * PW + x]);
      if (e > best) best = e;
    }
    rowE[y] = best / segW;
  }
  const sortedE = [...rowE].sort((a, b) => a - b), base = sortedE[Math.floor(PH * 0.3)];
  const bands = [];
  for (let y = 0; y < PH; y++) {
    if (rowE[y] < base * 1.8) continue;
    const last = bands[bands.length - 1];
    if (last && y - last.y1 <= 4) last.y1 = y;
    else bands.push({ y0: y, y1: y });
  }
  // Rows → radius (row 0 = rMax), with a margin of 0.6 mm; at least 1.2 mm high.
  const lines = [], fullBands = [];
  for (const b of bands) {
    let r1 = rMax - b.y0 / 8 + 0.6, r0 = rMax - (b.y1 + 1) / 8 - 0.6;
    if (r1 - r0 < 1.2) continue;
    r1 = Math.min(rMax, r1); r0 = Math.max(rMin, r0);
    // 2. This band all the way round (plus a bit), at true letter proportions for its radius.
    const rc = (r0 + r1) / 2, k = ppm * rc / rMax; // unwrapRing scales width by rMax
    const strip = unwrapRing(sd, sp, sp, sp / 2, sp / 2, spm, r0, r1, a0, a0 + 2 * Math.PI, ppm);
    // unwrapRing makes width = rMax*2π*ppm; resample columns so letters at radius rc keep their shape.
    const W = Math.round(rc * 2 * Math.PI * ppm), H = strip.height;
    const sl = lumOf(strip), SW = strip.width;
    const lum = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) lum[y * W + x] = sl[y * SW + Math.min(SW - 1, Math.floor((x * SW) / W))];
    // De hele band rond (plus 20° overlap over de naad), voor het zoeken naar tekst met
    // PaddleOCR: ook kleine tekst naast lege balken (IFPI-codes) blijft zo binnen beeld.
    {
      const gapB = 14, extra = Math.round(W * 20 / 360), BW = W + extra;
      const img = new ImageData(BW, H);
      for (let yy = 0; yy < H; yy++) for (let x = 0; x < BW; x++) {
        const v = lum[yy * W + (x % W)], o = 4 * (yy * BW + x);
        img.data[o] = img.data[o + 1] = img.data[o + 2] = v; img.data[o + 3] = 255;
      }
      const st = new ImageData(localStretchGray(img, Math.max(4, Math.round(H / 3))).data, BW, H);
      const one = document.createElement("canvas"); one.width = BW + 2 * gapB; one.height = H + 2 * gapB;
      const octx = one.getContext("2d"); octx.fillStyle = "#fff"; octx.fillRect(0, 0, one.width, one.height);
      octx.putImageData(st, gapB, gapB);
      fullBands.push({ canvas: one, r0, r1, r: rc, W, gap: gapB, ppm, deg: 0 });
    }
    // Column energy (vertical strokes) and where the gaps are.
    const colE = new Float32Array(W);
    for (let x = 0; x < W; x++) {
      let e = 0;
      const x1 = (x + 1) % W;
      for (let y = 0; y < H; y++) e += Math.abs(lum[y * W + x1] - lum[y * W + x]);
      colE[x] = e / H;
    }
    const win = Math.max(2, Math.round(ppm * 0.4)), sm = new Float32Array(W);
    for (let x = 0; x < W; x++) { let s = 0; for (let d = -win; d <= win; d++) s += colE[(x + d + W) % W]; sm[x] = s / (2 * win + 1); }
    const sortedC = [...sm].sort((a, b) => a - b), cBase = sortedC[Math.floor(W * 0.2)], cTop = sortedC[Math.floor(W * 0.95)];
    if (cTop < cBase * 2.2) continue; // no text in this band
    const thr = cBase + 0.25 * (cTop - cBase);
    const empty = (x) => sm[(x + W) % W] < thr;
    // Start at the middle of the longest gap, so no text is cut at the seam.
    let best = 0, bestAt = 0, run = 0;
    for (let x = 0; x < 2 * W; x++) {
      if (empty(x)) { run++; if (run > best) { best = run; bestAt = x - Math.floor(run / 2); } } else run = 0;
    }
    if (best >= W) continue;
    const start = bestAt % W;
    // Walk round and cut into pieces: only in gaps of at least 1.5 mm, else hard cut with overlap.
    const minGap = Math.round(ppm * 1.5);
    let s = start;
    const end = start + W;
    while (s < end) {
      while (s < end && empty(s)) s++;
      if (s >= end) break;
      let e = s, lastGapMid = -1, g = 0;
      for (let x = s; x < Math.min(end, s + maxW); x++) {
        if (empty(x)) { g++; if (g >= minGap) lastGapMid = x - Math.floor(g / 2); } else { if (g >= minGap * 3 && x - s > 0) break; g = 0; }
        e = x;
      }
      let cut = e + 1, hard = false;
      if (cut - s >= maxW) {
        if (lastGapMid > s) cut = lastGapMid;
        else {
          // No gap (a band full of text or clock marks): cut where it is quietest in the
          // last third, and start the next piece 6 mm earlier so nothing is lost.
          hard = true;
          let q = Infinity;
          for (let x = s + Math.round(maxW * 0.66); x < s + maxW - Math.round(ppm * 0.5); x++) if (sm[x % W] < q) { q = sm[x % W]; cut = x; }
        }
      }
      // trim empty columns at the end, keep 0.5 mm margin
      let t = cut;
      while (t > s && empty(t - 1)) t--;
      const pad = Math.round(ppm * 1.2);
      const x0 = s - pad, x1 = Math.min(hard ? cut : t + pad, s + maxW);
      // Keep pieces wide enough for a few letters.
      if (x1 - x0 > ppm * 3) {
        // Join with the previous piece of this band when the gap is a normal space in a code
        // (up to 8 mm) and the whole still fits: "CDEPC-463390   12   B9" stays one line.
        const prev = lines[lines.length - 1];
        if (prev && prev.lum === lum && x0 - prev.x1 < ppm * 8 && x1 - prev.x0 <= maxW) prev.x1 = x1;
        else lines.push({ lum, W, H, x0, x1, r: rc, r0, r1 });
      }
      s = hard ? cut - Math.round(ppm * 6) : cut;
      if (s <= x0) s = x0 + maxW;
    }
  }
  // 3. Stack: outer lines first, each with local contrast stretch, white gaps between.
  lines.sort((a, b) => b.r - a.r);
  const gap = 14, outW = Math.min(maxW + 2 * Math.round(ppm * 1.2), Math.max(64, ...lines.map((l) => l.x1 - l.x0)));
  const outH = Math.max(1, lines.reduce((a, l) => a + l.H + gap, gap));
  const canvas = document.createElement("canvas"); canvas.width = outW; canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, outW, outH);
  let y = gap;
  for (const l of lines) {
    const w = l.x1 - l.x0, img = new ImageData(w, l.H);
    for (let yy = 0; yy < l.H; yy++) for (let x = 0; x < w; x++) {
      const v = l.lum[yy * l.W + (((l.x0 + x) % l.W) + l.W) % l.W], o = 4 * (yy * w + x);
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v; img.data[o + 3] = 255;
    }
    const st = new ImageData(localStretchGray(img, Math.max(4, Math.round(l.H / 3))).data, w, l.H);
    ctx.putImageData(st, 0, y);
    // Each line also on its own, with a white margin (small pictures are read best).
    const one = document.createElement("canvas"); one.width = w + 2 * gap; one.height = l.H + 2 * gap;
    const octx = one.getContext("2d"); octx.fillStyle = "#fff"; octx.fillRect(0, 0, one.width, one.height);
    octx.putImageData(st, gap, gap);
    const flip = (fn) => {
      const c = document.createElement("canvas"); c.width = one.width; c.height = one.height;
      const x = c.getContext("2d"); fn(x, c); x.drawImage(one, 0, 0);
      return c.toDataURL("image/jpeg", 0.92).split(",")[1];
    };
    l.img = {
      r: l.r,
      // Waar de regel in de ring ligt (graden, met de klok mee vanaf boven): zo zijn twee
      // lezingen van dezelfde plek als één regel te herkennen.
      deg: ((((l.x0 % l.W) + l.W) % l.W) / l.W) * 360,
      span: ((l.x1 - l.x0) / l.W) * 360,
      // Om een plek in het plaatje terug te rekenen naar de ring: kolom → graden, rij → straal.
      r0: l.r0, r1: l.r1, W: l.W, gap, ppm,
      plain: one.toDataURL("image/jpeg", 0.92).split(",")[1],
      turned: flip((x, c) => { x.translate(c.width, c.height); x.rotate(Math.PI); }),
      mirrored: flip((x, c) => { x.translate(c.width, 0); x.scale(-1, 1); }),
    };
    y += l.H + gap;
  }
  const variant = (fn) => {
    const c = document.createElement("canvas"); c.width = outW; c.height = outH;
    const x = c.getContext("2d"); fn(x); x.drawImage(canvas, 0, 0);
    return c.toDataURL("image/jpeg", 0.92).split(",")[1];
  };
  return {
    lines: lines.length,
    bands: fullBands,
    each: lines.map((l) => l.img),
    plain: canvas.toDataURL("image/jpeg", 0.92).split(",")[1],
    turned: variant((x) => { x.translate(outW, outH); x.rotate(Math.PI); }),
    mirrored: variant((x) => { x.translate(outW, 0); x.scale(-1, 1); }),
    mirroredTurned: variant((x) => { x.translate(0, outH); x.scale(1, -1); }),
  };
}

/** Witte top-hat op een ringstrook: haalt grote lichte vlakken weg (de blokjesring die PMDC en
 *  anderen rond de binnenring zetten) en laat dunne lichte lijnen staan (gegraveerde tekst).
 *  Zonder dit ziet de tekstzoeker de blokjes en de matrix samen als één lange regel ruis. */
function ringTopHat(src, ppm) {
  const W = src.width, H = src.height, c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.drawImage(src, 0, 0);
  const im = x.getImageData(0, 0, W, H), d = im.data, N = W * H;
  const g = new Float32Array(N);
  for (let i = 0; i < N; i++) g[i] = d[4 * i] * 0.3 + d[4 * i + 1] * 0.59 + d[4 * i + 2] * 0.11;
  // Breder dan een lijn van de tekst (ca. 0,15 mm), smaller dan een blokje (ca. 0,6 mm).
  const r = Math.max(1, Math.round(0.2 * ppm));
  const pass = (a, isMin, horiz) => {
    const o = new Float32Array(N);
    for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) {
      let v = isMin ? Infinity : -Infinity;
      for (let t = -r; t <= r; t++) {
        const X = horiz ? Math.min(W - 1, Math.max(0, xx + t)) : xx, Y = horiz ? y : Math.min(H - 1, Math.max(0, y + t));
        const q = a[Y * W + X];
        if (isMin ? q < v : q > v) v = q;
      }
      o[y * W + xx] = v;
    }
    return o;
  };
  const open = pass(pass(pass(pass(g, true, true), true, false), false, true), false, false);
  const th = new Float32Array(N);
  for (let i = 0; i < N; i++) th[i] = Math.max(0, g[i] - open[i]);
  const top = Float32Array.from(th).sort()[Math.floor(N * 0.995)] || 1;
  for (let i = 0; i < N; i++) { const v = Math.min(255, (th[i] / top) * 255); d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = v; }
  x.putImageData(im, 0, 0);
  return c;
}
