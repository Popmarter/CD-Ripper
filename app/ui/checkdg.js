// Check with Discogs: links de Discogs-release (nagebouwd uit de lokale dump, zoals Discogs hem
// toont), rechts de scans met een rondje op elke plek waar de app iets van die release gevonden
// heeft, en een pijl van het veld naar het rondje. Alleen een echte overeenkomst ("gelezen in
// de scan") krijgt een rondje; "lijkt erop" staat er alleen als tekst bij.

let ckCur = null; // { k, info, list: [cand], i }
const CK_COLORS = ["#d33", "#7a3fd1", "#e08a00", "#1a7f37", "#1565c0", "#00897b", "#c2185b", "#5d4037", "#3949ab", "#827717"];
const ckEsc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const CK_FIELD = { matrix: "Matrix / Runout", mastering_sid: "Mastering SID", mould_sid: "Mould SID", plant: "Perserij", engraved: "Gegraveerd", clamp: "Klemring" };
const CK_CODES = new Set(["matrix", "mould", "mastering", "catno", "labelcode", "pricecode"]);
const ckImgCache = {}; // sleutel -> { url, w, h, map(x, y) }

/** Welke regels van de scan passen bij een Discogs-waarde. kind: soort voor kdCheck. */
function ckFind(info, value, kind, fields) {
  const rows = info.rows.filter((r) => (r.how === "scanner" || r.how === "inlay" || r.how === "rip") && (!fields || fields.includes(r.field)));
  const res = kdCheck(value, rows.map((r) => r.value), kind);
  let hit = res.mark === "ok", seen = hit ? rows.filter((r) => r.value === res.seen) : [];
  // Codes (matrix, SID, catno, LC): bijna gelijk is niet gelijk (12 B7 is niet 12 B9). Alleen
  // als de ene code letterlijk in de andere staat (O/0 en I/L/1 tellen als hetzelfde teken).
  if (hit && CK_CODES.has(kind)) {
    const f = (t) => key(t).replace(/O/g, "0").replace(/[IL]/g, "1");
    const dv = f(value);
    seen = seen.filter((r) => { const sv = f(r.value); return sv.length >= 3 && (dv.includes(sv) || sv.includes(dv)); });
    hit = seen.length > 0;
  }
  return { hit, near: !hit && (res.mark === "ok" || res.mark === "deels" || res.mark === "lijkt") ? res.seen : "", rows: seen };
}

