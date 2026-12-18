# Plan: färre ICA-anrop och hantering av spärr

Status 2026-12-17: **steg 1–2 klara och byggda (callBudget + spärrbrytare + tester).
Steg 3 (priscache, planerare, butiksväljare i UI) är ej byggt.**

Observation från ett riktigt test: den *gamla* tillägget utlöste botcheck och en
CloudFront-403 ("Request blocked"). Det stämmer med en hastighetsbaserad regel
men bevisar den inte. Den nya versionen är ännu inte körd mot ICA.

Byggt i steg 2 (utöver steg 1):
- `src/api/callBudget.ts` – glidande fönster (standard 60 anrop/5 min, ≥ 1 s
  mellan anrop), spärrbrytare (stängd/öppen/halvöppen med ett provanrop),
  exponentiell paus (5, 10, 20, max 30 min), `Retry-After` respekteras, budgeten
  sänks till 80 % av antalet anrop vid första naturliga spärr. Persistens i
  `storage.local`.
- Tillfälligt tak: högst **6 butiker per körning** (`MAX_STORES_PER_RUN`,
  hemmabutik först, därefter heuristisk formatordning – ej verifierad).
- Sökningar grupperas per butik (samma butik + samma sökord = ett anrop), körs
  med låg samtidighet och avbryts vid första 429/403/202.
- Korgkontrollen i popupen är 1 anrop (förut 3).
- Popup: paus-banner med klockslag, "Jämförde X av Y butiker", skillnad mellan
  *Ej kontrollerad* och *Saknas*.
- Tester: 202 st (budget, klient med mockade svar, injicerade funktioner,
  integrationstest av service workern). Inga riktiga ICA-anrop görs i testerna.

Byggt efter steg 2 (2026-12-17, på användarens begäran "gör bara så att det fungerar"):
- `src/api/priceCache.ts` – priscache **per butik**: sortiment 12 h, sökresultat
  (kampanjpriser per vara, antal ingår i nyckeln) 6 h. Sparas i `storage.local`.
  Ofullständiga sortiment och spärrade/felaktiga/ej kontrollerade sökresultat sparas
  aldrig. Utgångna poster rensas vid varje körning.
- Taket på 6 butiker är borttaget: alla butiker jämförs, hemmabutiken först. En
  *kall* körning är begränsad av budgeten (60 anrop/5 min) och pausas om den inte
  hinner; det som hunnit hämtas är sparat, så nästa körning fortsätter där den
  slutade. En körning med färsk cache kräver bara butikslista + korg (2 anrop).
- Kvaliteten på rabattkontrollen är oförändrad: samma sökningar görs för alla
  butiker – de görs bara en gång per 6 h i stället för vid varje körning.
- Rapporten visar hur mycket som kom från cachen och hur gamla priserna är.
- Kvar: ingen knapp för att tvinga uppdatering (cachen går ut av sig själv),
  ingen planerare/kostnadsvisning, ingen butiksväljare. Gränsen för ICA:s
  hastighetsskydd är fortfarande okänd (mäts passivt via rapporten).
- ICA:s köpvillkor (ica.se/handlaonline-kopvillkor) saknar bestämmelser om
  automatiserad åtkomst; avsnitt 1.2 ger butiken rätt att spärra konton vid
  "otillbörligt beteende" som "försvårar" nätbutiken eller "orsakar skada".

**Mätläge 2026-12-17:** på användarens begäran är budgeten satt till 100 anrop/5 min
(≈ 20/min, ett anrop var 3:e sekund) i `DEFAULT_BUDGET_CONFIG` för att se om ICA
spärrar. Det ligger över den misstänkta gränsen ~80/5 min. Första spärren stoppar allt
utan nytt försök och sänker budgeten till 80 % av antalet anrop. Förvärmning (lokal,
i bakgrunden medan korgen byggs) är beslutad men inte byggd; den ska ha en egen,
lägre takt (förslag ≈ 15 anrop/5 min).

