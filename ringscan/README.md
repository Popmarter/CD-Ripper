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

## Gebruik (vanaf 2.0)

Alles staat in één venster, gebouwd met Qt Quick (PySide6) in de Windows 11-stijl (FluentWinUI3), getekend via de grafische kaart. Licht of donker volgt Windows:

1. **Nieuwe cd**: geef een naam; de cd krijgt een eigen map. **Maken en scannen** scant meteen.
2. De uitgerolde binnenring verschijnt als band. **Sleep** naar links of rechts om hem rond te
   draaien (met naloop, als een spinner), of **scroll**, gebruik ◀ ▶, de schuif of **Naar 12 uur**.
   **Contrast**, **Spiegelen** en **Op zijn kop** helpen bij moeilijk leesbare tekst.
3. Typ onder de band zelf over wat je ziet, in vijf velden zoals op Discogs: Matrix / Runout,
   Mastering SID Code, Mould SID Code, Pressing Plant ID en Other. **+ Toevoegen** geeft een extra
   veld voor dezelfde soort (tot vier).
4. **Opslaan** schrijft `binnenring-N-gecontroleerd.txt` en `.json` (zelfde indeling als eerder).
   **Opslaan en afsluiten** sluit de cd af. **Cd openen ▾** opent een eerdere cd.

Na elke ringscan maakt de app, terwijl de cd nog in dezelfde hoek ligt, een archiefbeeld van de hele cd in kleur (`cd-<nr>.png`, 125 × 125 mm, standaard 600 dpi). Bij **Instellingen** zet je dit uit of kies je 300 of 1200 dpi.

**Opnieuw scannen** maakt een nieuwe scan; de vorige blijft bewaard. Oude cd-mappen met meerdere scans
tonen knoppen Scan 1 / Scan 2 boven de band. Er wordt niets meer automatisch gelezen (geen OCR).

### Zoeken op Discogs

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