/** Alle velden van de release, elk met of het op de cd/inlay gevonden is. */
function ckItems(r, info, k) {
  const items = [];
  // Een vondst die alleen uit onbevestigde lezingen komt, staat er met die kanttekening bij.
  const unsure = (m) => !!m.hit && (m.rows || []).length > 0 && (m.rows || []).every((x) => x.check === "nee");
  const push = (sec, label, value, m = {}) => items.push({ sec, label, value, hit: !!m.hit, near: m.near || "", rows: m.rows || [], note: [m.note, unsure(m) ? "gelezen, niet bevestigd" : ""].filter(Boolean).join("; ") });
  const byField = (f) => info.rows.filter((x) => x.field === f && (x.how === "scanner" || x.how === "inlay"));
  const likeAny = (v, f) => { const rows = byField(f).filter((x) => likeness(key(x.value), key(v)) >= 0.85 || (key(v).length >= 4 && key(x.value).includes(key(v)))); return { hit: rows.length > 0, rows }; };
  push("kop", "Artiest", (r.artists || []).join(", "), likeAny((r.artists || []).join(" "), "artist"));
  push("kop", "Titel", r.title, likeAny(r.title, "title"));
  for (const l of r.labels || []) {
    const name = String(l.name || "").replace(/\s*\(\d+\)$/, "");
    const cat = l.catno && !/^none$/i.test(l.catno) ? ckFind(info, l.catno, "catno", ["catno"]) : { hit: false };
    const lab = likeAny(name, "label");
    push("label", "Label", `${name} – ${l.catno || ""}`, { hit: cat.hit || lab.hit, rows: [...(cat.rows || []), ...lab.rows], near: cat.near });
  }
  push("info", "Format", (r.formats || []).map((f) => [f.qty && f.qty !== "1" ? `${f.qty} ×` : "", f.name, ...(f.descriptions || []), f.text].filter(Boolean).join(", ")).join(" · "));
  push("info", "Country", r.country || "");
  push("info", "Released", r.released || "");
  // Tracklijst: het aantal tegen de rip (de cd is leidend), en de trackregels van label of inlay.
  const ri = typeof ripInfo === "object" ? ripInfo[k] : null;
  const ripSecs = ri && ri.tracks && ri.tracks.length ? ri.tracks.map((t) => t.sectors / 75) : null;
  const toc = ripSecs ? anToc(r, ripSecs) : { v: "onbekend" };
  const tl = (r.tracklist || []).filter((t) => String(t[0] || "").trim());
  push("tracks", "Tracklist", `${tl.length} tracks`, { hit: toc.v === "past", rows: byField("tracks"), note: toc.v === "past" ? `klopt met de rip (${ripSecs.length} tracks${toc.times ? `; ${toc.times}` : ""})` : toc.v === "past niet" ? toc.why : "geen rip om te vergelijken" });
  for (const c of r.companies || []) {
    const name = String(c.name || "").replace(/\s*\(\d+\)$/, "");
    push("companies", c.entity_type_name || "Company", name, ckFind(info, `${c.entity_type_name} – ${name}`, "plant"));
  }
  const kindOf = (t) => (/matrix|runout/i.test(t) ? "matrix" : /mould/i.test(t) ? "mould" : /mastering/i.test(t) ? "mastering" : /barcode/i.test(t) ? "barcode" : /label code/i.test(t) ? "labelcode" : /rights/i.test(t) ? "rights" : /price/i.test(t) ? "pricecode" : "other");
  for (const id of r.identifiers || []) {
    const v = String(id.value || "").trim();
    if (!/[A-Za-z0-9]/.test(v)) continue;
    const kind = kindOf(id.type || "");
    let m;
    if (kind === "barcode") {
      const d = v.replace(/\D/g, "");
      const rows = info.rows.filter((x) => x.field === "barcode" && String(x.value).replace(/\D/g, "").replace(/^0+/, "") === d.replace(/^0+/, ""));
      m = { hit: d.length >= 8 && rows.length > 0, rows };
    } else if (kind === "rights" && /[\/,]/.test(v)) {
      // BIEM/STEMRA: elk deel moet op de cd staan (op het label vaak los gelezen).
      const parts = v.split(/[\/,]/).map((x) => x.trim()).filter(Boolean).map((x) => ckFind(info, x, "rights"));
      m = { hit: parts.every((x) => x.hit), rows: parts.flatMap((x) => x.rows) };
    } else m = ckFind(info, v, kind);
    push("ids", `${id.type}${id.description ? ` (${id.description})` : ""}`, v, m);
  }
  if (r.notes) push("notes", "Notes", r.notes);
  return items;
}

