# CD-Ripper

Windows-app die een audio-cd bitperfect ript, net zo zorgvuldig als EAC.

Wat de app doet:

- Secure rip: de hele cd wordt twee keer gelezen en vergeleken; afwijkende
  sectoren worden opnieuw gelezen (met cache-flush) tot twee lezingen gelijk zijn.
- Read-offset uit de AccurateRip-stationslijst; geen overread (buiten de cd = stilte).
- Pauzes (index 00), ISRC's, barcode (MCN), pre-emphasis en kopieervlag uit het subkanaal, in cue en logboek.
- AccurateRip (v1/v2) en CTDB-controle per track.
- Cd-image (FLAC) met cue-sheet en logboek, plus losse FLAC-tracks (alles gecontroleerd door terug te decoderen).
- DR (zoals de foobar2000 DR Meter) en loudness (EBU R128: LUFS, LRA) per track en voor de hele cd.
- Na de rip een melding over de kwaliteit, met een knop om de map te openen.

## Opbouw

- `core/` – kern (Rust-crate `cdrip`): rippen, controleren, meten.
- `app/` – Tauri 2-app (`src-tauri/`) met de schermen in `ui/` (HTML/CSS/JS, klassiek Windows-uiterlijk met menubalk).

## Testen zonder cd-station

`CDRIP_SIM=1` laat de app een gesimuleerd station met een kleine demo-cd gebruiken.

## Bouwen

De GitHub Actions-workflow bouwt bij elke push de Windows-installer
(artefact `cd-ripper-installer`).

