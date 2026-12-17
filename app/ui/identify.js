// Matching logic shared by the main window (cd page) and the Matrix Reader.
/* ===== MATCHING LOGIC (pure functions, also used by tests) ===== */
const CodeTypes = {
  matrix: "Matrix / Runout",
  mastering_sid: "Mastering SID",
  mould_sid: "Mould SID",
  label_code: "Label Code",
  catno: "Catalogusnr. (label)",
  barcode: "Barcode (in de cd)",
  artist: "Artiest (label)",
  title: "Titel (label)",
  other: "Overig",
};

// Uppercase, strip everything except letters/digits. Used for comparing identifiers.
function norm(s) {
  return (s || "").toUpperCase().normalize("NFKD").replace(/[^A-Z0-9]/g, "");
}

// Text a vision model makes up instead of reading: test patterns ("1234567890ABCDEF",
// "!@#$%^&*"), counting runs ("012345"), one character repeated, or far too long.
// Such a reading is dropped, never shown as a fact.
function looksInvented(text) {
  const u = String(text || "").toUpperCase(), n = norm(u);
  if (n.length > 40) return true;
  if (/[!@#$%^&*_~=+<>?]{3,}/.test(u)) return true;
  if (/(.)\1{5,}/.test(n)) return true;
  const digits = "01234567890", letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (let i = 0; i + 6 <= digits.length; i++) if (n.includes(digits.slice(i, i + 6))) return true;
  for (let i = 0; i + 5 <= letters.length; i++) if (n.includes(letters.slice(i, i + 5))) return true;
  return false;
}
/** Zelfde tekst, spaties en leestekens niet meegeteld; bij 6+ tekens mag één teken verschillen. */
function sameText(a, b) {
  const x = norm(a), y = norm(b);
  return x === y || (Math.min(x.length, y.length) >= 6 && levenshtein(x, y) <= 1);
}
/** Staat deze tekst letterlijk (op één teken na) in een regel die PaddleOCR op het label las? */
function inLabelText(lines, text) {
  const t = norm(text);
  if (t.length < 2) return false;
  return (lines || []).some((l) => {
    const n = norm(l.text || l);
    if (n.includes(t)) return true;
    if (t.length < 6) return false;
    for (let i = 0; i + t.length - 1 <= n.length; i++) for (const len of [t.length - 1, t.length, t.length + 1]) if (len > 0 && i + len <= n.length && levenshtein(t, n.slice(i, i + len)) <= 1) return true;
    return false;
  });
}

// Normalise the look-alike characters that OCR / etching often confuses.
function fuzzyNorm(s) {
  return norm(s).replace(/O/g, "0").replace(/[IL]/g, "1").replace(/S/g, "5").replace(/B/g, "8").replace(/Z/g, "2");
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Best similarity (0..1) of needle inside haystack: exact/substring = 1, otherwise
// best sliding-window edit similarity.
function containsSimilarity(needle, haystack) {
  if (!needle || !haystack) return 0;
  if (haystack.includes(needle)) return 1;
  const fn = fuzzyNorm(needle), fh = fuzzyNorm(haystack);
  if (fh.includes(fn)) return 0.95;
  if (fn.includes(fh) && fh.length >= 4) return 0.8 * fh.length / fn.length + 0.1;
  let best = 0;
  const L = fn.length;
  for (let len = Math.max(1, L - 2); len <= L + 2; len++) {
    for (let i = 0; i + len <= fh.length; i++) {
      const d = levenshtein(fn, fh.slice(i, i + len));
      best = Math.max(best, 1 - d / Math.max(L, len));
    }
  }
  if (fh.length < L - 2) best = Math.max(best, 1 - levenshtein(fn, fh) / L);
  return best;
}

// Which Discogs identifier types are relevant for a code type.
function typeFilter(codeType) {
  switch (codeType) {
    case "mastering_sid": return t => /mastering sid/i.test(t);
    case "mould_sid": return t => /mould sid/i.test(t);
    case "label_code": return t => /label code/i.test(t);
    case "catno": return () => false;
    case "barcode": return t => /barcode/i.test(t);
    case "matrix": return t => /matrix|runout/i.test(t);
    default: return () => true;
  }
}

// Score one release (Discogs /releases/{id} JSON) against the read codes.
// Returns { score 0..100, details:[{code, sim, matchedValue, info}] }
// Strict on purpose: a release only scores high when the disc's own numbers are on it.
function scoreRelease(release, codes) {
  const ids = (release.identifiers || []).map(i => ({ type: i.type || "", value: i.value || "", description: i.description || "" }));
  const weights = { matrix: 3, mastering_sid: 1.5, mould_sid: 1.5, label_code: 0.5, catno: 2, barcode: 3, other: 1 };
  // Readings that were not confirmed by a second, independent reading can only add points
  // when they match; they never lower a score or rule a release out.
  let confirmedTotal = 0;
  const catnos = (release.labels || []).map(l => l.catno || "").filter(c => c && !/none/i.test(c));
  const mismatch = {};
  // Key tokens of the matrix code (catalogue number like "GRACD208", job number like "10373831"):
  // they must be on the release. A misread digit or two in a long number still counts as "near".
  const hayVals = ids.map(i => i.value).concat((release.labels || []).map(l => l.catno || ""));
  const hayTokens = hayVals.flatMap(matrixTokens);
  const hayJoined = hayVals.map(v => norm(v).replace(/O/g, "0")).join("|");
  hayTokens.push(...hayVals.flatMap(v => String(v).toUpperCase().replace(/O/g, "0").match(/\d{4,}/g) || []));
  const tokens = codes.filter(c => c.type === "matrix" && !c.unconfirmed).flatMap(c => matrixTokens(c.text));
  const tokenCredits = tokens.map(t => tokenCredit(t, hayTokens, hayJoined));
  const exact = tokenCredits.filter(x => x === 1).length;
  const tokenScore = tokens.length ? tokenCredits.reduce((a, b) => a + b, 0) / tokens.length : 0;
  let total = 0, got = 0;
  const details = [];
  for (const c of codes) {
    const n = norm(c.text);
    if (n.length < 2) continue;
    if (c.type === "artist" || c.type === "title") {
      // Artist / title from the printed label: no points, but a clear mismatch means another album.
      const names = c.type === "artist" ? (release.artists || []).map(a => a.name.replace(/\s*\(\d+\)$/, "")) : [release.title || ""];
      const sim = Math.max(0, ...names.map(nm => Math.max(containsSimilarity(n, norm(nm)), containsSimilarity(norm(nm), n))));
      const various = names.some(nm => /various/i.test(nm)) || /various/i.test(c.text);
      details.push({ code: c, sim, matchedValue: `${c.type === "artist" ? "Artiest" : "Titel"}: ${names.join(", ")}`, info: false });
      if (!various && sim < 0.8) mismatch[c.type] = true;
      continue;
    }
    const filt = typeFilter(c.type);
    let best = 0, bestVal = null;
    if (c.type === "catno") {
      // Catalogue number from the printed label: compare with the release's catalogue numbers.
      for (const cn of catnos) {
        const m = norm(cn), letters = x => x.replace(/[^A-Z]/g, "");
        // Same number with or without a short suffix/prefix digit ("990 2281" ~ "9902281", "GRACD 208-2"),
        // but the letter prefix must agree ("VMD 79332-2" is not "79332-2").
        // One digit missing, extra or different ("EPC463902" for "EPC 463390 2") is a near match.
        const near = letters(m) === letters(n) && Math.min(m.length, n.length) >= 6 && levenshtein(m, n) === 1;
        const sim = m === n ? 1 : (m.length >= 5 && (n.includes(m) || m.includes(n)) && letters(m) === letters(n)) ? 0.95 : near ? 0.9 : containsSimilarity(n, m) * 0.85;
        if (sim > best) { best = sim; bestVal = `Catalogusnr.: ${cn}`; }
      }
      details.push({ code: c, sim: best, matchedValue: best >= 0.5 ? bestVal : null, info: false });
      if (!catnos.length) continue;
      if (c.unconfirmed) {
        if (best >= 0.9) { total += weights.catno * 0.5; got += weights.catno * 0.5 * best; }
        continue;
      }
      if (best < 0.9) mismatch.catno = true;
      total += weights.catno; confirmedTotal += weights.catno; got += weights.catno * (best >= 0.95 ? best : best >= 0.9 ? 0.7 : 0);
      continue;
    }
    if (c.type === "labeltext") {
      // All text that PaddleOCR found on the label. Artist, title and catalogue number of the
      // release must literally be on it; a different title (a compilation of the same artist)
      // or another catalogue number weighs heavily against the release.
      const lines = c.lines || [];
      const say = (what, val, found, w) => {
        details.push({ code: { ...c, text: val }, sim: found ? 1 : 0, matchedValue: found ? `${what} staat op het label: ${val}` : null, info: !found, absent: !found });
        total += w; confirmedTotal += w; if (found) got += w;
      };
      const artists = (release.artists || []).map(a => a.name.replace(/\s*\(\d+\)$/, ""));
      const aHit = artists.find(a => /various/i.test(a) || inLabelText(lines, a));
      say("Artiest", aHit || artists.join(", "), !!aHit, 0.5);
      if (release.title) {
        const tHit = inLabelText(lines, release.title);
        say("Titel", release.title, tHit, 1);
        if (!tHit && lines.length >= 3) mismatch.labelTitle = true;
      }
      const catLine = lines.some(l => /^[A-Z]{2,6}[\s-]?\d[\d\s.\/-]{3,}\d$/i.test(String(l).trim()));
      if (catLine && catnos.length && !codes.some(o => o.type === "catno" && !o.unconfirmed)) {
        const cHit = catnos.find(cn => inLabelText(lines, cn));
        say("Catalogusnr.", cHit || catnos.join(" / "), !!cHit, 2);
        if (!cHit) mismatch.catno = true;
      }
      for (const id of ids.filter(i => /label code/i.test(i.type))) if (inLabelText(lines, id.value)) say("Labelcode", id.value, true, 0.5);
      // Track list: song titles printed on the label against the release's track list.
      const tracks = (release.tracklist || []).filter(t => !t.type_ || t.type_ === "track").map(t => t.title).filter(t => norm(t).length >= 4);
      const songLines = lines.filter(l => /^\s*\d{1,2}\s*[.)]/.test(String(l))).length;
      if (tracks.length && songLines >= 3) {
        const found = tracks.filter(t => inLabelText(lines, t)).length, frac = found / tracks.length;
        details.push({ code: { ...c, text: `${found} van ${tracks.length} titels` }, sim: frac >= 0.5 ? 1 : 0, matchedValue: frac >= 0.5 ? `Tracklijst: ${found} van ${tracks.length} titels staan op het label` : null, info: frac < 0.5, absent: frac < 0.5 });
        total += 2; confirmedTotal += 2; got += 2 * Math.min(1, frac / 0.8);
        if (frac < 0.25) mismatch.labelTitle = true;
      }
      continue;
    }
    if (c.type === "barcode") {
      // Barcode from the disc's own subcode (hard data): compare digits, leading zeros ignored (UPC/EAN).
      const digits = x => String(x).replace(/\D/g, "").replace(/^0+/, "");
      const want = digits(c.text);
      const codesOn = ids.filter(id => /barcode/i.test(id.type)).map(id => id.value);
      const best = codesOn.some(v => digits(v) === want) ? 1 : 0;
      if (!codesOn.length) continue; // Discogs lists no barcode: no evidence either way
      details.push({ code: c, sim: best, matchedValue: best ? `Barcode: ${want}` : null, info: false });
      if (!best) mismatch.barcode = true;
      total += weights.barcode; confirmedTotal += weights.barcode; got += weights.barcode * best;
      continue;
    }
    for (const id of ids) {
      // Prefer identifiers of the right type; others count at a discount.
      const factor = filt(id.type) ? 1 : 0.85;
      const s = containsSimilarity(n, norm(id.value)) * factor;
      if (s > best) { best = s; bestVal = `${id.type}${id.description ? " (" + id.description + ")" : ""}: ${id.value}`; }
    }
    // Text without digits ("MASTERED BY DADC AUSTRIA", "Sony DADC") is printed on thousands of discs:
    // shown for information, never counted.
    const info = !/\d/.test(c.text);
    // An identifier that is absent on Discogs is weak evidence (many entries are incomplete),
    // so only count codes whose type Discogs actually lists for this release, or matrix codes.
    const typeListed = ids.some(id => filt(id.type));
    details.push({ code: c, sim: best, matchedValue: best >= 0.5 ? bestVal : null, info, absent: !typeListed && c.type !== "matrix" && c.type !== "other" });
    if (info) continue;
    if (c.unconfirmed) {
      if (best >= 0.95) { const w = (weights[c.type] ?? 1) * 0.5; total += w; got += w * best; }
      continue;
    }
    if (c.type === "label_code" && typeListed && best < 0.95 && c.confidence !== "low") mismatch.label_code = true;
    // Discogs lists no matrix for this release at all: no evidence either way.
    if (c.type === "matrix" && !ids.some(id => /matrix|runout/i.test(id.type))) { details[details.length - 1].absent = true; continue; }
    if (!typeListed && c.type !== "matrix") continue;
    const w = (weights[c.type] ?? 1) * (c.confidence === "low" ? 0.6 : 1);
    confirmedTotal += w;
    // Near misses earn little: 0.95+ counts fully, 0.80 → 0, in between linear up to half.
    let credit = best >= 0.95 ? best : best >= 0.8 ? 0.5 * (best - 0.8) / 0.15 : 0;
    // Token evidence can lift a matrix code that was read with a few wrong characters.
    if (c.type === "matrix" && exact) credit = Math.max(credit, tokenScore * (c.confidence !== "high" ? 0.85 : 0.8));
    total += w;
    got += w * credit;
  }
  let score = total ? Math.round(100 * got / total) : 0;
  // Only unconfirmed readings matched: at most "possible".
  if (!confirmedTotal) score = Math.min(score, 40);
  // Key tokens of the matrix code (catalogue number like "GRACD208", job number like "10373831"):
  // they must be on the release. A misread digit or two in a long number still counts as "near".
  if (tokens.length && ids.some(id => /matrix|runout/i.test(id.type))) {
    if (!exact) score = Math.min(score, 30);              // none of its own numbers on the release
    else if (exact < tokens.length) score = Math.min(score, 85);
  }
  // Contradictions from the printed label: another catalogue number, label code or artist means
  // another release, however well a (short) matrix number happens to match.
  if (mismatch.artist) score = Math.min(score, 25);
  else if (mismatch.labelTitle) score = Math.min(score, 30);
  else if (mismatch.barcode) score = Math.min(score, 40);
  else if (mismatch.catno || mismatch.label_code) score = Math.min(score, 55);
  else if (mismatch.title) score = Math.min(score, 70);
  // Ander album dan op het label staat (andere artiest of titel): niet in de gewone lijst.
  const otherAlbum = !!(mismatch.artist || mismatch.labelTitle || mismatch.title);
  return { score, details, tokens, exact, otherAlbum };
}

/* ===== 0.9.3: candidate-centred matching =====
 * Two layers. Facts (read digitally, or read the same twice) may steer hard and rule a
 * release out. Hints (every reading, also half-right ones) never rule anything out: per
 * Discogs candidate we measure how much of ITS data comes back in the scanned text. */

// Look-alikes that OCR and etching confuse, for comparing only.
function hintNorm(s) {
  return String(s || "").toUpperCase().normalize("NFKD").replace(/O/g, "0").replace(/[IL|]/g, "1");
}
// Normalised characters with their positions in the original text.
function mapped(s) {
  const t = hintNorm(s), out = [], pos = [];
  for (let i = 0; i < t.length; i++) if (/[A-Z0-9]/.test(t[i])) { out.push(t[i]); pos.push(i); }
  return { n: out.join(""), pos };
}
/** Where does `value` best occur (with typos) inside `text`? Semi-global edit distance.
 *  Returns { sim 0..1, seen: the matching piece of the original text }. */
function approxFind(value, text) {
  const v = mapped(value), t = mapped(text);
  const m = v.n.length, n = t.n.length;
  if (!m || !n) return { sim: 0, seen: "" };
  let prev = new Array(n + 1).fill(0), prevS = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i], curS = [0];
    for (let j = 1; j <= n; j++) {
      const sub = prev[j - 1] + (v.n[i - 1] === t.n[j - 1] ? 0 : 1), del = prev[j] + 1, ins = cur[j - 1] + 1;
      if (sub <= del && sub <= ins) { cur[j] = sub; curS[j] = prevS[j - 1]; }
      else if (del <= ins) { cur[j] = del; curS[j] = prevS[j]; }
      else { cur[j] = ins; curS[j] = curS[j - 1]; }
    }
    prev = cur; prevS = curS;
  }
  let best = 0;
  // Lowest distance; on a tie the piece whose length is closest to the value (a wrong last
  // character is a misread, not a shorter code).
  const off = (j) => Math.abs(j - prevS[j] - m);
  for (let j = 1; j <= n; j++) if (best === 0 || prev[j] < prev[best] || (prev[j] === prev[best] && off(j) < off(best))) best = j;
  const d = prev[best], st = prevS[best];
  const seen = st < best ? String(text).slice(t.pos[st], t.pos[best - 1] + 1) : "";
  return { sim: Math.max(0, 1 - d / m), seen };
}
/** Best place of `value` in any of the texts. */
function bestIn(value, texts) {
  let best = { sim: 0, seen: "", from: "" };
  for (const t of texts || []) {
    const r = approxFind(value, t.text ?? t);
    if (r.sim > best.sim) best = { ...r, from: t.from || "" };
  }
  return best;
}
/** Character diff for display: which characters of a and b differ (look-alikes equal). */
function diffMarks(a, b) {
  const A = mapped(a), B = mapped(b), m = A.n.length, n = B.n.length;
  const D = Array.from({ length: m + 1 }, (_, i) => { const r = new Array(n + 1).fill(0); r[0] = i; return r; });
  for (let j = 0; j <= n; j++) D[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) D[i][j] = Math.min(D[i - 1][j] + 1, D[i][j - 1] + 1, D[i - 1][j - 1] + (A.n[i - 1] === B.n[j - 1] ? 0 : 1));
  const ma = new Set(), mb = new Set();
  let i = m, j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && D[i][j] === D[i - 1][j - 1] + (A.n[i - 1] === B.n[j - 1] ? 0 : 1)) {
      if (A.n[i - 1] !== B.n[j - 1]) { ma.add(A.pos[i - 1]); mb.add(B.pos[j - 1]); }
      i--; j--;
    } else if (i > 0 && D[i][j] === D[i - 1][j] + 1) { ma.add(A.pos[i - 1]); i--; }
    else { mb.add(B.pos[j - 1]); j--; }
  }
  return { a: ma, b: mb };
}
// Similarity → credit: exact 1, one wrong character in a long code still most of it,
// another pressing (several characters different) only a little.
const hintCredit = (sim) => (sim >= 0.5 ? ((sim - 0.5) / 0.5) ** 2 : 0);

