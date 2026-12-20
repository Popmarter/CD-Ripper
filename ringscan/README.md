# CD-binnenring lezen (ringscan)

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

1. Leg de cd met de **speelkant naar beneden** in de **hoek van de glasplaat waar het scangebied
   begint** (bij de meeste scanners het merkteken), tegen beide randen. Deksel dicht.
2. Start `CD-binnenring.exe`, vul eventueel een naam in (wordt de mapnaam), kies de resolutie
   (standaard 4800 dpi: langzamer, maar de fijnste gravures komen het best uit) en klik **Scan binnenring**.
3. Na de scan (een paar minuten op hoge resolutie) en het lezen (± een halve minuut) staat in de
   gekozen map een map met (het nummer loopt door: een nieuwe scan in dezelfde map overschrijft
   niets, maar wordt scan-2, binnenring-2.txt, …):
   - `binnenring-1.txt` – de gelezen tekst, van buiten naar binnen, met per regel straal, hoek,
     zekerheid en hoe de tekst stond (rechtop, op zijn kop, gespiegeld);
   - `ring-gelezen-1.png` – het midden van de cd met een genummerde boog langs elke gelezen regel;
   - `ring-ontrold-1.png` – de hele ring ontrold in vier kwarten, om zelf na te lezen;
   - `scan-1.png` – de originele scan (verliesvrij).

Een bestaande scan (PNG/TIFF, met dpi in het bestand) kan ook: **Bestaande scan lezen…**.

### Nakijken

Na het lezen gaat het venster **Nakijken** vanzelf open (later ook via **Nakijken…**, ook voor
een eerdere uitslag `binnenring-N.json`):

- links de ontrolde ring (vier kwarten onder elkaar), met zoomen, **Contrast omdraaien**,
  **Spiegelen** en **Op zijn kop**;
- rechts per gevonden regel een veld met wat de OCR las, groen (zeker) of oranje (twijfel), en
  een **soort**: `Matrix / Runout`, `Mastering SID Code`, `Mould SID Code` of `Other` (de namen
  van Discogs; IFPI L… en IFPI … worden vooraf herkend);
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