**Fynd i ICA:s egen JS (index-Cc_3ok6f.js, läst lokalt 2026-12-17, ej verifierat mot riktiga svar):**
- `PUT /stores/{id}/api/webproductpagews/v6/products` ("decorate"): tar en LISTA
  productId (body) och returnerar `products[]` med `price`, `promoPrice`, `unitPrice`,
  `promotions[]`, `basketLines` samt `missedPromotions[]`. Om priset/kampanjerna där
  stämmer kan en hel korg kollas i ETT anrop per butik (≈ 64 anrop totalt) i stället
  för 2 sortimentsanrop + 1 sökning per vara och butik. Okänt: kroppens exakta form,
  om flerköps-/Stammis-erbjudanden ingår, och hur den beter sig för varor som butiken
  inte för (`unknownProductsRegionId` finns som parameter).
- `GET /v6/product-pages/promotions?categoryId=…&pageToken=…`: bläddringsbar lista över
  butikens kampanjvaror. `GET /v4/promotion/{id}` och `/v4/promotion/retailer-id/{id}`:
  kampanjdetaljer.
- Sidan laddar AWS WAF:s captcha-SDK (awswaf.com/jsapi.js) – bekräftar källan till captchan.
- Nästa steg: ETT verifierande anrop i användarens webbläsare (läsning, ändrar inte korgen).

## Bakgrund och hypotes

Hypotes (OBEKRÄFTAD): ICA har infört en gräns på runt 80 API-anrop per 5 minuter.
Oavsett om den stämmer gör tillägget onödigt många anrop och sväljer fel tyst, så
en spärr kan se ut som att varor saknas.

Regler för arbetet:
- Försök inte kringgå ICA:s spärr (inga proxys, IP-byten eller förfalskade tokens).
  Målet är färre anrop.
- Skicka inte massanrop för att hitta gränsen. Testa logik med mockade svar.
- Kör inte apply-quantity (ändrar den riktiga varukorgen) utan att fråga först.
- Användarvillkoren om automatiserad åtkomst är **inte lästa** (ICA:s domäner var
  blockerade i sessionens nätverk). Lös innan tillägget marknadsförs.

## Steg 1 – anropsräkning (verifierad mot koden)

S = antal butiker med hemleverans i postnumret, N = antal varor i korgen.

```
min = 4 + 2·S
max = 4 + 2·S + N + S·N
```

_Tabellen beskriver den gamla designen; funktionerna i den är numera borttagna._

| Del | Anrop | Källa |
|---|---|---|
| Butikslista | 1 | `icaClient.ts` fetchStoresForZip |
| Korg + sortiment för källbutiken | 1 + 2 | `fetchActiveCart` |
| Sortiment per butik (tag=web, tag=lihp) | 2·S | `fetchStoreCatalogue` |
| Fallback-sökning för varor utan ID | U ≤ N | `readProductEntitiesInMainWorld` |
| v6-sökning per (butik, vara) | J ≤ S·N | `iframeLookupInMainWorld`, 30 samtidiga |

S = 64: minst 132 anrop. N = 10 / 20 / 30: upp till 782 / 1 432 / 2 082.
Popupen gör dessutom 3 anrop (korg + 2 sortiment) varje gång ett resultat visas
(`CHECK_CART_FINGERPRINT`), trots att fingeravtrycket bara behöver korgen.
`hasMemberDiscount` blir `true` för varje vara med quantity > 1, och katalogen
innehåller bara ~309 varor, så J ligger troligen nära S·N (slutsats, ej mätt).

Tysta fel före steg 2: `.catch(() => null)` i sortimentshämtningen,
`if (!resp.ok) continue` i sökningen, 202 → `json()`-fel som fångades, 403 visades
som "inte inloggad". En butik där båda sortimentsanropen misslyckades blev en
tom butik, vilket genererade N extra sökningar (positiv återkoppling vid spärr).

## Steg 2 – byggt (commit 670aa13, ebf4fbf)

- `src/api/callLog.ts`: klassificering (429/403/202 = spärrad, 401 = ej inloggad,
  404, fel), `CallRecorder`, `CallReport`, persisterad logg, `findFirstBlock`.
- Alla anrop loggas; injicerade sökningar returnerar rå status/matched/at.
- Popup: `CallReportPanel` + per-vara-status (Spärrad / Fel vid hämtning / Ej
  kontrollerad skiljs från Saknas).
