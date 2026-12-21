# CD-Matrix Scanner

Een kleine, losse Windows-app met één taak: **de binnenring van een cd scannen met een
flatbedscanner, de gegraveerde tekst ontrollen en lezen, en die opslaan als `binnenring.txt`.**

Los van de grote CD-Ripper-app in deze repo: geen rippen, geen Discogs, geen analyse.

## Wat je nodig hebt

1. **NAPS2** (gratis, [naps2.com](https://www.naps2.com)).
2. Eenmalig een **NAPS2-profiel met de naam `CD binnenring`**:
   - NAPS2 openen → Profielen → Nieuw, naam `CD binnenring`.
   - Scanner kiezen. Epson V800/V850: driver **TWAIN** (via WIA hooguit 1200 dpi).
   - Bij Beeldkwaliteit **"Maximale kwaliteit (grote bestanden)"** aanvinken.
     Zonder dit vinkje slaat NAPS2 elke scan op als JPEG (kwaliteit 75), ook als je naar PNG
     schrijft. Dan verdwijnen de fijne gravures. De app controleert dit vinkje.
   - Resolutie, maat en grijswaarden stelt de app zelf in.

## Gebruik

Elke cd is een **sessie**: een eigen map in de uitvoermap, met een duidelijk begin en einde.

1. Kies eenmalig in **Instellingen…** waar de cd's komen (bijv. `C:\Downloads\cd ripper rips\matrix`),
   de resolutie en eventueel NAPS2. Klik **Nieuwe cd…** en geef de cd een naam (bijv. artiest –
   titel); de app maakt de map `2026-12-20 1015 Artiest - Titel`. (Klik je meteen op Scan, dan
   vraagt de app eerst de naam.)
2. Leg de cd met de **speelkant naar beneden** in de **hoek van de glasplaat waar het scangebied
   begint** (bij de meeste scanners het merkteken), tegen beide randen. Deksel dicht.
3. Kies de resolutie (standaard 4800 dpi: langzamer, maar de fijnste gravures komen het best uit)
   en klik **Scan binnenring**. Na de scan (een paar minuten op hoge resolutie) en het lezen
   (± een halve minuut) staat in de sessiemap (een nieuwe scan overschrijft niets maar wordt
   scan-2, binnenring-2.txt, …):
   - `binnenring-1.txt` – de gelezen tekst, van buiten naar binnen, met per regel straal, hoek,
     zekerheid en hoe de tekst stond (rechtop, op zijn kop, gespiegeld);
   - `ring-gelezen-1.png` – het midden van de cd met een genummerde boog langs elke gelezen regel;
   - `ring-ontrold-1.png` – de hele ring ontrold, om zelf na te lezen;
   - `ring-strook-1.png` – dezelfde ring als één strook: de vier kwarten naast elkaar, van 0° tot 360° vanaf 12 uur;
   - `scan-1.png` – de originele scan (verliesvrij);
   - `sessie.json` – naam, begin en einde van de sessie.
4. Kijk de tekst na (zie hieronder) en klik **Sessie afsluiten**. De volgende cd begint met een
   nieuwe sessie.

**Sessie openen…** opent een eerdere sessie (of een map van voor de sessies) weer: de laatste
uitslag komt in het nakijkscherm, zodat je fouten kunt verbeteren en opnieuw opslaan. Scans
worden nooit verplaatst, overschreven of verwijderd.

Een bestaande scan lezen kan via de opdrachtregel (zie onderaan).

### Nakijken

Na het lezen gaat het venster **Nakijken** vanzelf open (later ook via **Nakijken…**):

- bovenin de hele ring als één doorlopende strook, van 12 uur met de klok mee; de eerste 20°
  staan aan het eind nog eens, zodat tekst over 12 uur heel blijft. Scrollen of slepen gaat
  opzij, Ctrl+scrollen zoomt; verder **Hele ring**, **Contrast omdraaien**, **Spiegelen** en
  **Op zijn kop**. Ook waar de app niets vond is alles te zien;
- eronder per gevonden regel een veld met wat de OCR las, groen (zeker) of oranje (twijfel), en
  een **soort** met een voorbeeld: `Matrix / Runout` (827 709-2 01), `Mastering SID Code`
  (IFPI L134), `Mould SID Code` (IFPI 0164) of `Other`. Bij een SID-code hoef je IFPI niet te
  tikken: `0164` wordt `IFPI 0164`, `L134` wordt `IFPI L134` (ook `ipfi` wordt rechtgezet);
- klik op een veld: het beeld springt naar die plek, zoomt in en zet gespiegelde of omgekeerde
  tekst meteen leesbaar neer;
- verbeter de tekst, haal een veld weg (✕) of voeg er een toe voor tekst die de OCR miste;
- **Opslaan** schrijft `binnenring-N-gecontroleerd.txt` (per regel `Soort: tekst`) en
  `binnenring-N-gecontroleerd.json`. Daarin staat per veld zowel de tekst na controle als wat de
  OCR las (`ocr_tekst`, `ocr_zekerheid`, `gewijzigd`, `toegevoegd`) en de plek op de ring. Het
  formaat staat beschreven bovenin `ringscan/review.py`. Opnieuw openen gaat verder met de
  gecontroleerde versie.

Naast `binnenring-N.txt` schrijft de app ook `binnenring-N.json`: de OCR-uitslag met per regel
tekst, zekerheid, status, straal, hoek en stand.

### Tweede scan voor meer zekerheid

Na de eerste scan kun je **Tweede scan (zelfde cd)** kiezen (of **Tweede bestaande scan…**).
Draai de cd een kwartslag, met dezelfde kant naar beneden, en leg hem weer in de hoek: het licht
valt dan anders op de gravures. De app

- bepaalt hoeveel graden de cd verdraaid ligt (door de ontrolde ringen tegen elkaar te schuiven);
- legt per regel de lezingen van beide scans naast elkaar, ook als de ene scan een regel in stukken
  las en de andere in één keer;
- schrijft per regel in `binnenring.txt` of hij **bevestigd** is (beide scans gelijk, zekerheid
  omhoog), **verbeterd door scan N** (op de ene scan duidelijk, op de andere niet),
  **verschilt** (beide zeker maar ongelijk: altijd bij "Onzeker", met beide lezingen) of
  **alleen op scan N** staat.

Scan 2 komt in dezelfde map met het volgende nummer; het samengevoegde resultaat staat in
`binnenring-1+2.txt` en `ring-gelezen-1+2.png`.
Zonder tweede scan blijft alles bij die ene scan.

### Stap 4: Zoeken op Discogs

Met **Zoeken op Discogs →** (onderaan stap 3) worden de codes eerst opgeslagen en daarna opgezocht
in de lokale Discogs-dump (map bij ⋯ → Instellingen, standaard `D:\discogs`, met `cd_releases.jsonl`
en `binnenring-index.sqlite`). Je ziet een lijst met cd's, per cd een link naar Discogs en per code
waar hij op Discogs staat (✓ gelijk, ≈ bijna, ✗ tegenspraak, · niet ingevuld). Alleen uitgaven met
álle codes tellen. **← Terug naar controleren** brengt je terug naar stap 3.

Met een **Discogs-token** (⚙ Instellingen; maken op discogs.com → Settings → Developers) zoekt de app
ook online als er geen dump is of de dump niets vindt (maximaal 15 uitgaven per zoekopdracht, vanwege
de limiet van Discogs). Het token staat alleen in `settings.json` op deze pc. Bij de start haalt de app
één keer je collectiemappen op. Vindt hij precies één uitgave, dan kies je een map en klik je
**Toevoegen aan collectie**. Bij geen of meerdere uitgaven krijgt de cd-map ` [geen discogs]` of
` [meerdere discogs]` achter de naam (alleen de mapnaam verandert; alle bestanden blijven erin).

Na **Toevoegen aan collectie** wordt de release vast bewaard in de cd-map, ook na afsluiten en heropenen
(bedoeld om door andere programma's te laten inlezen):
- `sessie.json`: `"discogs_release": "https://www.discogs.com/release/<id>"` en `"discogs_release_id": <id>`
- `discogs-release.txt`: één regel met alleen die URL

## Hoe het werkt

1. **Scan** – `NAPS2.Console.exe -p "CD binnenring" --dpi … --pagesize 95x95mm --bitdepth gray`:
   een vierkant van 95 mm vanaf de hoek, verliesvrij. De echte dpi volgt uit de breedte.
2. **Midden** – grof door alle cirkelranden (gat, stapelring, spiegelband) op één punt te laten
   stemmen, daarna fijn (op enkele honderdsten mm) door het rondom gemiddelde straalprofiel zo
   scherp mogelijk te maken.
3. **Ontrollen** – de ring van 7,9 tot 24,5 mm in banden van 3 mm (elke 1,5 mm een nieuwe), elke
   band op 40 px/mm met de echte letterverhouding op zijn straal, 20° over de naad.
   Achtergrond eraf en lokaal contrast (CLAHE).
4. **Lezen** – PaddleOCR (PP-OCRv6, lokaal via RapidOCR/ONNX) zoekt de regels in licht-op-donker
   en donker-op-licht; elke regel wordt gelezen in vier standen (rechtop, op zijn kop, gespiegeld,
   gespiegeld op zijn kop) en beide polariteiten. Per plek blijft de zekerste lezing over.
5. **Tekst** – `binnenring.txt` (UTF-8). Onder 80% zekerheid staat een regel bij "Onzeker".

## Opdrachtregel en ontwikkelen

```
pip install -r requirements.txt
python -m ringscan                      # venster
python -m ringscan lees scan.png [scan2.png] --dpi 4800 --naam "Album"
python -m ringscan scan --dpi 4800 --naam "Album" [--tweede]
python -m pytest tests                  # met nagebootste scans (tests/synth.py)
```

De Windows-exe wordt bij elke push door GitHub Actions gebouwd (workflow `ringscan`, artefact
`CD-binnenring-windows`).