/** De plaatjes waar rondjes op moeten, met per plaatje de rondjes { item, box (0–1) }. */
function ckPanels(items, cur, info) {
  const panels = new Map();
  const title = (path) => (/binnenring-speelkant/i.test(path) ? "Binnenring speelkant" : /binnenring-labelkant/i.test(path) ? "Binnenring labelkant" : path === cur.play ? "Speelkant" : path === cur.label ? "Labelkant" : "Scan");
  const panel = (key, t, src) => { if (!panels.has(key)) panels.set(key, { key, title: t, src, marks: [] }); return panels.get(key); };
  panel(`label:${cur.label}`, "Labelkant", { kind: "label", path: cur.label, rot: ckLabelRot(info) });
  // De binnenring staat er altijd bij: de speelkant (en de labelkant als die apart gescand is).
  const ringGeo = (path) => { for (const r of info.rows) for (const l of r.locs || []) if (l.kind === "ring" && l.path === path) return l; return null; };
  for (const path of [cur.hub_play || cur.play, cur.hub_label].filter(Boolean)) {
    const g = ringGeo(path);
    if (g || /binnenring-/i.test(path)) panel(`ring:${path}`, `${title(path)} (binnenring)`, { kind: "ring", path, cx: g ? g.cx : 0, cy: g ? g.cy : 0, ppm: g ? g.ppm : 0 });
  }
  items.forEach((it, n) => {
    if (!it.hit) return;
    for (const row of it.rows) for (const loc of row.locs || []) {
      if (loc.kind === "ring" && loc.path) panel(`ring:${loc.path}`, `${title(loc.path)} (binnenring)`, { kind: "ring", path: loc.path, cx: loc.cx, cy: loc.cy, ppm: loc.ppm }).marks.push({ n, loc });
      else if (loc.kind === "box" && loc.img === "label" && cur.label) panel(`label:${cur.label}`, "Labelkant", { kind: "label", path: cur.label, rot: loc.rot || 0 }).marks.push({ n, loc });
      else if (loc.kind === "box" && loc.img === "inlay" && cur.inlay) panel(`inlay:${cur.inlay}`, "Inlay", { kind: "inlay", path: cur.inlay, rot: loc.rot || 0 }).marks.push({ n, loc });
    }
  });
  // Wat op de binnenring gelezen is maar niet bij een Discogs-veld hoort: grijze rondjes.
  const used = new Set(items.filter((it) => it.hit).flatMap((it) => it.rows));
  const extra = ckExtras(info, used);
  for (const x of extra) for (const loc of x.row.locs || []) if (loc.kind === "ring" && panels.has(`ring:${loc.path}`)) panels.get(`ring:${loc.path}`).marks.push({ n: -1, x, loc });
  return [...panels.values()];
}

/** De rijen van de binnenring (matrix, SID, perserij, gegraveerd) die gelezen zijn. */
function ckExtras(info, used = new Set()) {
  const f = new Set(["matrix", "mastering_sid", "mould_sid", "plant", "engraved", "clamp"]);
  return info.rows.filter((r) => f.has(r.field) && !used.has(r) && (r.locs || []).some((l) => l.kind === "ring")).map((row, i) => ({ row, letter: String.fromCharCode(65 + i) }));
}

/** Hoeveel graden het label gedraaid moet worden om rechtop te staan (uit het lezen). */
function ckLabelRot(info) {
  for (const r of info.rows) for (const l of r.locs || []) if (l.kind === "box" && l.img === "label") return l.rot || 0;
  return 0;
}

/** Een plaatje voor een paneel, verkleind tot S pixels, met een functie die een punt op de
 *  scan (pixels van het origineel of 0–1) naar het paneel (0–1) omrekent. */
async function ckImage(src, S = 560) {
  const id = `${src.kind}:${src.path}:${src.rot || 0}`;
  if (ckImgCache[id]) return ckImgCache[id];
  let out;
  if (src.kind === "label") {
    const d = await loadDisc(src.path);
    try { const shot = fullDiscImage(d.bmp, d.pxPerMm, d.x, d.y, S, "", src.rot || 0); out = { url: "data:image/jpeg;base64," + shot.base64, aspect: 1 }; } finally { d.bmp.close(); }
  } else if (src.kind === "inlay") {
    const { bmp } = await loadScan(src.path, 1600);
    try {
      const swap = (src.rot || 0) % 180 !== 0, w = swap ? bmp.height : bmp.width, h = swap ? bmp.width : bmp.height, f = S / Math.max(w, h);
      const c = document.createElement("canvas"); c.width = Math.round(w * f); c.height = Math.round(h * f);
      const x = c.getContext("2d"); x.translate(c.width / 2, c.height / 2); x.rotate(((src.rot || 0) * Math.PI) / 180); x.scale(f, f);
      x.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
      out = { url: c.toDataURL("image/jpeg", 0.85), aspect: c.width / c.height };
    } finally { bmp.close(); }
  } else {
    // Binnenring: een losse binnenring-scan helemaal; van een hele cd-scan het vlak rond het midden.
    const { bmp, scale } = await loadScan(src.path, 2400);
    try {
      const hub = /binnenring-/i.test(src.path);
      const cx = src.cx * scale, cy = src.cy * scale, half = (hub ? Math.min(bmp.width, bmp.height) / 2 : 26 * src.ppm * scale);
      const x0 = hub ? 0 : cx - half, y0 = hub ? 0 : cy - half, side = hub ? Math.max(bmp.width, bmp.height) : 2 * half;
      const c = document.createElement("canvas"); c.width = c.height = S;
      const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, S, S); x.imageSmoothingQuality = "high";
      x.drawImage(bmp, x0, y0, side, side, 0, 0, S, S);
      out = { url: c.toDataURL("image/jpeg", 0.85), aspect: 1, map: (px, py) => ({ x: (px * scale - x0) / side, y: (py * scale - y0) / side }) };
    } finally { bmp.close(); }
  }
  ckImgCache[id] = out;
  return out;
}

