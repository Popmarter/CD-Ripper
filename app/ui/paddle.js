// PaddleOCR, fully local: ONNX Runtime Web (WebAssembly) in the app window, models and
// character lists in ui/ocr. It only transcribes what is there (no language model).
//   PP-OCRv6 small: finds the text lines (detection) and reads them: the main reader.
//   PP-OCRv4: reads the same line once more as an independent check. Same text from both
//   = bevestigd; different = onbevestigd (nothing is guessed in between).
// License: PaddleOCR models Apache-2.0, ONNX Runtime MIT (see ocr/LICENSES.txt).
const Paddle = {
  rec: {},   // "v6" / "v4" → { session, keys }
  det: null, // PP-OCRv6 detection
  loading: null,
  async load() {
    if (this.det) return;
    if (!this.loading) {
      this.loading = (async () => {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = new URL("ocr/", location.href).href;
        const session = async (f) => ort.InferenceSession.create(await (await fetch("ocr/" + f)).arrayBuffer(), { executionProviders: ["wasm"] });
        const keys = async (f) => {
          const list = (await (await fetch("ocr/" + f)).text()).split(/\r?\n/);
          if (list[list.length - 1] === "") list.pop();
          return ["", ...list, " "]; // 0 = blank (CTC), last = space
        };
        this.rec.v6 = { session: await session("PP-OCRv6_rec_small.onnx"), keys: await keys("ppocrv6_keys.txt") };
        this.rec.v4 = { session: await session("ch_PP-OCRv4_rec_infer.onnx"), keys: await keys("ppocr_keys_v1.txt") };
        this.det = await session("PP-OCRv6_det_small.onnx");
      })();
    }
    await this.loading;
  },
  /** Find text lines on a canvas that is already upright. Returns boxes {x, y, w, h} in
   *  canvas pixels, top to bottom. `keepAspect`: keep the shape of the picture (for long, low
   *  ring strips; squeezing them into a square makes the letters too small to find). */
  async detect(canvas, keepAspect = false) {
    await this.load();
    let W, H;
    if (keepAspect) {
      const k = Math.min(1, 4000 / canvas.width, 1600 / canvas.height);
      W = Math.max(32, 32 * Math.round((canvas.width * k) / 32));
      H = Math.max(32, 32 * Math.round((canvas.height * k) / 32));
    } else {
      W = H = 32 * Math.round(Math.min(1280, Math.max(canvas.width, canvas.height)) / 32);
    }
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data, n = W * H, x = new Float32Array(3 * n);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) x[ch * n + i] = (d[4 * i + 2 - ch] / 255 - mean[ch]) / std[ch];
    const out = await this.det.run({ [this.det.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, H, W]) });
    const prob = out[this.det.outputNames[0]].data;
    // Connected regions above 0.3, each grown a little (the model marks the core of a line).
    const seen = new Uint8Array(n), boxes = [];
    for (let i = 0; i < n; i++) {
      if (seen[i] || prob[i] < 0.3) continue;
      let x0 = W, y0 = H, x1 = 0, y1 = 0, area = 0, score = 0;
      const stack = [i]; seen[i] = 1;
      while (stack.length) {
        const j = stack.pop(), px = j % W, py = (j - px) / W;
        area++; score += prob[j];
        if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (const k of [j - 1, j + 1, j - W, j + W]) {
          if (k < 0 || k >= n || seen[k] || prob[k] < 0.3) continue;
          if ((k === j - 1 && px === 0) || (k === j + 1 && px === W - 1)) continue;
          seen[k] = 1; stack.push(k);
        }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bh < 4 || bw < 6 || score / area < 0.6) continue;
      const grow = (1.6 * bw * bh) / (2 * (bw + bh)); // DB "unclip" ratio 1.6, for a rectangle
      const kx = canvas.width / W, ky = canvas.height / H;
      const bx = Math.max(0, (x0 - grow) * kx), by = Math.max(0, (y0 - grow) * ky);
      boxes.push({ x: bx, y: by, w: Math.min(canvas.width - bx, (bw + 2 * grow) * kx), h: Math.min(canvas.height - by, (bh + 2 * grow) * ky) });
    }
    return boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  },
  /** All text on an upright canvas: find the lines, read each with v6 and check with v4.
   *  Returns [{text, conf, check, box}]. */
  async readAll(canvas, opts = {}) {
    const out = [];
    let boxes = (await this.detect(canvas, !!opts.keepAspect)).filter((b) => b.w >= b.h * 1.2); // vertical or tiny: not a readable horizontal line
    // Alleen een steekproef (de breedste regels), bv. om de stand van een plaatje te bepalen.
    if (opts.limit) boxes = [...boxes].sort((a, b) => b.w - a.w).slice(0, opts.limit);
    for (const b of boxes) {
      const c = document.createElement("canvas"); c.width = Math.round(b.w); c.height = Math.round(b.h);
      c.getContext("2d").drawImage(canvas, b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
      const img = c.toDataURL("image/jpeg", 0.92).split(",")[1];
      const r = await this.read(img);
      if (r.text) out.push({ ...r, check: opts.noCheck ? null : await this.check(img, r.text), box: b });
    }
    return out;
  },
  /** Read one line (base64 JPEG) with v6 (or `which`). Returns { text, conf } — conf is the
   *  mean character probability. */
  async read(b64, which = "v6", allow = null, opts = {}) {
    const { T, C, p, keys } = await this.probs(b64, which);
    // `allow`: alleen deze tekens mag het model kiezen (bv. de ring: A-Z, 0-9, - . / + &).
    const ok = allow ? keys.map((k, i) => i === 0 || allow.test(k)) : null;
    let text = "", last = 0, sum = 0, cnt = 0;
    const at = []; // per teken: { c, s } (s = plek in de regel)
    for (let s = 0; s < T; s++) {
      let bi = 0, bv = -1;
      for (let k = 0; k < C; k++) if (p[s * C + k] > bv && (!ok || ok[k])) { bv = p[s * C + k]; bi = k; }
      if (bi !== 0 && bi !== last) { text += keys[bi] || ""; sum += bv; cnt++; at.push({ c: keys[bi] || "", s }); }
      last = bi;
    }
    if (opts.gapSpaces) text = this.gapSpaces(at) ?? text;
    return { text: text.trim(), conf: cnt ? sum / cnt : 0 };
  },
  /** Spaties uit de witruimte: het model "raadt" een spatie als teken, en laat die bij letters
   *  met veel tussenruimte (dot-matrix op de binnenring) soms allemaal weg. Waar het gat tussen
   *  twee tekens minstens 1,6× de gewone letterafstand is, hoort een spatie. Spaties die het
   *  model zelf zette blijven staan. Alleen bij minstens 6 tekens (anders geen betrouwbare maat). */
  gapSpaces(at) {
    const ch = at.filter((x) => x.c !== " ");
    if (ch.length < 6) return null;
    const d = ch.slice(1).map((x, i) => x.s - ch[i].s);
    const med = [...d].sort((a, b) => a - b)[Math.floor(d.length / 2)];
    if (!(med > 0)) return null;
    const modelSpace = new Set(); // index in ch waarvoor het model een spatie zette
    let n = 0;
    for (const x of at) { if (x.c === " ") modelSpace.add(n); else n++; }
    let out = ch[0].c;
    for (let i = 1; i < ch.length; i++) out += (modelSpace.has(i) || d[i - 1] >= 1.6 * med ? " " : "") + ch[i].c;
    return out;
  },
  /** How likely the model finds that exactly `text` is on the picture: the CTC likelihood
   *  (natural log) over all ways the model can write it, from its probabilities per position.
   *  Spaces are optional. -Infinity when a character is not in the model's list. Only
   *  meaningful to compare texts on the SAME picture ("12 B9" against "12 B1"). */
  async score(b64, texts) {
    const { T, C, p, keys } = await this.probs(b64, "v6");
    const idx = new Map(keys.map((k, i) => [k, i]).filter(([k, i]) => i > 0 && k));
    const one = (lab) => {
      // Standard CTC forward pass in log space over the label with blanks in between.
      const L = lab.length, S = 2 * L + 1, NEG = -Infinity;
      const lse = (a, b) => (a === NEG ? b : b === NEG ? a : Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b))));
      const lp = (t, k) => Math.log(Math.max(1e-30, p[t * C + k]));
      let prev = new Float64Array(S).fill(NEG);
      prev[0] = lp(0, 0);
      if (L) prev[1] = lp(0, lab[0]);
      for (let t = 1; t < T; t++) {
        const cur = new Float64Array(S).fill(NEG);
        for (let s = 0; s < S; s++) {
          const k = s % 2 ? lab[(s - 1) / 2] : 0;
          let v = prev[s];
          if (s > 0) v = lse(v, prev[s - 1]);
          if (s > 1 && s % 2 && lab[(s - 1) / 2] !== lab[(s - 3) / 2]) v = lse(v, prev[s - 2]);
          cur[s] = v === NEG ? NEG : v + lp(t, k);
        }
        prev = cur;
      }
      return S > 1 ? lse(prev[S - 1], prev[S - 2]) : prev[0];
    };
    return texts.map((t) => {
      const variants = [String(t).replace(/\s+/g, " ").trim(), String(t).replace(/\s+/g, "")];
      let best = -Infinity;
      for (const v of variants) {
        const lab = [...v].map((ch) => (ch === " " ? keys.length - 1 : idx.get(ch)));
        if (lab.some((x) => x == null)) continue;
        best = Math.max(best, one(lab));
      }
      return best;
    });
  },
  /** The model's probabilities per position and character for one line picture. */
  async probs(b64, which = "v6") {
    await this.load();
    const m = this.rec[which];
    const bmp = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
    const H = 48, W = Math.min(2400, Math.max(32, Math.round((bmp.width * H) / bmp.height)));
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, W, H);
    bmp.close();
    const d = ctx.getImageData(0, 0, W, H).data, n = W * H, x = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) x[ch * n + i] = (d[4 * i + 2 - ch] / 255 - 0.5) / 0.5; // BGR
    const out = await m.session.run({ [m.session.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, H, W]) });
    const t = out[m.session.outputNames[0]], [, T, C] = t.dims;
    return { T, C, p: t.data, keys: m.keys };
  },
  /** The second, independent reading (v4) of the same picture. `same`: true when both models
   *  give the same letters and digits (spaces and punctuation do not count). */
  async check(b64, text, allow = null) {
    const r = await this.read(b64, "v4", allow);
    const k = (t) => String(t || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return { text: r.text, conf: r.conf, same: !!k(text) && k(text) === k(r.text) };
  },
};
