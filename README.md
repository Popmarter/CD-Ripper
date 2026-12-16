# CD-Ripper

Windows-app die een audio-cd bitperfect ript, net zo zorgvuldig als EAC.

**Stap 1 (deze versie):**

- Secure rip: de hele cd wordt twee keer gelezen en vergeleken; afwijkende
  sectoren worden opnieuw gelezen (met cache-flush) tot twee lezingen gelijk zijn.
- Read-offset uit de AccurateRip-stationslijst; geen overread (buiten de cd = stilte).
- Pauzes (index 00), ISRC's, barcode (MCN), pre-emphasis en kopieervlag uit het subkanaal, in cue en logboek.
- AccurateRip v1/v2-controle per track.
- FLAC per track (gecontroleerd door terug te decoderen), cue-sheet en logboek.

Volgende stappen: CTDB, taggen en mapstructuur via Discogs, Discogs-collectie,
volledig automatisch met de lade en dubbel-cd's.

## Werkwijze (vanaf 0.6.0): een project per album

1. Cd erin: de app leest hem in en vraagt hoeveel cd's het album heeft.
2. Het rippen begint meteen: één image per cd (FLAC + cue + logboek), daarna de losse tracks.
3. DR (zoals de DR Meter in foobar2000; exact nagerekend) en luidheid (EBU R128: LUFS, loudness range, true peak)
   worden gemeten en staan in `dr.txt` en `lufs.txt`, bij de image en bij de tracks.
4. De lade gaat open. Bij een album van meer cd's legt je de volgende erin en die wordt meteen geript
   (map `<project> - N cd's/CD1`, `CD2`, …). Dezelfde cd twee keer wordt herkend en geweigerd.
5. Bestand > Project afbreken stopt een album halverwege; geripte cd's blijven staan.
6. Scannen (vanaf 0.7.0, Beeld > Scannen; opent vanzelf na het laatste cd van het album):
   één cd per keer ergens op de glasplaat (de app zoekt hem met een snelle overzichtsscan), **Scan now** voor de speelkant, cd omdraaien,
   **Scan now** voor de labelkant. De app scant via Windows (WIA, scanner en resolutie bij Instellingen),
   herkent zonder AI welke kant welke is en bewaart `Scans/speelkant.jpg` en `Scans/labelkant.jpg`
   bij de image van de cd. Lukt scannen vanuit de app niet, dan kan een scanbestand met **Bestand…**.

7. Cd-pagina (vanaf 0.8.0, Beeld > Cd-pagina; opent vanzelf na het scannen): de codes worden gratis op
   deze pc gelezen met [Ollama](https://ollama.com) en een visiemodel (`ollama pull qwen2.5vl:7b`); de
   labelkant twee keer, bij verschil meldt de pagina twijfel. Daarna zoekt de app de uitgave via
   MusicBrainz, CTDB, de barcode uit de cd en de matrix/IFPI/catalogusnummers op Discogs, en toont
   feiten, waarschijnlijkheden en hun bron, de persfabriek en een samenvatting. **Dit is mijn cd** tagt,
   hernoemt, zet de cd in de collectiemap (Instellingen) en bewaart `Scans/rapport.txt`.
   **Laad volgende cd** opent de lade voor de volgende.

Koppelen aan Discogs werkt voorlopig alleen voor albums van één cd.

## Matrix Reader (vanaf 0.5.0)

Ingebouwd venster (Beeld > Matrix Reader, of de knop *Matrix Reader…* bij Discogs) dat de
juiste persing vindt aan de hand van scans van de cd (Epson V800, beide kanten):

- Bewaakt een scanmap, vindt de cd's op de scan, knipt de binnenring uit en laat
  **Claude Code op deze pc** (`claude -p`, via je Claude-abonnement) de matrix-, IFPI-,
  label- en catalogusgegevens uitlezen. Een Anthropic API key kan ook (Instellingen in het venster).
- Zoekt op Discogs; de varianten die CD-Ripper al vond voor de geripte cd (disc-ID, CTDB,
  barcode) tellen mee, en afwijkingen (ander album, ander aantal tracks) worden gemeld.
- **Dit is de geripte cd** koppelt de rip aan die uitgave (taggen, hernoemen, collectiemap,
  net als *Dit is mijn cd*) en bewaart de scans plus rapport in `<image-map>/Scans`.
  Zonder rip gaan scans naar het scanarchief (Opties > Instellingen).
- Het Discogs-token komt uit de instellingen van CD-Ripper.

Claude Code wordt gezocht in PATH, `%USERPROFILE%\.local\bin\claude.exe` en
`%APPDATA%\npm\claude.cmd`; anders het pad invullen bij Instellingen in het venster.
De oude losse versie (index.html + cdhelper.ps1) is niet meer nodig.

## Opbouw

- `core/` – rip-kern (Rust-crate `cdrip`).
- `app/` – Tauri 2-app (`src-tauri/`) met de schermen in `ui/` (HTML/CSS/JS, klassiek Windows-uiterlijk met menubalk).
  `ui/matrix.html` is de Matrix Reader, `src-tauri/src/matrix.rs` doet wat vroeger de PowerShell-helper deed.

## Testen zonder cd-station

`CDRIP_SIM=1` laat de app een gesimuleerd station met een kleine demo-cd gebruiken.

## Bouwen

De GitHub Actions-workflow bouwt bij elke push de Windows-installer
(artefact `cd-ripper-installer`).