/** Het vak (0–1) rond een gevonden plek. */
function ckBox(loc, img) {
  let pts = [];
  if (loc.kind === "ring" && img.map) {
    for (const s of loc.spots || []) for (let t = 0; t <= 8; t++) for (const dr of [-0.9, 0.9]) {
      const a = ((-90 + s.deg + (s.span * t) / 8) * Math.PI) / 180, rr = (s.r + dr) * loc.ppm;
      pts.push(img.map(loc.cx + rr * Math.cos(a), loc.cy + rr * Math.sin(a)));
    }
  } else for (const b of loc.boxes || []) pts.push({ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y + b.h });
  if (!pts.length) return null;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y), pad = 0.015;
  const x0 = Math.max(0, Math.min(...xs) - pad), y0 = Math.max(0, Math.min(...ys) - pad), x1 = Math.min(1, Math.max(...xs) + pad), y1 = Math.min(1, Math.max(...ys) + pad);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

async function ckRender() {
  const a = ckCur;
  if (!a) return;
  const c = a.list[a.i], r = c.r;
  const cur = scanProj && scanProj.list.find((d) => d.disc === a.k) || {};
  const o = a.outcome || {};
  const chosen = o.kind === "one" && o.release === r.id;
  $("ck-which").innerHTML = `<span class="${chosen ? "kd-green" : "kd-yellow"}" style="padding:2px 8px">${chosen ? "Gekozen" : "Past ook"}: ${ckEsc(kdTitle(r))}</span> <span class="muted">(${a.i + 1} van ${a.list.length})</span>`;
  $("ck-prev").disabled = a.list.length < 2;
  $("ck-next").disabled = a.list.length < 2;
  const items = ckItems(r, a.info, a.k);
  // Nummers en kleuren alleen voor gevonden velden.
  let n = 0;
  for (const it of items) if (it.hit) { it.num = ++n; it.color = CK_COLORS[(n - 1) % CK_COLORS.length]; }
  const badge = (it) => (it.hit ? `<span class="ck-m" style="background:${it.color}">${it.num}</span>` : "");
  const rowCls = (it) => (it.hit ? "ck-hit" : "ck-miss");
  const line = (it, i) => `<tr id="ck-i${i}" class="${rowCls(it)}"><td class="ck-k">${ckEsc(it.label)}:</td><td>${badge(it)}${ckEsc(it.value)}${it.note ? ` <i class="muted">(${ckEsc(it.note)})</i>` : ""}${!it.hit && it.near ? ` <i class="muted">(lijkt op wat de scan las: ${ckEsc(it.near)}; geen bewijs)</i>` : ""}</td></tr>`;
  const sec = (name) => items.map((it, i) => [it, i]).filter(([it]) => it.sec === name);
  const tl = (r.tracklist || []).filter((t) => String(t[0] || "").trim());
  let h = `<div class="ck-url">discogs.com/release/${r.id} · nagebouwd uit je Discogs-gegevens (dump)</div><div class="ck-hd">Discogs</div><div class="ck-body">`;
  const [art, tit] = sec("kop");
  h += `<h1><span id="ck-i${art[1]}" class="${rowCls(art[0])}">${badge(art[0])}${ckEsc(art[0].value)}</span> – <span id="ck-i${tit[1]}" class="${rowCls(tit[0])}">${badge(tit[0])}${ckEsc(tit[0].value)}</span></h1><table>`;
  for (const [it, i] of [...sec("label"), ...sec("info")]) h += line(it, i);
  h += `</table><h2>Tracklist</h2><table>`;
  for (const [it, i] of sec("tracks")) h += line(it, i);
  const show = tl.length > 8 ? [...tl.slice(0, 3), ["…", "", ""], ...tl.slice(-2)] : tl;
  for (const t of show) h += `<tr class="ck-miss"><td class="ck-k" style="width:40px">${ckEsc(t[0])}</td><td style="color:#111">${ckEsc(t[1])}</td><td style="width:50px;color:#111">${ckEsc(t[2] || "")}</td></tr>`;
  h += `</table>`;
  if (sec("companies").length) { h += `<h2>Companies, etc.</h2><table>`; for (const [it, i] of sec("companies")) h += line(it, i); h += `</table>`; }
  if (sec("ids").length) { h += `<h2>Barcode and Other Identifiers</h2><table>`; for (const [it, i] of sec("ids")) h += line(it, i); h += `</table>`; }
  // Wat op de binnenring staat maar bij geen enkel veld van deze release hoort.
  const usedRows = new Set(items.filter((it) => it.hit).flatMap((it) => it.rows));
  const extras = ckExtras(a.info, usedRows);
  if (extras.length) {
    h += `<h2>Op de binnenring gelezen, niet op Discogs</h2><table>`;
    for (const x of extras) h += `<tr class="ck-extra" id="ck-x${x.letter}"><td class="ck-k">${ckEsc(CK_FIELD[x.row.field] || x.row.field)}:</td><td><span class="ck-m" style="background:#777">${x.letter}</span>${ckEsc(x.row.value)} <i class="muted">(${x.row.check === "ja" ? "bevestigd" : "niet bevestigd"})</i></td></tr>`;
    h += `</table><p class="muted">Grijs met letter = op jouw cd gelezen, maar deze release noemt het niet. Klopt het, dan kun je het aan Discogs toevoegen.</p>`;
  }
  h += `<h2>Notes</h2>${r.notes ? `<div style="white-space:pre-wrap">${ckEsc(r.notes)}</div>` : `<div class="muted">(geen)</div>`}`;
  h += `<p class="muted">Groen met nummer = gevonden op jouw cd of inlay; het rondje met hetzelfde nummer rechts laat zien waar. Grijs = niet gevonden (geen bewijs, geen tegenbewijs).</p></div>`;
  $("ck-dg").innerHTML = h;
  // Rechts: de scans met rondjes.
  const panels = ckPanels(items, cur, a.info);
  const box = $("ck-scans");
  box.innerHTML = panels.map((p, j) => `<div class="ck-panel"><h3>${ckEsc(p.title)}</h3><div class="ck-img" id="ck-p${j}"><div class="muted">laden…</div></div></div>`).join("") || `<div class="muted">Geen scans.</div>`;
  ckArrows([]);
  const marks = [];
  for (const [j, p] of panels.entries()) {
    let img;
    try { img = await ckImage(p.src); } catch (e) { $(`ck-p${j}`).innerHTML = `<div class="muted">Plaatje laden lukte niet: ${ckEsc(e.message || e)}</div>`; continue; }
    if (ckCur !== a || a.list[a.i] !== c) return; // intussen een andere uitgave gekozen
    let inner = `<img src="${img.url}">`;
    for (const m of p.marks) {
      const b = ckBox(m.loc, img);
      if (!b) continue;
      if (m.n < 0) {
        // Grijs: gelezen, maar niet op Discogs.
        const id = `ck-c${j}-${marks.length}`;
        if (!marks.some((x) => x.from === `ck-x${m.x.letter}` && x.panel === j)) marks.push({ from: `ck-x${m.x.letter}`, to: id, color: "#888", panel: j });
        inner += `<div class="ck-c ck-grey" id="${id}" style="border-color:#888;left:${(b.x * 100).toFixed(2)}%;top:${(b.y * 100).toFixed(2)}%;width:${(b.w * 100).toFixed(2)}%;height:${(b.h * 100).toFixed(2)}%"><span class="ck-m" style="background:#777">${m.x.letter}</span></div>`;
        continue;
      }
      const it = items[m.n];
      const id = `ck-c${j}-${marks.length}`;
      // Eén pijl per veld per plaatje (een tracklijst heeft veel regels); de andere rondjes
      // dragen hetzelfde nummer.
      if (!marks.some((x) => x.from === `ck-i${m.n}` && x.panel === j)) marks.push({ from: `ck-i${m.n}`, to: id, color: it.color, panel: j });
      inner += `<div class="ck-c" id="${id}" style="border-color:${it.color};left:${(b.x * 100).toFixed(2)}%;top:${(b.y * 100).toFixed(2)}%;width:${(b.w * 100).toFixed(2)}%;height:${(b.h * 100).toFixed(2)}%"><span class="ck-m" style="background:${it.color}">${it.num}</span></div>`;
    }
    $(`ck-p${j}`).innerHTML = inner;
  }
  a.marks = marks;
  // Pijlen pas als de plaatjes staan.
  setTimeout(() => ckArrows(marks), 50);
}

