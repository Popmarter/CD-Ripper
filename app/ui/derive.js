// CD-Ripper – afgeleide gegevens: wat met een vaste, bekende betekenis volgt uit wat
// gelezen is. Alleen lokale lijsten, geen internet. Elke afleiding zegt waar ze uit komt
// en of ze zeker is (de code is ervoor bedoeld) of waarschijnlijk (een gewoonte).

/** Rechtenorganisatie → land waarvoor de rechten zijn afgedragen (de verkoopmarkt). */
const RIGHTS_MARKET = {
  STEMRA: "Nederland", GEMA: "Duitsland", SACEM: "Frankrijk", SDRM: "Frankrijk", SIAE: "Italië",
  SGAE: "Spanje", SABAM: "België", MCPS: "Verenigd Koninkrijk", PRS: "Verenigd Koninkrijk",
  AKM: "Oostenrijk", "AUSTRO MECHANA": "Oostenrijk", SUISA: "Zwitserland", NCB: "Scandinavië",
  TEOSTO: "Finland", STIM: "Zweden", KODA: "Denemarken", TONO: "Noorwegen", JASRAC: "Japan",
  HFA: "Verenigde Staten", ASCAP: "Verenigde Staten", BMI: "Verenigde Staten", CMRRA: "Canada",
  SOCAN: "Canada", APRA: "Australië", AMCOS: "Australië", ZAIKS: "Polen", ARTISJUS: "Hongarije",
  OSA: "Tsjechië", AEPI: "Griekenland", SPA: "Portugal",
};

/** GS1-prefix (begin van een EAN-13) → land waar de eigenaar van de barcode is ingeschreven. */
const GS1 = [
  [0, 139, "Verenigde Staten / Canada"], [300, 379, "Frankrijk"], [380, 380, "Bulgarije"], [383, 383, "Slovenië"],
  [385, 385, "Kroatië"], [400, 440, "Duitsland"], [450, 459, "Japan"], [460, 469, "Rusland"], [471, 471, "Taiwan"],
  [489, 489, "Hongkong"], [490, 499, "Japan"], [500, 509, "Verenigd Koninkrijk"], [520, 521, "Griekenland"],
  [539, 539, "Ierland"], [540, 549, "België / Luxemburg"], [560, 560, "Portugal"], [569, 569, "IJsland"],
  [570, 579, "Denemarken"], [590, 590, "Polen"], [594, 594, "Roemenië"], [599, 599, "Hongarije"],
  [640, 649, "Finland"], [690, 699, "China"], [700, 709, "Noorwegen"], [729, 729, "Israël"], [730, 739, "Zweden"],
  [750, 750, "Mexico"], [760, 769, "Zwitserland"], [779, 779, "Argentinië"], [789, 790, "Brazilië"],
  [800, 839, "Italië"], [840, 849, "Spanje"], [858, 858, "Slowakije"], [859, 859, "Tsjechië"], [869, 869, "Turkije"],
  [870, 879, "Nederland"], [880, 880, "Zuid-Korea"], [890, 890, "India"], [900, 919, "Oostenrijk"],
  [930, 939, "Australië"], [940, 949, "Nieuw-Zeeland"],
];

/** Landcode (ISO 3166) aan het begin van een ISRC. */
const ISO_COUNTRY = {
  NL: "Nederland", BE: "België", DE: "Duitsland", AT: "Oostenrijk", CH: "Zwitserland", FR: "Frankrijk",
  GB: "Verenigd Koninkrijk", UK: "Verenigd Koninkrijk", IE: "Ierland", US: "Verenigde Staten", CA: "Canada",
  IT: "Italië", ES: "Spanje", PT: "Portugal", SE: "Zweden", NO: "Noorwegen", DK: "Denemarken", FI: "Finland",
  JP: "Japan", AU: "Australië", NZ: "Nieuw-Zeeland", BR: "Brazilië", MX: "Mexico", AR: "Argentinië",
  GR: "Griekenland", PL: "Polen", CZ: "Tsjechië", HU: "Hongarije", RU: "Rusland", KR: "Zuid-Korea",
  TW: "Taiwan", HK: "Hongkong", CN: "China", IN: "India", ZA: "Zuid-Afrika", IS: "IJsland", LU: "Luxemburg",
};