const MATCH_WEIGHTS = { matrix: 4, barcode: 3, catno: 2, title: 1.5, tracks: 1.5, artist: 1, label: 1, sid: 0.5, label_code: 0.5, country: 0.5, plant: 0.5 };

/** A distinctive code holds its own number: a word of at least 5 characters with a digit
 *  ("CPCD", "71363", "S1107G"). A plant line such as "1-1-2 CAPITOL JAX 2C" is on
 *  thousands of discs: it says where it was made, not which release it is. */
function isDistinctive(t) {
  return String(t || "").split(/[\s@·•|\/,;:]+/).some((w) => norm(w).length >= 5 && /\d/.test(w));
}

/** A label name without the generic words ("Gold Castle Records, Inc." → "GOLD CASTLE"). */
function labelCore(t) {
  return String(t || "").replace(/\s*\(\d+\)$/, "").replace(/\b(records?|recordings|music|inc|ltd|gmbh|corp|corporation|company|co|b\.?v|s\.?a)\b\.?/gi, " ").replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
}
const COUNTRY_WORDS = { AUSTRIA: ["Austria", "Europe"], GERMANY: ["Germany", "Europe", "West Germany"], HOLLAND: ["Netherlands", "Europe"], NETHERLANDS: ["Netherlands", "Europe"], UK: ["UK", "Europe"], ENGLAND: ["UK", "Europe"], FRANCE: ["France", "Europe"], ITALY: ["Italy", "Europe"], EEC: ["Europe"], EU: ["Europe"], USA: ["US"], "U.S.A.": ["US"], JAPAN: ["Japan"], CANADA: ["Canada"] };

