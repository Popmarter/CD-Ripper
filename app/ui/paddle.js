// PaddleOCR (PP-OCRv4 recognition) as a second, independent reader, fully local: ONNX Runtime
// Web (WebAssembly) in the app window, model and character list in ui/ocr. It reads one
// straightened text line at a time and only transcribes what is there (no language model).
// License: PaddleOCR models Apache-2.0, ONNX Runtime MIT.
const Paddle = {
  session: null,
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
