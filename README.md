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

## Opbouw

- `core/` – rip-kern (Rust-crate `cdrip`).
- `app/` – Tauri 2-app (`src-tauri/`) met de schermen in `ui/` (HTML/CSS/JS, Acadlo-stijl).

## Testen zonder cd-station

`CDRIP_SIM=1` laat de app een gesimuleerd station met een kleine demo-cd gebruiken.

## Bouwen

De GitHub Actions-workflow bouwt bij elke push de Windows-installer
(artefact `cd-ripper-installer`).

Lettertypen: Bricolage Grotesque en JetBrains Mono (SIL Open Font License, zie `app/ui/fonts/`).
