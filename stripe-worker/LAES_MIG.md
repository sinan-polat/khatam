# Stripe-betaling via Cloudflare Workers

Siden ligger på GitHub Pages, og den kan ikke gemme hemmelige nøgler. Derfor laver denne lille worker betalingen:
kurven sendes hertil, workeren slår de rigtige priser op (den stoler aldrig på priser fra browseren), lægger fragt til og opretter en
Stripe Checkout-side. Kunden betaler hos Stripe og kommer tilbage til `qalam.dk/#/tak`, hvor betalingen bliver bekræftet.

## Opsætning (ca. 10 min)

1. **Opret Cloudflare-konto** på dash.cloudflare.com (gratis).
2. **Workers & Pages → Create → Create Worker.** Kald den `qalam-checkout` og tryk **Deploy**.
3. Tryk **Edit code**, slet alt i editoren, og indsæt hele indholdet af `worker.js`. Tryk **Deploy**.
4. **Stripe-nøglen:** I Stripe → Developers → API keys kopierer du **Secret key** (`sk_test_...` til test, `sk_live_...` når du går live).
   I Cloudflare: din worker → **Settings → Variables and Secrets → Add** → Type **Secret**, navn `STRIPE_SECRET_KEY`, indsæt nøglen → **Deploy**.
   Nøglen må aldrig stå i koden eller på GitHub.
5. Kopiér workerens adresse (fx `https://qalam-checkout.dit-navn.workers.dev`) og skriv den i `index.html`:
   `const CHECKOUT_API = 'https://qalam-checkout.dit-navn.workers.dev';`
   Kør derefter `node tools/seo.mjs`, commit og push.
6. **Betalingsmetoder:** I Stripe → Settings → Payment methods slår du MobilePay, kort, Apple Pay og Google Pay til.
   Workeren bruger automatisk dem, der er slået til.

## Test
Brug først `sk_test_`-nøglen. Betal med testkortet `4242 4242 4242 4242`, en dato i fremtiden og en vilkårlig CVC.
Ordren dukker op i Stripe under **Payments** (husk "Test mode"). Varerne står i beskrivelsen, og alle valg, adresse, telefon og besked står under **Metadata**.

## Status: butikken tager rigtige betalinger
Sat i gang 25. december 2026 og prøvet samme aften med et rigtigt køb på 5 kr. (ordre 2512-3302). Google Pay er slået til, Klarna er
slået fra, og butikken hedder QALAM i Stripe. Betalingssiden viser logo og farver, som styres af `BRAND` øverst i `worker.js`.

Skal nøglen skiftes en dag: Stripe → API keys → **Create a secret key** → Building your own integration → skabelonen **One-time payments**.
Cloudflare → qalam-checkout → **Settings → Variables and Secrets → Edit** → ret `STRIPE_SECRET_KEY` → **Deploy**.

## Ordremails
Når en ordre er betalt, giver Stripe besked til workeren (webhooken `qalam-ordremails` peger på `/stripe`). Workeren henter ordren hos
Stripe og sender to mails gennem Resend:
- **"Ny ordre ..."** til ordre@qalam.dk: hvad der skal printes, adresse, telefon og hvornår den senest skal sendes.
- **"Din ordre ..."** til kunden: varer, priser og levering. Handelsbetingelserne er vedhæftet som PDF, fordi loven kræver, at kunden får dem.

Hver ordre får kun mails én gang. I Stripe står der `ordremail: sendt` på betalingen, når de er sendt.

- Virker det? Åbn https://qalam-checkout.sinanp2020.workers.dev/. Der skal stå `"mails":true`. Sendte mails kan ses på resend.com under **Emails**.
- Nøglen ligger i Cloudflare som `RESEND_API_KEY` (Secret). Mangler den, virker betalingen stadig, men der kommer ingen mails.
- DNS-posterne `resend._domainkey`, `rsend` og `send` hos Simply må ikke slettes.
- CVR, adresse og telefon står to steder: `BUSINESS` i `index.html` og `BUTIK` i `worker.js`.
- Retter du handelsbetingelserne i `index.html`, skal `handelsbetingelser.pdf` laves igen.
- Retter du `worker.js`, skal koden også lægges op i Cloudflare. Et push til GitHub opdaterer kun siden.

## Fortryd aftale
Siden `qalam.dk/#/fortryd` er lovpligtig og skal kunne findes fra alle sider (den står nederst). Kunden får straks en kvittering på mail med
dato og tidspunkt, og du får en mail med, hvad du skal gøre. Pengene skal være sendt retur senest 14 dage efter beskeden:
Stripe → betalingen → **Refund**. Du må vente, til du har fået varen, eller kunden har vist, at den er sendt.

## MobilePay (venter)
MobilePay koster 35 kr. om måneden plus 1,5 % + 2,80 kr. pr. betaling. Når du vil have det:
1. Stripe → Settings → Payment methods → MobilePay → **Enable**.
2. Ret `const MOBILEPAY = false;` til `true` i `index.html`, og kør `node tools/seo.mjs`. Så står MobilePay overalt på siden.

Adressen på betalingssiden viser, hvilken nøgle der bruges: `cs_test_` er test, `cs_live_` er rigtige penge.

## Når du ændrer priser eller produkter
Ret dem på qalam.dk/admin. Workeren henter selv priserne fra `data/products.json`.
Kun fragtpriserne står to steder: `const FREE = ...` i `index.html` og øverst i `worker.js`.