/** Score one Discogs release against facts and hints.
 *  ev = { facts: [codes read for sure], ring: [{text, from}], label: [{text, from}], mcn }
 *  Returns { points, max, score, fields:[…], excluded, otherAlbum }. */
function matchRelease(release, ev) {
  const ids = (release.identifiers || []).map((i) => ({ type: i.type || "", value: String(i.value || "") }));
  const of = (re) => ids.filter((i) => re.test(i.type)).map((i) => i.value).filter((v) => norm(v).length >= 3);
  const catnos = (release.labels || []).map((l) => l.catno || "").filter((c) => norm(c).length >= 3 && !/none/i.test(c));
  const artists = (release.artists || []).map((a) => a.name.replace(/\s*\(\d+\)$/, "")).filter((a) => !/^various$/i.test(a));
  const tracks = (release.tracklist || []).filter((t) => !t.type_ || t.type_ === "track").map((t) => t.title).filter((t) => norm(t).length >= 4);
  const ring = ev.ring || [], label = ev.label || [], both = ring.concat(label);
  const facts = ev.facts || [];
  const fields = [];
  let points = 0, max = 0, excluded = "";
  const W = MATCH_WEIGHTS;
  // One field: Discogs values against the scanned texts; the best value counts.
  const field = (kind, name, values, texts, opts = {}) => {
    const w = W[kind];
    if (!texts.length && !opts.factOnly) return;
    // Not on Discogs: nothing to compare, so it does not count (no minus, no plus).
    if (!values.length) { fields.push({ kind, name, absent: true, w: 0 }); return; }
    max += w;
    let best = { sim: 0, seen: "", value: values[0] };
    for (const v of values) {
      if (!norm(v).length) continue;
      // Short names ("U2", "ABC"): only as a whole word, no typos.
      const r = norm(v).length < 4
        ? (() => { const re = new RegExp(`(^|[^A-Z0-9])${String(v).toUpperCase().replace(/[^A-Z0-9 ]/g, "").trim()}($|[^A-Z0-9])`); const t = texts.find((x) => re.test(String(x.text ?? x).toUpperCase())); return t ? { sim: 1, seen: v, from: t.from || "" } : { sim: 0, seen: "" }; })()
        : bestIn(v, texts);
      if (r.sim > best.sim) best = { ...r, value: v };
    }
    const credit = hintCredit(best.sim);
    points += w * credit;
    fields.push({ kind, name, value: best.value, seen: best.seen, from: best.from, sim: best.sim, credit, w });
  };
  // Facts first: they may rule a release out.
  const fact = (type) => facts.filter((c) => c.type === type && !c.unconfirmed);
  if (ev.mcn) {
    const digits = (x) => String(x).replace(/\D/g, "").replace(/^0+/, "");
    const bars = of(/barcode/i);
    if (bars.length) max += W.barcode;
    if (!bars.length) fields.push({ kind: "barcode", name: "Barcode", absent: true, w: 0, fact: true });
    else if (bars.some((b) => digits(b) === digits(ev.mcn))) { points += W.barcode; fields.push({ kind: "barcode", name: "Barcode", value: ev.mcn, seen: ev.mcn, sim: 1, credit: 1, w: W.barcode, fact: true, from: "subkanaal van de cd" }); }
    else { excluded = `barcode in de cd (${ev.mcn}) staat niet bij deze uitgave`; fields.push({ kind: "barcode", name: "Barcode", value: bars[0], seen: ev.mcn, sim: 0, credit: 0, w: W.barcode, fact: true, against: true }); }
  }
  // Discogs writes extra text into matrix values ("[DADC Austria logo] …", "… MASTERED BY
  // DADC AUSTRIA"); that is a separate line on the disc. Compare the code itself: without
  // [notes] and without the words that hold no digit.
  const matrixVals = of(/matrix|runout/i).filter((v) => /\d/.test(v)).flatMap((v) => {
    const clean = v.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
    const code = clean.split(" ").filter((w) => /\d/.test(w) || (w.length <= 3 && /^[A-Z]+$/i.test(w) && /\d/.test(clean))).join(" ");
    const core = clean.replace(/\b(MASTERED|MADE|MANUFACTURED|PRINTED)\b.*$/i, "").trim();
    return [...new Set([clean, core, code].filter((x) => norm(x).length >= 5))];
  });
  const plantVals = matrixVals.filter((v) => !isDistinctive(v));
  const codeVals = matrixVals.filter((v) => isDistinctive(v));
  field("matrix", "Matrix / runout", codeVals, ring);
  // A matrix code that is a fact (read the same twice) and is not exactly this release's
  // value: one character off is then another stamper / pressing ("12 B9" vs "12 B1"),
  // not a misread. Such a near hit counts for little.
  const mf = fields[fields.length - 1];
  if (mf && mf.kind === "matrix" && !mf.absent && mf.sim < 0.999 && fact("matrix").some((c) => norm(c.text).length >= 8 && isDistinctive(c.text))) {
    const exact = fact("matrix").some((c) => codeVals.some((v) => approxFind(v, c.text).sim >= 0.999));
    if (!exact && mf.credit > 0.3) { points -= mf.w * (mf.credit - 0.3); mf.credit = 0.3; mf.factNear = true; }
  }
  if (plantVals.length) field("plant", "Fabrieksregel", plantVals, ring);
  for (const c of fact("matrix")) {
    if (norm(c.text).length < 8 || !codeVals.length || !isDistinctive(c.text)) continue;
    const r = Math.max(...codeVals.map((v) => Math.max(approxFind(c.text, v).sim, approxFind(v, c.text).sim)));
    if (r < 0.7) { excluded = excluded || `matrixcode ${c.text} (zeker gelezen) staat niet bij deze uitgave`; fields.push({ kind: "matrix", name: "Matrix (feit)", value: matrixVals[0], seen: c.text, sim: r, credit: 0, w: 0, fact: true, against: true }); }
  }
  const sids = of(/sid/i);
  if (both.some((t) => /IFPI/i.test(t.text ?? t))) field("sid", "SID-code", sids, both);
  field("catno", "Catalogusnr.", catnos, both);
  for (const c of fact("catno")) {
    if (!catnos.length) continue;
    const r = Math.max(...catnos.map((v) => approxFind(v, c.text).sim));
    if (r < 0.8) excluded = excluded || `catalogusnummer ${c.text} (zeker gelezen) hoort niet bij deze uitgave`;
  }
  // Label name: Discogs labels against the label text; a label that is a fact and matches
  // none of this release's labels or companies rules it out (Gold Castle ≠ Capitol).
  const labelNames = [...new Set((release.labels || []).map((l) => labelCore(l.name)).filter((n) => norm(n).length >= 3))];
  if (label.length) field("label", "Label", labelNames, label);
  const companies = (release.companies || []).map((c) => labelCore(c.name)).filter((n) => norm(n).length >= 3);
  for (const c of facts.filter((c) => c.field === "label" && !c.unconfirmed)) {
    const core = labelCore(c.text), all = labelNames.concat(companies);
    if (norm(core).length < 4 || !labelNames.length) continue;
    const r = Math.max(...all.map((n) => Math.max(approxFind(n, core).sim, approxFind(core, n).sim)));
    if (r < 0.75) excluded = excluded || `label ${c.text} (zeker gelezen) hoort niet bij deze uitgave`;
  }
  if (label.length) {
    field("artist", "Artiest", artists, label);
    field("title", "Titel", release.title ? [release.title] : [], label);
  }
  if (label.some((t) => /\bLC\s?-?\s?\d{3,5}/i.test(t.text ?? t))) field("label_code", "Labelcode", of(/label code/i), label);
  const songLines = label.filter((t) => /^\s*\d{1,2}\s*[.)]/.test(t.text ?? t)).length;
  if (songLines >= 3 && tracks.length) {
    const found = tracks.filter((t) => bestIn(t, label).sim >= 0.85).length, frac = found / tracks.length;
    const credit = Math.min(1, frac / 0.8);
    max += W.tracks; points += W.tracks * credit;
    fields.push({ kind: "tracks", name: "Tracklijst", value: `${tracks.length} titels`, seen: `${found} van ${tracks.length} op het label`, sim: frac, credit, w: W.tracks, summary: true });
  }
  const made = label.map((t) => String(t.text ?? t).match(/MADE IN ([A-Z. ]+)/i)).find(Boolean);
  if (made) {
    const word = made[1].trim().toUpperCase(), want = COUNTRY_WORDS[word] || [word];
    const c = String(release.country || ""), hit = want.findIndex((x) => x.toUpperCase() === c.toUpperCase());
    const credit = hit === 0 ? 1 : hit > 0 ? 0.6 : 0;
    max += W.country; points += W.country * credit;
    fields.push({ kind: "country", name: "Land", value: c || "?", seen: made[0], sim: credit, credit, w: W.country, summary: true });
  }
  // A different album (other artist or title than printed on the label).
  const fa = fields.find((f) => f.kind === "artist" && !f.absent), ft = fields.find((f) => f.kind === "title" && !f.absent);
  const otherAlbum = !!(label.length >= 3 && ((fa && fa.sim < 0.75) || (ft && ft.sim < 0.75)));
  let score = max ? Math.round((100 * points) / max) : 0;
  if (excluded) score = Math.min(score, 20);
  return { points, max, score, fields, excluded, otherAlbum };
}

