// CD-Ripper – voortgangsbalk in stappen (scannen).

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