/** Tekst van een fabriek in de ring → de fabriek. `exact`: de naam staat er letterlijk. */
const PLANT_NAMES = [
  [/\bDADC\b.*\bAUSTRIA\b|\bDA[DG]?C?\b.*\bAUST/i, "Sony DADC, Anif (Oostenrijk)"],
  [/\bSONY\s?DADC\b|\bDADC\b/i, "Sony DADC"],
  [/\bPDO\b/i, "PDO (Philips and Du Pont Optical)"],
  [/\bSONOPRESS\b/i, "Sonopress (Bertelsmann)"],
  [/\bWME\b|\bWEA\s?MANUFACTURING\b/i, "Warner Music Manufacturing Europe, Alsdorf (Duitsland)"],
  [/\bZYX\b/i, "ZYX Music, Merenberg (Duitsland)"],
  [/\bEMI\s?UDEN\b/i, "EMI Uden (Nederland)"],
  [/\bEMI\s?SWINDON\b/i, "EMI Swindon (Verenigd Koninkrijk)"],
  [/\bNIMBUS\b/i, "Nimbus (Verenigd Koninkrijk)"],
  [/\bDISCTRONICS\b/i, "Disctronics"],
  [/\bMPO\b/i, "MPO (Frankrijk)"],
  [/\bOPTIMAL\b/i, "Optimal Media (Duitsland)"],
  [/\bDOCDATA\b/i, "Docdata (Nederland)"],
  [/\bCINRAM\b/i, "Cinram"],
  [/\bTECHNICOLOR\b/i, "Technicolor"],
  [/\bJVC\b/i, "JVC (Japan)"],
  [/\bDENON\b/i, "Denon (Nippon Columbia)"],
];

/** Begin van een catalogusnummer → label. Een gewoonte van het label, geen officiële regel. */
const CATNO_PREFIX = [
  [/^EPC\b|^EPC\d/i, "Epic"], [/^CBS\b|^CBS\d/i, "CBS"], [/^VMD\b|^VMD\d/i, "Vanguard"],
  [/^COL\b|^COL\d/i, "Columbia"], [/^CDEMC\b/i, "EMI"], [/^CDP\b|^CDP\d/i, "EMI / Parlophone / Capitol (CDP-reeks)"],
];

const SPARS = { AAD: "analoog opgenomen, analoog gemixt, digitaal gemasterd", ADD: "analoog opgenomen, digitaal gemixt en gemasterd", DDD: "digitaal opgenomen, gemixt en gemasterd" };