// Tokens worth checking in a matrix code: 4+ characters with at least one digit.
function matrixTokens(text) {
  return String(text || "").toUpperCase().split(/[\s\/·•|@*&,;:()]+/)
    .map(t => norm(t).replace(/O/g, "0"))
    .filter(t => t.length >= 4 && /\d/.test(t));
}
// 1 = exactly on the release, 0.6 = near (a digit or two off), 0 = absent.
function tokenCredit(tok, hayTokens, hayJoined) {
  // Letters+digits ("GRACD208") may be split on Discogs ("GRACD 208"): look in the joined value.
  // Pure numbers must match a whole number on the release, not a piece of a longer one.
  if (/[A-Z]/.test(tok) ? hayJoined.includes(tok) : hayTokens.includes(tok)) return 1;
  let best = 0;
  for (const h of hayTokens) {
    if (Math.abs(h.length - tok.length) > 2) continue;
    best = Math.max(best, 1 - levenshtein(fuzzyNorm(tok), fuzzyNorm(h)) / Math.max(tok.length, h.length));
  }
  return best >= 0.95 ? 1 : best >= 0.7 && tok.length >= 6 ? 0.6 : 0;
}

// Build the list of search strings sent to Discogs' "barcode" (identifier) search.
function buildQueries(codes) {
  const qs = [];
  const add = (q, weight, from, fallbackOnly = false) => {
    q = q.trim().replace(/\s+/g, " ");
    if (q.length < 4) return;
    if (!qs.some(x => x.q.toUpperCase() === q.toUpperCase())) qs.push({ q, weight, from, fallbackOnly });
  };
  const order = { catno: -1, matrix: 0, other: 1, mould_sid: 2, mastering_sid: 2, label_code: 3 };
  const sorted = [...codes].sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9));
  for (const c of sorted.filter(c => c.type === "barcode")) {
    // The disc's own barcode first: Discogs' barcode search hits it exactly.
    qs.push({ q: c.text.trim(), weight: 4, from: c });
  }
  for (const c of sorted) {
    if ((c.unconfirmed && !c.searchable) || c.type === "barcode" || c.type === "labeltext") continue; // a single, unconfirmed reading never drives a search
    const t = (c.text || "").trim();
    if (!t || c.type === "artist" || c.type === "title") continue; // searched separately, see searchDiscogs
    if (c.type === "catno") {
      // Printed catalogue number: searched with Discogs' catno field, only when the codes found nothing.
      if (norm(t).length >= 3) qs.push({ q: t, weight: 2, from: c, catno: true });
    } else if (c.type === "matrix" || c.type === "other") {
      // Text without digits ("Sony DADC") matches thousands of releases: use it only for scoring.
      if (!/\d/.test(t)) continue;
      // A plant line without its own number ("1-1-2 CAPITOL JAX 2C") is on thousands of
      // discs: only for scoring, not to search with.
      if (!isDistinctive(t)) continue;
      add(t, 3, c);
      // Tokens that look like catalogue numbers / pressing codes (letters+digits, ≥5 chars)
      const tokens = t.split(/[\s@·•|\/]+/).filter(x => norm(x).length >= 5 && /\d/.test(x));
      for (const tok of tokens) {
        add(tok, 2, c);
        // Core catalogue part before punctuation, e.g. "755960774-2.2" → "755960774"
        const core = tok.match(/^[A-Za-z]*\d[A-Za-z0-9]{5,}/);
        if (core && core[0] !== tok) add(core[0], 1, c);
      }
      // Without spaces, e.g. "DIDX 1234" → "DIDX1234"
      if (/\s/.test(t)) add(t.replace(/\s+/g, ""), 1, c);
    } else {
      add(t, 1, c, true);
    }
  }
  return qs;
}
/* ===== END MATCHING LOGIC ===== */