- Rapporten innehåller bl.a. `total`, `byStatus`, `blocked`, `noMatch`,
  `failedCatalogueStores`, `peakIn5Min`, `callsLast5Min` och `firstBlock`
  (statuskod + antal anrop före första spärren + anrop senaste 5 min).
- Beteendeändringar: 403/429/202 ger `BLOCKED_HTTP_<status>` (förut
  NOT_LOGGED_IN resp. json()-fel); korgkontrollen svarar "osäker" vid fel.

## Testprotokoll – nuvarande lösning i riktig Chrome

Syfte: avgöra om tillägget fungerar som det är, och om spärren/gränsen finns.
Testet är passivt: det är en vanlig jämförelse, loggningen lägger inga anrop.

Förutsättningar
- Inloggad på handlaprivatkund.ica.se, en ICA-flik öppen (utan den hoppas
  sökningarna över och varor ser ut att saknas).
- En realistisk varukorg, notera N. Notera S (antal butiker som popupen visar).
- Lättare test utan kodändring: ett postnummer med få hemleveransbutiker ger
  lägre S och därmed färre anrop.

Genomförande
1. `git pull`, `npm run build` (eller använd committad `dist/`). Ladda om
   tillägget i `chrome://extensions` (det finns nu en `dist/chunks/`-mapp).