/** Voegt afgeleide rijen toe. `add(field, value, side, how)` zoals in readpage.js. */
function deriveRows(info, add) {
  const vals = (f) => info.rows.filter((r) => r.field === f).map((r) => r.value);
  const how = (from, sure) => `afgeleid uit ${from} (${sure ? "zeker" : "waarschijnlijk"})`;
  // Rechtenorganisatie → markt.
  for (const v of vals("rights")) {
    const k = v.toUpperCase().replace(/\./g, "").replace(/\s+/g, " ");
    const land = RIGHTS_MARKET[k] || RIGHTS_MARKET[k.replace(/\s/g, "")];
    if (land) add("market", `${land} (rechten afgedragen aan ${v})`, "–", how(v, true));
  }
  // Barcode → land van inschrijving (alleen een echte barcode van de cd zelf).
  for (const v of vals("barcode")) {
    const d = v.replace(/\D/g, "");
    const ean = d.length === 12 ? "0" + d : d;
    if (ean.length !== 13) continue;
    const p = Number(ean.slice(0, 3)), hit = GS1.find(([a, b]) => p >= a && p <= b);
    if (hit) add("barcode_country", `${hit[2]} (eigenaar van de barcode is daar ingeschreven)`, "–", how(`barcode ${ean.slice(0, 3)}…`, true));
  }
  // ISRC → land van de eigenaar van de opname.
  const isrcLands = new Set();
  for (const v of vals("isrc")) {
    const m = v.match(/\b([A-Z]{2})-?([A-Z0-9]{3})-?\d{2}-?\d{5}\b/);
    if (m && ISO_COUNTRY[m[1]] && !isrcLands.has(m[1] + m[2])) {
      isrcLands.add(m[1] + m[2]);
      add("isrc_country", `${ISO_COUNTRY[m[1]]}, eigenaar-code ${m[2]}`, "–", how(`ISRC ${m[1]}-${m[2]}`, true));
    }
  }
  // Tekst van de fabriek in de ring → fabriek.
  for (const v of [...vals("plant"), ...vals("matrix")]) {
    const hit = PLANT_NAMES.find(([re]) => re.test(v));
    if (!hit) continue;
    const literal = /DADC|PDO|SONOPRESS|WME|ZYX|NIMBUS|DISCTRONICS|MPO|OPTIMAL|DOCDATA|CINRAM|TECHNICOLOR|JVC|DENON|EMI/i.test(v) && !/DA[DG]\b/i.test(v);
    add("plant_name", hit[1], "–", how(`"${v}" in de ring`, literal));
  }
  // Begin van het catalogusnummer → label.
  for (const v of vals("catno")) {
    const hit = CATNO_PREFIX.find(([re]) => re.test(v.trim()));
    if (hit) add("label", hit[1], "–", how(`catalogusnummer ${v}`, false));
  }
  // Periode: ℗/©-jaar en SID-codes.
  const years = vals("year").map((v) => Number((v.match(/\b(19[4-9]\d|20[0-4]\d)\b/) || [])[0])).filter(Boolean);
  if (years.length) {
    const y = Math.min(...years);
    add("period", `opname of eerste uitgave ${y}; deze cd is van ${Math.max(y, 1982)} of later`, "–", how(`℗/© ${y}`, true));
  }
  if (vals("mastering_sid").length || vals("mould_sid").length) add("period", "gemaakt in 1993 of later (SID-codes bestaan sinds 1993-1994)", "–", how("IFPI SID-code", true));
  // SID-codes → perserij en mastering (musik-sammler.de / redump; waarschijnlijk: codes kunnen
  // bij een overname meegaan naar een nieuwe eigenaar).
  const place = (h) => [h[1] || "onbekende perserij", h[2], h[3]].filter(Boolean).join(", ");
  for (const v of vals("mould_sid")) {
    const h = sidMould(v);
    if (h && (h[1] || h[3])) add("plant_name", `geperst bij ${place(h)}`, "–", how(`mould-SID ${v}`, false));
  }
  for (const v of vals("mastering_sid")) {
    const h = sidMastering(v);
    if (h) add("mastering_name", `glasmaster gemaakt bij ${[h[2] || "onbekend", h[3], h[4]].filter(Boolean).join(", ")}`, "–", how(`mastering-SID ${v}`, false));
  }
  // Labelcode → label (GVL-register; een code kan na overname meerdere namen hebben).
  for (const v of vals("label_code")) {
    const name = lcLabel(v);
    if (name) add("label", name, "–", how(`labelcode ${v}`, true));
  }
  // Cd-agentuur in de tekst: die laat persen, is zelf geen perserij.
  for (const v of [...vals("plant"), ...vals("company"), ...vals("other"), ...vals("engraved"), ...vals("clamp")]) {
    const a = CD_AGENCIES.find((n) => v.toLowerCase().includes(n.toLowerCase()));
    if (a) add("plant_name", `${a} is een cd-agentuur (laat persen bij een fabriek)`, "–", how(`"${v}"`, true));
  }
  // AAD / ADD / DDD.
  for (const v of vals("sparscode")) if (SPARS[v]) add("sparscode", `${v}: ${SPARS[v]}`, "–", how(v, true));
}