/** Pijlen van de velden links naar de rondjes rechts (opnieuw bij scrollen of een andere maat). */
function ckArrows(marks) {
  const svg = $("ck-arrows"), host = $("ck-main");
  const W = host.getBoundingClientRect();
  svg.setAttribute("width", W.width); svg.setAttribute("height", W.height);
  let h = "";
  marks.forEach((m, i) => {
    const a = document.getElementById(m.from), b = document.getElementById(m.to);
    if (!a || !b) return;
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(), dg = $("ck-dg").getBoundingClientRect();
    if (ra.bottom < dg.top || ra.top > dg.bottom) return; // veld weggescrold
    const x1 = Math.min(ra.right, dg.right) - W.left - 2, y1 = ra.top + ra.height / 2 - W.top, x2 = rb.left - W.left, y2 = rb.top + rb.height / 2 - W.top, mx = (x1 + x2) / 2;
    h += `<marker id="ck-a${i}" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="${m.color}"/></marker>`;
    h += `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" stroke="${m.color}" stroke-width="2.5" fill="none" opacity=".85" marker-end="url(#ck-a${i})"/>`;
  });
  svg.innerHTML = h;
}

/** Vanaf Analyse: de gekozen uitgave eerst, dan de andere die nog passen. */
function ckOpen() {
  const an = anCur;
  if (!an || !an.res || !an.res.remaining.length) return;
  const o = an.res.outcome;
  const list = [...an.res.remaining].sort((x, y) => (o.kind === "one" && y.r.id === o.release) - (o.kind === "one" && x.r.id === o.release));
  ckCur = { k: an.k, info: an.info, list, i: 0, outcome: o };
  $("ck-title").textContent = `– cd ${an.k}`;
  showPage("page-check");
  ckRender();
}

$("an-check").onclick = ckOpen;
$("ck-back").onclick = () => showPage("page-analyse");
$("ck-prev").onclick = () => { if (!ckCur) return; ckCur.i = (ckCur.i + ckCur.list.length - 1) % ckCur.list.length; ckRender(); };
$("ck-next").onclick = () => { if (!ckCur) return; ckCur.i = (ckCur.i + 1) % ckCur.list.length; ckRender(); };
$("ck-open").onclick = () => { if (ckCur) invoke("open_url", { url: `https://www.discogs.com/release/${ckCur.list[ckCur.i].r.id}` }); };
$("ck-dg").addEventListener("scroll", () => ckCur && ckArrows(ckCur.marks || []));
$("ck-scans").addEventListener("scroll", () => ckCur && ckArrows(ckCur.marks || []));
window.addEventListener("resize", () => ckCur && ckArrows(ckCur.marks || []));