2. Öppna tilläggets service worker-konsol (chrome://extensions → "service worker").
3. Vänta minst 5 minuter utan annan ICA-aktivitet (ren mätning).
4. Klicka **Jämför priser en gång**. Klicka inte "Uppdatera" och öppna inte andra
   ICA-sidor under körningen. Nuvarande bygge har ingen paus vid spärr.
5. Notera från popupens "Anropslogg" / konsolraden `[ICA-anrop]`:
   total, statuskoder, spärrade, firstBlock, peakIn5Min, failedCatalogueStores,
   noMatch, hur lång tid körningen tog, S och N, och om resultatet ser rimligt ut.
6. Bevis att spara: i service worker-konsolen
   `chrome.storage.session.get(['callReport','callLog']).then(r => console.log(JSON.stringify(r)))`
7. Kom spärr: stoppa, vänta minst 10–15 minuter, kör sedan högst en gång till
   för att se om det upprepas.
8. Ändra inte din riktiga korg i det här testet. "Öppna billigaste varukorg"
   (apply-quantity) är otestat och körs bara efter uttryckligt OK.

Tolkning

| Utfall | Slutsats | Konsekvens för planen |
|---|---|---|
| Inga spärrar trots > 80 anrop på 5 min | Gränsen på 80 stöds inte (åtminstone inte här) | Behåll loggning, snabba vinster och en enkel spärrbrytare; skjut upp butiksval/cache |
| Spärr (429) efter ca N anrop | Gräns finns; N ger budgeten (≈ 0,8·N) | Bygg hela planen med den budgeten |
| 403 direkt/tidigt | Troligen utloggad eller WAF, inte antalsgräns | Undersök inloggning/session först |
| 202 | Utmaning/väntesvar | Behandla som spärr; undersök vad svaret innehåller |
| `failedCatalogueStores` > 0 utan spärr | Nätverks-/serverfel, inte gräns | Retry med backoff, ingen budget |
| Många `noMatch`, inga spärrar | Sökfrasen träffar inte (matchningslogik) | Fixa sökningen, inte anropsvolymen |
| Status 0 ("inget svar") | Nätverksfel eller oläsbart svar | Granska konsolen |

## Steg 3 – designförslag (ej byggt)

1. **Snabba vinster** (ingen ny behörighet): korgkontroll = 1 anrop (3 → 1);
   återanvänd källbutikens sortiment (−2); slå ihop sökningar med samma sökfras i
   samma butik; skörda alla produkter i söksvaret till cachen; hoppa över butiker
   där båda sortimentsanropen misslyckades (bryter återkopplingen); samtidighet
   30 → 2–3 med minsta avstånd; spara hur många unika varor `tag=lihp` tillför.
2. **Butiksval:** hemmabutik + 5 valda (K = 6), max 10; lista med kryssrutor
   sparad per postnummer i `chrome.storage.local`; standard = historiskt billigast,
   annars rangordning efter butikstyp (heuristik, ej mätt); "Kolla fler" lägger
   till 3 åt gången inom budgeten.
3. **Prischache:** rådata per (butik, retailerProductId) i `chrome.storage.local`,
   priset räknas ut efter cachen. TTL: priser 12 h, butikslista 7 dygn, "ingen
   träff" 24 h, spärr/fel cachas aldrig; gamla poster (≤ 48 h) får användas när
   budgeten är slut, märkta. Tak 5 000 poster. Prisberäkningen flyttas från MAIN
   world till service-workern (testbar, cachebar) efter karakteriseringstester.
   Uppdatera `docs/privacy-policy.html` och `docs/store-listing.md`.
4. **Gemensam anropsbudget med paus:**

```ts
// src/api/callBudget.ts – ren logik, klocka och lagring injiceras (testbart)
type CircuitState = "closed" | "open" | "half_open";

interface BudgetConfig {
  limit: number;      // anrop per fönster, standard 60 (under misstänkta 80)
  windowMs: number;   // 5 min
  minGapMs: number;   // minsta avstånd mellan anrop
}

interface BudgetState {
  circuit: CircuitState;
  blockedUntil: number | null;    // epoch ms, sätts vid spärr
  consecutiveBlocks: number;      // styr exponentiell väntan
  observedBlockAt: number[];      // anrop-i-fönstret när en spärr kom
}

interface CallBudget {
  /** Väntar tills en plats finns; kastar BudgetPausedError om kretsen är öppen. */
  acquire(kind: CallKind): Promise<void>;
  /** Rapportera svar: 429/403/202 öppnar kretsen, 2xx stänger den. */
  report(status: number, retryAfterSec?: number): void;
  snapshot(): { used: number; limit: number; blockedUntil: number | null };
}
```

   - Alla anrop går via budgeten, även de injicerade sökningarna (små partier
     med avbrytare efter första spärren).
   - Vid spärr: vänta enligt `Retry-After`, annars 5/10/20 min (max 30); inga
     ICA-anrop alls under pausen; därefter ett enda korganrop som test; spärr igen
     dubblar väntan; `blockedUntil` sparas i storage.
   - Budgeten sänks till 80 % av lägsta observerade spärrpunkt (passivt, aldrig
     genom att leta efter gränsen).
   - Planering före körning: "ca X anrop (Y från cache), ~Z min, budget kvar B/60";
     jobb tas i fallande pris × antal; allt hamnar direkt i cachen så att en
     avbruten körning kan återupptas; delresultat visas ("N av M butiker").
   - Service-workern hålls vaken med ett lagringsanrop var 20:e sekund (max 15 min).
     Alternativ: behörigheten `alarms` (ger uppdateringsfråga för användare).

Förväntad effekt (N = 20, antagande: de flesta varor behöver sökning):
kall körning med 6 butiker ≲ 134 anrop (≈ 11 min vid 60/5 min), samma korg igen
inom 12 h = 1 anrop, en tillagd vara ≈ 7 anrop, popup öppnad = 1 anrop.

## Beslut (ej formellt bekräftade; steg 2 byggdes med rekommendationerna)

1. Antal butiker: standard 6 (hemmabutik + 5), max 10. *Rek: 6.*
2. Budget: 60 anrop per 5 min, anpassas nedåt vid verkliga spärrar. *Rek: 60.*
3. Kall körning på ~11 min med löpande delresultat, eller K = 3 (~6 min)? *Rek: 6 + delresultat.*
4. Behörigheten `alarms`: *Rek: nej, håll-vaken-lösning.*
5. Varor som inte hunnit kontrolleras: får inte göra en butik "billigast", men en
   uppskattning (hemmabutikens pris, märkt) visas. *Rek: ja.*

## Byggordning

1. Snabba vinster. 2. `callBudget` + spärrbrytare + tester. 3. Pris-härledning som
ren funktion med karakteriseringstester, sedan `priceCache`. 4. Planerare,
butiksval och UI. 5. Integritets- och butikstext.

Tester (steg 4 i uppgiften): glidande fönster, spärr och väntan, `Retry-After`,
exponentiell backoff och test-anrop, att spärrad ≠ saknas, TTL, att en misslyckad
butik inte skapar fler anrop, persistens av budgetstate.

## Risker och öppna frågor

- Användarvillkor (läst 2026-12-17, bara www.icagruppen.se och www.ica.se var nåbara):
  icagruppen.se/anvandarvillkor gäller koncernens egen webbplats (privat,
  icke-kommersiellt bruk; förbjuder att "inverka negativt på andras möjlighet att
  använda hemsidan"). ica.se har villkor för appen och hjälproboten, men inga
  funna som uttryckligen tillåter eller förbjuder automatiserad åtkomst.
  Villkoren för själva e-handeln (handla.ica.se / handlaprivatkund.ica.se) och
  deras robots.txt är **ej lästa** – de domänerna är blockerade här. Färre
  anrop gör inte användningen tillåten.
- Okänt om gränsen gäller per IP, konto, session eller värd
  (`handla.ica.se` / `handlaprivatkund.ica.se`); vanlig surfning kan räknas in.
- Prisberäkningen som flyttas saknar tester i dag – tester skrivs först.
- apply-quantity och korg-API:ets skrivväg är otestade.
- `node_modules/` och `dist/` är spårade i git; `npm ci` på en annan plattform
  ändrar `node_modules` (macOS-binärer). Överväg `.gitignore`.

## Fynd: ICA:s egen "decorate"-förfrågan (observerad i webbläsaren, 2026-12-17)

Källa: användaren klistrade in ICA-sidans egen `PUT /stores/{id}/api/webproductpagews/v6/products`
(förfrågan + svar, hemmabutiken). Inga cookies/tokens ingår i det som sparas här.

- **Request-kropp = ren JSON-lista med `productId` (UUID)**, t.ex. 24 id:n i ett anrop.
  (Vårt första konsoltest hade rätt kropp; 403 berodde på saknade CSRF-huvuden, se nedan.)
- **Svar** `{ products[], missedPromotions[], restrictedGroups }`. Per produkt: `productId`,
  `retailerProductId`, `name`, `price.amount`, `unitPrice`, `available`, `promotions[]`.
- `promotions[]` innehåller `promoId`, `description` (text, t.ex. "3 för 45 kr", "2 för 249 kr"),
  `requiredProductQuantity` (saknas ibland, t.ex. på en dubblett-kampanj), `type: "OFFER"`.
  => flerköpspriser finns i svaret *utan* per-vara-sökning. Priset måste tolkas ur `description`.
- `missedPromotions[]` visar kampanjer som inte aktiverats ännu (krävd mängd per produkt).
- **Ej verifierat:** (1) att Stammis-/medlemspriser ingår (alla observerade var `OFFER`),
  (2) om andra butikers priser fås med samma `productId` mot en annan butiks sökväg,
  (3) beteende för produkter som butiken inte säljer, (4) om 24+ id per anrop är tillåtet.
- **Konsekvens om (2) håller:** en jämförelse kan kosta ~1 anrop per butik (≈64) i stället
  för katalog + per-vara-sökningar. Ska verifieras med ETT manuellt anrop i användarens egen
  webbläsare innan något byggs. Inga bypass-metoder; mockade svar i tester.

## Fynd 2: 403 var ett CSRF-fel, och decorate ger butiksspecifika priser (2026-12-17)

- **403 på decorate = `ecom-csrf-failure: true`** (tomt svar, CloudFront-felsida), inte WAF/spärr.
  Sidans egna anrop skickar `X-CSRF-TOKEN` (från `window.__INITIAL_STATE__.session.csrf.token`),
  `ecom-request-source: web` och `ecom-request-source-version` (`...session.metadata.assetVersion`).
  Tilläggets `applyCartInMainWorld` skickar redan dessa. Användarens session var alltså inte flaggad.
- Med korrekta huvuden, samma tre produkter (manuellt, läsande, 1 anrop per butik):

  | Produkt | Hemmabutik 1003408 | Annan butik 1004501 |
  |---|---|---|
  | Tomatpuré 200g ICA | 18.65 (3 för 45 kr) | 18.40 (inga kampanjer) |
  | Tortilla | 11.90 (2 för 22 kr) | 12.30 (inga kampanjer) |
  | Tonfisk i vatten | 17.90 (6 för 99 kr) | 18.45 (inga kampanjer) |

- **Slutsats 1 (säker):** decorate returnerar butikens egna hyllpriser även för en annan butik
  => ordinarie pris för hela korgen ≈ 1 anrop/butik.
- **Avgjort (test 3, manuellt, 1 anrop per butik mot 1003415 och 1051011):** decorate returnerar
  kampanjer även för andra butiker än användarens egen, och de stämmer med tilläggets cachade
  sökresultat: Morötter Eko 1kg `15 kr/st` (hyllpris 28.98 resp. 19.90) och God Morgon Apelsin 1l
  `20 kr/st` (hyllpris 23.98 resp. 23.95). `productId` är samma UUID i alla butiker. 1004501 hade
  alltså helt enkelt inte de tre kampanjerna. Kampanjer är **inte** bundna till aktuell butik.
- **Konsekvens:** hyllpris + kampanjer för hela korgen ≈ 1 decorate-anrop per butik (≈64) i stället
  för katalog + per-vara-sökningar. Befintlig tolkning av `N för X kr` och `X kr/st` i
  `mainWorld.ts` kan återanvändas på `promotions[].description`.
- **Fortfarande overifierat:** Stammis-/medlemspris utan `OFFER`-typ, `price.current` i decorate-svaret,
  varor butiken inte säljer, max antal id per anrop (24 fungerade), `requiredProductQuantity` som saknas.
- (Tidigare öppen fråga, nu löst:) kampanjer kom bara för hemmabutiken i test 2 – förklaringen var
  att 1004501 saknade just de kampanjerna.

## Byggt: jämförelsen bygger på decorate (2026-12-17)

**Anropsformel nu:** butikslista 1 + korg 1 + ett decorate-anrop per butik (S) = **2 + S**
(≈66 för 64 butiker). Korgen har högst 24 id per anrop; större korgar delas (`DECORATE_MAX_IDS`).
Tidigare: min 4 + 2·S, max 4 + 2·S + N + S·N. Hemmabutikens sortiment hämtas inte längre
(namn och `retailerProductId` kommer från decorate-svaret) och inte heller fallback-sökningarna
för varor utan id.

- `src/utils/decorate.ts` – ren logik: gruppering, tolkning av `promotions[].description`
  (`N för X kr`, `X kr/st`, `Max N erbj/hushåll`; `requiredProductQuantity` som saknas ersätts av N
  ur texten), `toStoreProduct` så att `buildStorePrice` används oförändrad.
- `src/background/mainWorld.ts` – `decorateInMainWorld`: PUT med sidans CSRF-huvuden
  (token läses ur sidans tillstånd och loggas aldrig), jämnt tempo, stopp vid första spärren.
  **403 + `ecom-csrf-failure: true` är ett CSRF-fel, inte en spärr:** loggas som fel, rapporteras
  inte som 403 till budgeten (ingen paus) och ger meddelandet "Ladda om ICA-fliken".
- `src/api/priceCache.ts` – `decCache:<butik>`, nyckel `<productId>:<antal>`, 6 h. Spärrade svar
  och fel sparas aldrig. En omkörning med oförändrad korg kostar 2 anrop.
- Anropstyp `decorate` i loggen/rapporten; ny rapportrad om korgpriser som uppslaget inte visar.
- Utan öppen ICA-flik: `NO_ICA_TAB` (token och session finns bara i sidan).

**Kvarstående risker (verifiera i en riktig körning):**
1. **Stammis-/medlemspriser:** om decorate inte innehåller dem ser jämförelsen dem som hyllpris.
   Rapporten visar "N varor har ett lägre pris i din korg än prisuppslaget" (`priceGapItems`)
   när det händer i hemmabutiken. Den gamla v6-sökningen (`iframeLookupInMainWorld`) och
   sortimentshämtningen är borttagna ur koden (se git-historiken före `d142548`) och kan
   återinföras som reserv för just de varorna om det skulle behövas.
2. Max antal id per anrop är bara känt upp till 24.
3. Vad ICA gör vid ~66 anrop på kort tid är fortfarande okänt; budgeten (60–100/5 min) och
   kretsbrytaren gäller som förut.
4. Pris-per-enhet vid antal > N i "N för X kr" följer den tidigare förenklingen (alla enheter
   får X/N, begränsat av `Max N erbj/hushåll`).

Tester (mockade svar, inga ICA-anrop): `decorate.test.ts`, `decorateInMainWorld` i
`mainWorld.test.ts`, prisuppslagscache i `priceCache.test.ts`, och hela körningen i
`serviceWorker.integration.test.ts` (40 butiker = 42 anrop, kampanj i annan butik, spärr,
CSRF-fel, saknad vara, ingen ICA-flik).

## Första riktiga decorate-körningen: captcha vid anrop 46 (2026-12-17)

Användarens logg (66 anrop, 1 butikslista + 1 korg + 64 decorate), tempo 3 s mellan anrop:

| Anrop | Tid från start | Resultat |
|---|---|---|
| 1–47 (korg, butikslista, 45 decorate) | 0–141 s | 200 |
| 48–67 (20 decorate) | 144–197 s | **405**, `x-amzn-waf-action: captcha` |

- **Gränsen låg vid ca 46 anrop på ca 2,4 min (≈19/min)**; den tidigare mätningen (100/5 min) gav
  också captcha. Ett jämnt tempo på 12/min har körts utan captcha. Exakt gräns fortfarande okänd.
- **Captcha visas som HTTP 405** (AWS WAF svarar så på fetch/XHR när en captcha krävs), inte 429/403.
  405 räknades som vanligt fel → tillägget fortsatte skicka 20 anrop in i captchan och rapporten
  visade "Spärrade: 0". **Rättat:** 405 ingår nu i `BLOCKED_STATUSES` (kretsbrytaren öppnas, körningen
  stoppar direkt) och i de tre injicerade funktionerna.
- **Budget tillbaka till 60 anrop/5 min med 5 s mellan anrop** (12/min). Första körningen mot alla
  64 butiker tar då ca 5,5 min; därefter hämtas bara det som saknas i cachen (6 h).
- De 45 lyckade butikerna ligger i `decCache:*`, så en omkörning efter captchan behöver bara
  butikslista, korg och de ca 19 saknade butikerna.

## Cache av rådata, fyllnad ur historik, delresultat (2026-12-17, natt)

Utvecklat utan att köra något mot ICA (allt med mockade svar, 290 tester).

1. **Cachen håller RÅDATA per (butik, productId)** (`decCache:<butik>`, 6 h): hyllpris, aktuellt pris och
   kampanjtexter. Priset för det antal som gäller räknas om lokalt, så **ändrad mängd i korgen
   kostar 0 anrop** (förut: nytt anrop per butik eftersom nyckeln innehöll antalet).
2. **Fyllnad ur historiken (`itemHistory.ts`):** ett decorate-anrop kostar lika mycket för 3 som för 24 id.
   När en butiks cache saknar få varor fylls sista anropet upp med högst 12 varor ur användarens
   korghistorik (senast sedda först, max 150 varor, glöms efter 60 dagar). De hämtas alltså i förväg
   utan ett enda extra anrop och är gratis nästa gång de läggs i korgen. Fyllnadsvaror ingår aldrig i
   jämförelsen och räknas inte som "saknas". Historiken fylls av körningen och av korgkontrollen.
   *Obekräftat mot ICA:* att ICA accepterar fler id än korgens (24 har setts i ICA:s egna anrop).
3. **Delresultat:** efter varje batch om 6 anrop (och före första anropet, från cachen) publiceras ett
   delresultat i `chrome.storage.session.comparisonPartial`; popupen visar "Delresultat: N av M butiker
   jämförda, billigast hittills …". Ett färdigt/pausat resultat har `pendingStores` med orsak
   (`not_reached`, `blocked`, `error`) och `storesTotal`; popupen listar dem ("Visa butiker som inte
   jämförts") och säger att billigast/besparing bara gäller de jämförda.
4. **Butiksordning:** `storeRanking` (lokalt) sparar förra jämförelsens prisordning; nästa körning hämtar
   hemmabutiken först, sedan butikerna i den ordningen (billigast först) – delresultatet blir
   användbart tidigt och en avbruten körning har hunnit med de mest lovande butikerna.
5. **Utan ICA-flik** visas det som finns i cachen (resterande butiker som `not_reached` och en
   gul rad) i stället för ett fel – felet `NO_ICA_TAB` kommer bara om cachen är helt tom.
6. **Pausad omkörning** tar inte bort resultatet: knappen visar "Pausad till HH:MM", och ett fel vid
   omkörning visas som en rad ovanför det senaste resultatet.
7. Captcha (HTTP 405 med `waf: captcha`) stoppar alla anrop direkt (se ovan); batcharna är små (6 anrop)
   så stoppet sker snabbt och delresultatet hinner publiceras.

**Ej gjort / idéer:** bakgrundsförvärmning med egna anrop (kräver att ICA:s gräns är känd – fyllnaden
ovan ger det mesta av nyttan utan extra anrop); "tvinga uppdatering" av cachen; butiksval.

## Körning 2: captcha efter 49 anrop trots 5 s mellan anrop (2026-12-18)

- 50 anrop (1 butikslista, 1 korg, 48 decorate); **405 + captcha vid anrop 50** ("49 de senaste 5 min").
  47 av 64 butiker hann jämföras; 17 återstår; popupen visade delresultat, lista över ej jämförda och
  pausen ("Pausad till HH:MM") som tänkt. Stoppet var omedelbart (1 spärrat anrop).
- Körning 1 gav captcha efter 46 lyckade anrop (3 s mellan anrop), körning 2 efter 49 (5 s mellan anrop).
  **Slutsats: gränsen är ett antal anrop (≈ 46–50) per ca 5 min, inte ett visst tempo.** Möjligen räknas
  användarens egna sidanrop med. Att sänka tempot från 20 till 12 anrop/min hjälpte alltså inte.
- Budgeten sänkt till **40 anrop per 5 min** (5 s mellan anrop). Den inlärda gränsen (80 % av 49 ≈ 39)
  är redan sparad i användarens webbläsare och gäller likadant.
- En kall körning mot 64 butiker (≈ 66 anrop) tar därmed två fönster (≈ 8–9 min); därefter räcker
  cachen i 6 h, och ändrad mängd eller nya varor kostar få anrop tack vare rådatacachen och fyllnaden.

## Verifierat i riktig användning (2026-12-18, användarens egna körningar)

| Körning | Anrop | Status | Resultat |
|---|---|---|---|
| Kall, 64 butiker (budget 60, tempo 5 s) | 50 | 49 × 200, 1 × 405 captcha | 47 av 64 jämförda, stopp direkt, delresultat + lista över ej jämförda |
| Fortsätt efter paus | 19 | 19 × 200 | 64 av 64; 235 varor från cachen |
| Ändrad mängd på en vara | **2** | 2 × 200 | 64 av 64; 320 varor från cachen, priser omräknade lokalt (+65,00 kr i alla butiker) |
| Ny vara (6 varor, budget 40/5 min) | 66 | **66 × 200, 0 spärrar**, högst 41 anrop i ett 5-minutersfönster | 64 av 64, billigast fortfarande användarens egen butik (343,17 kr; näst Österåker 345,95 kr) |

- Ingen gul varning om korgpris lägre än uppslaget (`priceGapItems` = 0): decorate verkar innehålla de
  kampanjer/medlemspriser som korgen använder (testat med 5–6 varor).
- Marginalen mot den observerade captcha-gränsen (46–49 anrop/5 min) är ca 5 anrop vid toppen (41);
  sänk `limit` i `callBudget.ts` om captcha kommer igen.
- Ej verifierat i riktig körning: fyllnad ur historik (märks först när cachen gått ut), kampanjer med
  "Max N erbj/hushåll" och mycket stora korgar (>24 varor, flera anrop per butik).
