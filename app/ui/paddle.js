// PaddleOCR (PP-OCRv4 recognition) as a second, independent reader, fully local: ONNX Runtime
// Web (WebAssembly) in the app window, model and character list in ui/ocr. It reads one
// straightened text line at a time and only transcribes what is there (no language model).
// License: PaddleOCR models Apache-2.0, ONNX Runtime MIT.
const Paddle = {
  session: null,
  det: null,
  keys: null,
  loading: null,
  async load() {
    if (this.session) return;
    if (!this.loading) {
      this.loading = (async () => {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = new URL("ocr/", location.href).href;
        const keys = await (await fetch("ocr/ppocr_keys_v1.txt")).text();
        const list = keys.split(/\r?\n/);
        if (list[list.length - 1] === "") list.pop();
        this.keys = ["", ...list, " "]; // 0 = blank (CTC), last = space
        const model = await (await fetch("ocr/ch_PP-OCRv4_rec_infer.onnx")).arrayBuffer();
        this.session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
      })();
    }
    await this.loading;
  },
  /** Find text lines (PP-OCRv4 detection) on a canvas that is already upright. Returns boxes
   *  {x, y, w, h} in canvas pixels, top to bottom. */
  async detect(canvas) {
    await this.load();
    if (!this.det) {
      const model = await (await fetch("ocr/ch_PP-OCRv4_det_infer.onnx")).arrayBuffer();
      this.det = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
    }
    const S = 32 * Math.round(Math.min(1280, Math.max(canvas.width, canvas.height)) / 32);
    const W = S, H = S, c = document.createElement("canvas"); c.width = W; c.height = H;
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
      const k = canvas.width / W;
      boxes.push({ x: Math.max(0, (x0 - grow) * k), y: Math.max(0, (y0 - grow) * k), w: (bw + 2 * grow) * k, h: (bh + 2 * grow) * k });
    }
    return boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  },
  /** All text on an upright canvas: detect lines, read each. Returns [{text, conf, box}]. */
  async readAll(canvas) {
    const out = [];
    for (const b of await this.detect(canvas)) {
      if (b.w < b.h * 1.2) continue; // vertical or tiny: not a readable horizontal line
      const c = document.createElement("canvas"); c.width = Math.round(b.w); c.height = Math.round(b.h);
      c.getContext("2d").drawImage(canvas, b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
      const r = await this.read(c.toDataURL("image/jpeg", 0.92).split(",")[1]);
      if (r.text) out.push({ ...r, box: b });
    }
    return out;
  },
  /** Read one line (base64 JPEG). Returns { text, conf } — conf is the mean character probability. */
  async read(b64) {
    await this.load();
    const bmp = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
    const H = 48, W = Math.min(2400, Math.max(32, Math.round((bmp.width * H) / bmp.height)));
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, W, H);
    bmp.close();
    const d = ctx.getImageData(0, 0, W, H).data, n = W * H, x = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) x[ch * n + i] = (d[4 * i + 2 - ch] / 255 - 0.5) / 0.5; // BGR
    const out = await this.session.run({ [this.session.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, H, W]) });
    const t = out[this.session.outputNames[0]], [, T, C] = t.dims, p = t.data;
    let text = "", last = 0, sum = 0, cnt = 0;
    for (let s = 0; s < T; s++) {
      let bi = 0, bv = -1;
      for (let k = 0; k < C; k++) if (p[s * C + k] > bv) { bv = p[s * C + k]; bi = k; }
      if (bi !== 0 && bi !== last) { text += this.keys[bi] || ""; sum += bv; cnt++; }
      last = bi;
    }
    return { text: text.trim(), conf: cnt ? sum / cnt : 0 };
  },
};
