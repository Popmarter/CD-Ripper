# CD-binnenring lezen (ringscan)

Een kleine, losse Windows-app met één taak: **de binnenring van een cd scannen met een
flatbedscanner, de gegraveerde tekst ontrollen en lezen, en die opslaan als `binnenring.txt`.**

Los van de grote CD-Ripper-app in deze repo: geen rippen en geen analyse. Wel: de gelezen ring
opzoeken in je eigen Discogs-dump (zie "Zoeken op Discogs").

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

1. Kies de **Uitvoermap** (bijvoorbeeld `C:\Downloads\cd ripper rips\matrix`) en klik
   **Nieuwe sessie…**. Geef de cd een naam (bijv. artiest – titel); de app maakt de map
   `2026-12-20 1015 Artiest - Titel`. (Klik je meteen op Scan, dan vraagt de app eerst de naam.)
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
   - `scan-1.png` – de originele scan (verliesvrij);
   - `sessie.json` – naam, begin en einde van de sessie.
4. Kijk de tekst na (zie hieronder) en klik **Sessie afsluiten**. De volgende cd begint met een
   nieuwe sessie.

**Sessie openen…** opent een eerdere sessie (of een map van voor de sessies) weer: de laatste
uitslag komt in het nakijkscherm, zodat je fouten kunt verbeteren en opnieuw opslaan. Scans
worden nooit verplaatst, overschreven of verwijderd.

Een bestaande scan (PNG/TIFF, met dpi in het bestand) kan ook: **Bestaande scan lezen…**.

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

## Zoeken op Discogs

Na het lezen zoekt de app de ring op in je **eigen Discogs-dump** (standaard `D:\discogs`, te kiezen
in het venster) en schrijft **`discogs-N.txt`** naast `binnenring-N.txt`. Geen internet nodig.
Sla je in het nakijkscherm op, dan wordt de **nagekeken** tekst opnieuw gezocht
(`discogs-N-gecontroleerd.txt`). Die gaat voor: elk veld telt als zeker, de gekozen soort bepaalt met welk
Discogs-veld wordt vergeleken, en de andere lezingen van de OCR doen dan niet meer mee.

**Wat er in de dump-map moet staan:** `cd_releases.jsonl` (gemaakt door de import van de CD-Ripper-app)
of alleen de maandelijkse `discogs_JJJJMMDD_releases.xml.gz`; dan haalt de app er zelf de cd's uit.
Eenmalig per dump maakt **Index maken** `binnenring-index.sqlite` (± 0,7 GB, ± een uur). Komt er een
nieuwere dump, dan meldt de app dat de index verouderd is.

**Hoe er gezocht wordt (perfectie boven snelheid, en Discogs is nooit compleet):**

1. **Normaliseren.** Spaties, streepjes, leestekens en hoofdletters tellen niet. Tekens die op een
   ring niet te onderscheiden zijn (O/0, I/1/L, B/8, S/5, Z/2, G/6, D/0) tellen als *bijna gelijk*.
2. **Per regel scoren.** Elke gelezen regel wordt apart vergeleken met Matrix / Runout, Mastering en
   Mould SID Code, Other, de notes en het catalogusnummer. Hoe zeldzamer een code in de hele dump,
   hoe zwaarder hij weegt (`64651AM-01`: zwaar; `IFPI L134`, bij duizenden uitgaven: licht; losse
   woorden zoals `MADE IN U.K. BY PDO`: heel licht). Staat een regel bij Discogs in stukken
   (`CDEPC-463390` en `12 B9` apart), dan telt dat ook.
3. **Ontbreken is neutraal.** Heeft Discogs een veld niet ingevuld, dan kost dat niets. Alleen een
   echte tegenspraak kost punten: een bijna gelijke maar andere code van dezelfde soort (`063005-10` tegenover
   `063005-11`). Een andere mould-code telt maar licht, want één uitgave is vaak met meerdere mallen
   geperst en Discogs noemt niet alle varianten. Bij één verschillend teken zegt de app erbij welk
   (`4↔7`), zodat je op de ring kunt nakijken of het een leesfout is.
4. **Ranglijst met uitleg.** Per kandidaat: ✓ gelijk, ≈ bijna gelijk, ~ gedeeltelijk, + woorden,
   · niet ingevuld (neutraal), ✗ tegenspraak. Bovenaan de uitkomst:
   - **GEVONDEN**: precies één uitgave, een zeldzame code klopt, geen tegenspraak, duidelijk beter dan de rest;
   - **GEVONDEN, MAAR N UITGAVEN**: meerdere Discogs-uitgaven met precies dezelfde ringgegevens (dan
     moeten hoes of barcode beslissen);
   - **WAARSCHIJNLIJK**: als gevonden, maar een mould-code staat er niet bij;
   - **MOGELIJKE KANDIDATEN**: geen eenduidige winnaar;
   - **GEEN MATCH**: geen enkele uitgave heeft een van de codes.
5. **Geen match is ook een uitkomst.** De ring blijft bewaard in `binnenring-N.txt` en `.json`. Zoek later opnieuw
   (knop **Uitslag zoeken…**, of `ringscan zoek MAP` voor alle scanmappen tegelijk) als er een nieuwere
   dump is.

Vindt de app voor een regel helemaal niets, dan zoekt hij ook met één teken verschil (mogelijke
leesfout) en meldt dat.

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
python -m ringscan index --dump D:\discogs          # zoekindex maken
python -m ringscan zoek MAP-of-uitslag --dump D:\discogs   # per map de nagekeken uitslag als die er is
python -m ringscan zoek --tekst "IFPI L134 / GRACD208 10373831 01 &"
python -m pytest tests                  # met nagebootste scans (tests/synth.py)
```

De Windows-exe wordt bij elke push door GitHub Actions gebouwd (workflow `ringscan`, artefact
`CD-binnenring-windows`).
