// QALAM – Stripe Checkout via Cloudflare Workers
//
// The shop on GitHub Pages sends the cart here. This worker looks up the real prices (never trusts prices
// from the browser), adds shipping, and creates a Stripe Checkout Session. The customer is then sent to
// Stripe's own payment page (MobilePay, card, Apple Pay, Google Pay – whatever is enabled in the Stripe dashboard).
//
// Secrets (Cloudflare dashboard: Worker → Settings → Variables and Secrets → Add → type "Secret"):
//   STRIPE_SECRET_KEY   betaling
//   RESEND_API_KEY      ordremails. Mangler den, sendes der ingen mails, men betalingen virker stadig.
// Optional variables: SITE_URL (default https://qalam.dk), ORDRE_MAIL (hvor butikkens ordremails sendes hen, default ordre@qalam.dk).
//
// Endpoints
//   POST /checkout          body: { items:[...], checkout:{...} }   → { url }
//   GET  /session?id=cs_... → { paid, order, email, total }
//   POST /stripe            Stripe giver besked, når en ordre er betalt → ordremail til butikken og bekræftelse til kunden
//   POST /fortryd           body: { navn, ordre, email, varer }     → { ok, tid } + kvittering på mail (forbrugeraftaleloven § 20 a)

// ---- Produkter og priser hentes fra hjemmesiden (data/products.json) – samme fil, som admin-siden retter.
// Workeren stoler aldrig på priser fra browseren. Fragt står her:
const FREE = 349, SHIP_PS = 45, SHIP_HOME = 59, HOME_UPGRADE = 15;
const MIN_PRICE = 10; // sikkerhedsnet: varer under 10 kr afvises (beskytter mod en fejl eller et hack i produktfilen)
// Sådan ser Stripes betalingsside ud: QALAMs navn, logo og farver
const BRAND = { display_name: 'QALAM', background_color: '#F7F4EE', button_color: '#1F4A3D', border_style: 'rounded', font_family: 'inter',
  icon: { type: 'url', url: 'https://qalam.dk/icons/icon-512.png' } };
const SUBJECTS = { quran: 'Quran', tafsir: 'Tafsir', hadith: 'Hadith', aqidah: 'Aqidah', fiqh: 'Fiqh', seerah: 'Seerah', tazkiyah: 'Tazkiyah', adab: 'Adab', tarikh: 'Tarikh' };
// Butikkens oplysninger, som loven kræver i ordrebekræftelsen. Står også i BUSINESS i index.html.
const BUTIK = { navn: 'QALAM', cvr: '43925474', adresse: 'Egedalsvænge 50, 2980 Kokkedal', telefon: '50 58 42 45', mail: 'ordre@qalam.dk' };
const ALLOWED_ORIGINS = ['https://qalam.dk', 'https://www.qalam.dk', 'https://sinan-polat.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765'];

let CATALOG = null, CATALOG_AT = 0;
async function catalog(env) {
  if (CATALOG && Date.now() - CATALOG_AT < 60_000) return CATALOG;
  const site = (env.SITE_URL || 'https://qalam.dk').replace(/\/$/, '');
  const res = await fetch(`${site}/data/products.json`, { cf: { cacheTtl: 60 } });
  if (!res.ok) { if (CATALOG) return CATALOG; throw new Error('Butikken kan ikke hente priserne lige nu. Prøv igen om lidt.'); }
  const data = await res.json();
  CATALOG = Object.fromEntries((data.products || []).filter(p => !p.hidden).map(p => [p.id, p])); CATALOG_AT = Date.now();
  return CATALOG;
}

const clean = (s, n = 40) => String(s ?? '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);
const sizeOf = (p, it) => (p.sizes || []).find(s => s.id === it.size);
const price = (P, it) => { const p = P[it.id]; return p.sizes ? sizeOf(p, it).price : p.price; };
// Navnet på betalingssiden, kvitteringen og i ordremailen. Farve og emner er altid med, så man kan se præcis, hvad der er valgt.
function title(P, it) {
  const p = P[it.id], c = it.color && p.colors.find(c => c.id === it.color).label;
  let t = p.name;
  if (it.subjects) t += (p.pick > 1 ? `, ${p.pick} skilte` : '') + ': ' + it.subjects.map(k => SUBJECTS[k]).join(', ');
  else if (p.sizes) t += ' – ' + sizeOf(p, it).label;
  return c ? `${t}, ${c.charAt(0).toLowerCase()}${c.slice(1)}` : t;
}
const describe = (P, it) => { const p = P[it.id], s = p.sizes && sizeOf(p, it); return (s && s.meta) || p.type || p.name; };
// Til dig, der printer: navnet plus mål, dele i sæt og kasser og antal LED-lys
function printTekst(P, it) {
  const p = P[it.id], s = p.sizes && sizeOf(p, it), saet = s && s.id === 'saet', dele = [];
  if (saet) dele.push(...p.sizes.filter(x => x.id !== 'saet').map(x => x.label)); else if (s && s.meta) dele.push(s.meta);
  if (/LED/.test(p.type || '')) dele.push(`${saet ? p.sizes.length - 1 : 1} LED-lys`);
  if (!p.sizes && !it.subjects) { let t = ''; for (const x of (p.details || p.type || '').split(/(?<=\.) /)) { if (t && (t + x).length > 180) break; t += (t ? ' ' : '') + x; } dele.push(t.replace(/\.$/, '')); }
  return title(P, it) + (dele.length ? ` (${dele.join(', ')})` : '');
}

function readItems(P, raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 30) throw new Error('Kurven er tom eller ugyldig.');
  return raw.map(r => {
    const p = P[r.id]; if (!p) throw new Error('Varen findes ikke længere. Tøm kurven og prøv igen.');
    const it = { id: r.id, qty: Math.max(1, Math.min(20, parseInt(r.qty, 10) || 1)) };
    if (p.sizes) { if (!sizeOf(p, r)) throw new Error('Vælg en variant.'); it.size = r.size; }
    if (p.colors) { if (!p.colors.some(c => c.id === r.color)) throw new Error('Vælg en farve.'); it.color = r.color; }
    if (p.pick) {
      const s = Array.isArray(r.subjects) ? r.subjects.filter(k => SUBJECTS[k]) : [];
      if (s.length !== p.pick) throw new Error(p.pick === 1 ? 'Vælg et emne.' : `Vælg ${p.pick} emner.`);
      it.subjects = s;
    }
    if (!(price(P, it) >= MIN_PRICE)) throw new Error('Prisen på en vare ser forkert ud. Skriv til os.');
    return it;
  });
}

// Stripe's API takes form-encoded nested keys: line_items[0][price_data][currency]=dkk
function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
}
async function stripe(env, method, path, body) {
  const res = await fetch('https://api.stripe.com/v1/' + path, {
    method, body: body ? form(body) : undefined,
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const data = await res.json();
  if (!res.ok) { console.log('Stripe error', JSON.stringify(data.error || data)); throw new Error('Betalingen kunne ikke startes. Prøv igen om lidt.'); }
  return data;
}

async function createCheckout(req, env) {
  const { items: raw, checkout: c = {} } = await req.json();
  const P = await catalog(env);
  const items = readItems(P, raw);
  const goods = items.reduce((a, it) => a + price(P, it) * it.qty, 0);
  const free = goods >= FREE, home = c.ship === 'home';
  const ship = home ? (free ? HOME_UPGRADE : SHIP_HOME) : (free ? 0 : SHIP_PS);
  const site = (env.SITE_URL || 'https://qalam.dk').replace(/\/$/, '');
  // short, readable order number: day + month + 4 digits, e.g. 2711-4826
  const dm = new Intl.DateTimeFormat('da-DK', { timeZone: 'Europe/Copenhagen', day: '2-digit', month: '2-digit' }).formatToParts(new Date());
  const order = dm.find(p => p.type === 'day').value + dm.find(p => p.type === 'month').value + '-' + (1000 + crypto.getRandomValues(new Uint32Array(1))[0] % 9000);
  const email = clean(c.email, 120), phone = clean(c.phone, 20);
  const name = clean(`${c.fname || ''} ${c.lname || ''}`, 80);

  const line_items = items.map(it => ({
    quantity: it.qty,
    price_data: { currency: 'dkk', unit_amount: price(P, it) * 100,
      product_data: { name: title(P, it), description: describe(P, it).slice(0, 480) } },
  }));
  if (ship) line_items.push({ quantity: 1, price_data: { currency: 'dkk', unit_amount: ship * 100,
    product_data: { name: home ? 'Levering til døren (PostNord)' : 'Levering til PostNord pakkeshop' } } });

  const metadata = { ordre: order, levering: home ? 'Til døren' : 'Pakkeshop', navn: name, adresse: [clean(c.addr, 120), clean(`${c.zip || ''} ${c.city || ''}`, 65)].filter(Boolean).join(', '), telefon: phone, besked: clean(c.note, 480) };
  items.forEach((it, i) => { metadata[`vare_${i + 1}`] = `${it.qty} × ${printTekst(P, it)}`.slice(0, 480); });

  const params = {
    mode: 'payment', locale: 'da', client_reference_id: order,
    customer_email: /^\S+@\S+\.\S+$/.test(email) ? email : undefined,
    line_items, metadata,
    // altid i kroner – uden dette viser Stripe udenlandsk valuta til kunder på udenlandsk net
    adaptive_pricing: { enabled: 'false' },
    // receipt_email: kunden får altid en kvittering på mail, uanset indstillingen i Stripe
    payment_intent_data: { description: `QALAM ordre ${order}: ${items.map(it => `${it.qty} × ${title(P, it)}`).join(' · ')}`.slice(0, 900), metadata, receipt_email: /^\S+@\S+\.\S+$/.test(email) ? email : undefined,
      shipping: c.addr ? { name: name || 'Kunde', phone, address: { line1: clean(c.addr, 120), postal_code: clean(c.zip, 4), city: clean(c.city, 60), country: 'DK' } } : undefined },
    success_url: `${site}/#/tak?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${site}/#/kasse`,
  };
  // Udseendet må aldrig koste et salg: afviser Stripe det, laves betalingen uden
  let session;
  try { session = await stripe(env, 'POST', 'checkout/sessions', { ...params, branding_settings: BRAND }); }
  catch (e) { session = await stripe(env, 'POST', 'checkout/sessions', params); }
  return { url: session.url };
}

async function sessionStatus(url, env, ctx) {
  const id = url.searchParams.get('id') || '';
  if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new Error('Ugyldigt id.');
  const s = await stripe(env, 'GET', 'checkout/sessions/' + id);
  // Ekstra sikring, hvis Stripes egen besked ikke kommer frem: vent lidt, og send kun, hvis mailene ikke er sendt.
  if (s.payment_status === 'paid') ctx.waitUntil(new Promise(r => setTimeout(r, 15_000)).then(() => ordremail(env, id)).catch(e => console.log('Ordremail', e.message)));
  return { paid: s.payment_status === 'paid', order: s.client_reference_id, email: s.customer_details?.email || s.customer_email, total: (s.amount_total || 0) / 100 };
}

// ---- Mails (Resend) ----
const e = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kr = ore => (ore / 100).toLocaleString('da-DK', ore % 100 ? { minimumFractionDigits: 2 } : {}) + ' kr';
const dato = (sek, tid) => { const d = new Date(sek * 1000), z = { timeZone: 'Europe/Copenhagen' };
  return new Intl.DateTimeFormat('da-DK', { ...z, day: 'numeric', month: 'long', year: 'numeric' }).format(d)
    + (tid ? ' kl. ' + new Intl.DateTimeFormat('da-DK', { ...z, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(d).replace(/:/g, '.') : ''); };
// Lukkedage. Samme liste som HOLIDAYS i index.html.
const LUKKET = ['12-24', '12-25', '12-26', '12-31', '1-1', '2027-3-25', '2027-3-26', '2027-3-29', '2027-5-6', '2027-5-17'];
function efterHverdage(sek, n) {
  const d = new Date(new Date(sek * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Copenhagen' }) + 'T12:00:00Z');
  while (n > 0) { d.setUTCDate(d.getUTCDate() + 1); const md = `${d.getUTCMonth() + 1}-${d.getUTCDate()}`; if (d.getUTCDay() % 6 && !LUKKET.includes(md) && !LUKKET.includes(`${d.getUTCFullYear()}-${md}`)) n--; }
  return new Intl.DateTimeFormat('da-DK', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(d);
}

async function send(env, noegle, m) {
  const res = await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': noegle },
    body: JSON.stringify({ from: `${BUTIK.navn} <${BUTIK.mail}>`, reply_to: BUTIK.mail, ...m }) });
  if (!res.ok) { console.log('Mailfejl', res.status, (await res.text()).slice(0, 300)); throw new Error('Mailen kunne ikke sendes.'); }
}
const sendIgen = (...a) => send(...a).catch(() => new Promise(r => setTimeout(r, 1500)).then(() => send(...a)));

const SERIF = "Georgia,'Times New Roman',serif", SANS = "Arial,Helvetica,sans-serif";
const h2 = t => `<h2 style="font:400 19px ${SERIF};color:#1F4A3D;margin:28px 0 8px">${t}</h2>`;
const p = (t, s = '') => `<p style="margin:0 0 10px;${s}">${t}</p>`;
const lille = t => p(t, 'font-size:13px;line-height:1.55;color:#5f594e');
const knap = (url, t) => `<a href="${e(url)}" style="display:inline-block;background:#1F4A3D;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:4px;font-size:14px">${t}</a>`;
const ramme = (overskrift, indhold) => `<!doctype html><html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${overskrift}</title></head>
<body style="margin:0;padding:0;background:#F7F4EE"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F4EE"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e4dccb"><tr><td style="padding:22px 28px;border-bottom:1px solid #e4dccb">
<img src="https://qalam.dk/icons/icon-192.png" width="34" height="34" alt="" style="vertical-align:middle;border-radius:17px;border:0"> <span style="font:400 20px ${SERIF};letter-spacing:5px;color:#33302a;vertical-align:middle;padding-left:8px">QALAM</span></td></tr>
<tr><td style="padding:26px 28px 30px;font:400 15px/1.6 ${SANS};color:#33302a"><h1 style="font:400 26px/1.25 ${SERIF};color:#33302a;margin:0 0 14px">${overskrift}</h1>${indhold}</td></tr></table>
<p style="font:400 12px/1.6 ${SANS};color:#7a7365;margin:16px 0 0">${BUTIK.navn} · CVR ${BUTIK.cvr} · ${BUTIK.adresse}<br>Telefon ${BUTIK.telefon} · <a href="mailto:${BUTIK.mail}" style="color:#7a7365">${BUTIK.mail}</a></p></td></tr></table></body></html>`;
// En ren tekstudgave til mailprogrammer, der ikke viser HTML
const tekst = html => html.replace(/<head>[\s\S]*?<\/head>/, '').replace(/<a [^>]*href="(?!mailto:)([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, '$2: $1').replace(/<\/td><td[^>]*>/g, '  ').replace(/<(br|\/p|\/h1|\/h2|\/tr|\/li)[^>]*>/g, '\n').replace(/<li[^>]*>/g, '- ').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// Handelsbetingelserne som PDF fra siden. Loven kræver, at kunden får dem med i mailen, og et link er ikke nok (forbrugeraftaleloven § 13).
async function betingelser(site) {
  try {
    const r = await fetch(site + '/handelsbetingelser.pdf'), b = new Uint8Array(await r.arrayBuffer());
    if (!r.ok || String.fromCharCode(...b.subarray(0, 5)) !== '%PDF-') return {};
    let t = ''; for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode(...b.subarray(i, i + 8192));
    return { attachments: [{ filename: 'QALAM handelsbetingelser.pdf', content: btoa(t) }] };
  } catch { return {}; } // mailen skal frem, også hvis filen ikke kan hentes
}

// Henter den betalte ordre hos Stripe og sender to mails. Stripe er kilden, så ingen kan sende falske ordrer ind her.
async function ordremail(env, id) {
  if (!env.RESEND_API_KEY) return 'ingen mailnøgle';
  if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new Error('Ugyldigt id.');
  const sti = `checkout/sessions/${id}?expand[]=line_items`;
  const s = await stripe(env, 'GET', sti + '&expand[]=payment_intent').catch(() => stripe(env, 'GET', sti));
  const pi = s.payment_intent && s.payment_intent.id ? s.payment_intent : { id: s.payment_intent }, m = { ...s.metadata, ...pi.metadata }, ordre = m.ordre;
  if (s.payment_status !== 'paid' || !pi.id || !ordre) return 'ikke en betalt ordre';
  if (m.ordremail) return 'allerede sendt';
  const site = (env.SITE_URL || 'https://qalam.dk').replace(/\/$/, ''), adr = (pi.shipping && pi.shipping.address) || {}, navn = (pi.shipping && pi.shipping.name) || m.navn || (s.customer_details || {}).name || '';
  const email = (s.customer_details || {}).email || s.customer_email || '', doer = m.levering === 'Til døren', betalt = pi.created || s.created;
  const printes = Object.keys(m).filter(k => /^vare_\d+$/.test(k)).sort((a, b) => a.slice(5) - b.slice(5)).map(k => m[k]);
  const adresse = [navn, ...(adr.line1 ? [adr.line1, [adr.postal_code, adr.city].filter(Boolean).join(' ')] : [m.adresse])].filter(Boolean);

  const raekke = t => { const [, antal, rest] = t.match(/^(\d+) × ([\s\S]*)$/) || [, '1', t], [, ting, skel, resten = ''] = rest.match(/^(.*?)(: | – | \()([\s\S]*)$/) || [, rest], mere = skel === ' (' ? resten.replace(/\)$/, '') : resten;
    return `<tr><td width="26" valign="top" style="padding:12px 0;border-bottom:1px solid #e4dccb;font-size:20px;line-height:1.2">☐</td><td style="padding:12px 0;border-bottom:1px solid #e4dccb"><strong style="font-size:17px">${e(antal)} × ${e(ting)}</strong>${mere ? `<br><span style="font-size:16px">${e(mere)}</span>` : ''}</td></tr>`; };
  const tilButik = ramme(`Ny ordre ${e(ordre)}`,
    p(`<strong>Send senest ${efterHverdage(betalt, 5)}.</strong> Betalt ${dato(betalt)}, ${kr(s.amount_total)} i alt.`)
    + h2('Det skal printes') + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${printes.map(raekke).join('')}</table>`
    + (m.besked ? h2('Besked fra kunden') + p(e(m.besked), 'background:#F7F4EE;padding:12px 14px') : '')
    + h2(doer ? 'Send til døren' : 'Send til pakkeshop nær') + p(adresse.map(e).join('<br>')) + p(`Telefon ${e(m.telefon)}<br>E-mail ${e(email)}`)
    + p(knap(`https://dashboard.stripe.com/payments/${pi.id}`, 'Se betalingen i Stripe'), 'margin-top:20px')
    + lille('Svar på denne mail, så skriver du direkte til kunden.'));

  const linjer = ((s.line_items || {}).data || []).map(l => `<tr><td style="padding:8px 0;border-bottom:1px solid #eee7d9">${l.quantity > 1 ? l.quantity + ' × ' : ''}${e(l.description)}</td><td align="right" valign="top" style="padding:8px 0 8px 12px;border-bottom:1px solid #eee7d9;white-space:nowrap">${kr(l.amount_total)}</td></tr>`).join('');
  const bilag = await betingelser(site);
  const tilKunde = ramme('Tak for din ordre',
    p(`Vi har modtaget din ordre <strong>${e(ordre)}</strong> og din betaling. Vi printer varerne til dig, tjekker dem i hånden og sender dem inden for 3–5 hverdage.`)
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${linjer}<tr><td style="padding:10px 0"><strong>I alt, betalt ${dato(betalt)}</strong></td><td align="right" style="padding:10px 0 10px 12px;white-space:nowrap"><strong>${kr(s.amount_total)}</strong></td></tr></table>`
    + lille('QALAM er ikke momsregistreret, så der er ingen moms i prisen.')
    + h2(doer ? 'Leveres til døren med PostNord' : 'Leveres til en PostNord pakkeshop nær') + p(adresse.map(e).join('<br>')) + p('Er noget forkert, så svar på denne mail med det samme.')
    + p(`Fortryder du, eller er der noget galt med en vare? Læs om <a href="${site}/#/info#retur" style="color:#1F4A3D">returret og reklamation</a> på ${site.replace('https://', '')}.${bilag.attachments ? ' Handelsbetingelserne er vedhæftet.' : ''}`, 'margin-top:22px;padding-top:18px;border-top:1px solid #e4dccb'));

  await send(env, `butik-${pi.id}`, { to: [env.ORDRE_MAIL || BUTIK.mail], ...(email ? { reply_to: email } : {}), subject: `Ny ordre ${ordre}: ${printes.map(t => t.replace(/ \([\s\S]*\)$/, '')).join(' · ')}`.slice(0, 180), html: tilButik, text: tekst(tilButik) });
  if (email) await send(env, `kunde-${pi.id}`, { to: [email], subject: `Din ordre ${ordre} hos QALAM`, html: tilKunde, text: tekst(tilKunde), ...bilag });
  const sendt = { metadata: { ordremail: 'sendt' } }; // nøglerne ovenfor hindrer dobbelte mails, hvis dette fejler
  await stripe(env, 'POST', 'payment_intents/' + pi.id, sendt).catch(() => stripe(env, 'POST', 'checkout/sessions/' + id, sendt)).catch(() => {});
  return 'sendt';
}

// Fortryd aftale: kunden bekræfter på siden og får straks en kvittering med indhold, dato og tidspunkt.
const FORSOEG = new Map();
async function fortryd(req, env) {
  if (!ALLOWED_ORIGINS.includes(req.headers.get('Origin'))) throw new Error(`Brug formularen på qalam.dk, eller skriv til ${BUTIK.mail}.`);
  const d = await req.json(), ren = (s, n) => clean(s, n).replace(/(https?:\/\/|www\.)\S*/gi, '').replace(/\s+/g, ' ').trim();
  const navn = ren(d.navn, 80), ordre = ren(d.ordre, 120), email = clean(d.email, 120), varer = ren(d.varer, 400);
  if (navn.length < 2) throw new Error('Skriv dit navn.');
  if (ordre.length < 3) throw new Error('Skriv dit ordrenummer, eller hvad du købte og hvornår.');
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/.test(email)) throw new Error('Skriv en gyldig e-mail, så vi kan sende din kvittering.');
  const ip = req.headers.get('cf-connecting-ip') || '', nu = Date.now(), f = (FORSOEG.get(ip) || []).filter(t => nu - t < 600_000);
  if (f.length >= 5) throw new Error(`Der er sendt mange beskeder herfra. Vent lidt, eller skriv til ${BUTIK.mail}.`);
  const fejl = `Vi kan ikke sende din kvittering lige nu. Skriv til ${BUTIK.mail}, så gælder din fortrydelse fra, du sender mailen.`;
  if (!env.RESEND_API_KEY) throw new Error(fejl);
  FORSOEG.set(ip, [...f, nu]); if (FORSOEG.size > 5000) FORSOEG.clear();
  const sek = Math.floor(nu / 1000), tid = dato(sek, true), site = (env.SITE_URL || 'https://qalam.dk').replace(/\/$/, '');
  let fundet = null;
  try { const l = await stripe(env, 'GET', `checkout/sessions?limit=20&status=complete&customer_details[email]=${encodeURIComponent(email)}`);
    fundet = (l.data || []).find(s => s.client_reference_id && ordre.includes(s.client_reference_id)) || null; } catch { /* fortrydelsen gælder, også når opslaget ikke lykkes */ }
  const indhold = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F4EE"><tr><td style="padding:16px 18px;font-size:15px;line-height:1.7">Jeg fortryder min aftale om køb hos ${BUTIK.navn}.<br><strong>Ordre:</strong> ${e(ordre)}<br><strong>Varer:</strong> ${varer ? e(varer) : 'hele ordren'}<br><strong>Navn:</strong> ${e(navn)}<br><strong>E-mail:</strong> ${e(email)}<br><strong>Sendt:</strong> ${tid}</td></tr></table>`;
  const tilKunde = ramme('Vi har modtaget din fortrydelse', p('Her er din kvittering. Gem den.') + indhold
    + h2('Sådan gør du nu') + p(`Send varen til ${BUTIK.navn}, ${BUTIK.adresse}, senest 14 dage fra i dag. Du betaler selv returfragten. Er ordren ikke sendt endnu, stopper vi den, og så skal du ikke gøre noget.`)
    + p('Du får pengene tilbage senest 14 dage fra i dag. Vi kan dog vente, til vi har varen, eller du har vist, at den er sendt.'));
  const pi = fundet && fundet.payment_intent;
  const tilButik = ramme(`Fortrydelse: ${e(ordre)}`, p('En kunde har fortrudt sit køb. Kunden har fået kvittering.') + indhold
    + p(fundet ? `Ordren er fundet: ${kr(fundet.amount_total)}, betalt ${dato(fundet.created)}.` : '<strong>Ordren blev ikke fundet automatisk.</strong> Tjek ordrenummer og e-mail i Stripe.', 'margin-top:16px')
    + p(`<strong>Pengene skal være sendt retur senest ${dato(sek + 14 * 86400)}</strong>, men du kan vente, til du har fået varen, eller kunden har vist, at den er sendt. Er ordren ikke sendt endnu, så stop den.`)
    + (pi ? p(knap(`https://dashboard.stripe.com/payments/${pi.id || pi}`, 'Åbn betalingen i Stripe')) : ''));
  await sendIgen(env, `fortryd-kunde-${sek}-${email}`.slice(0, 250), { to: [email], subject: `Kvittering: din fortrydelse er modtaget (${ordre})`.slice(0, 180), html: tilKunde, text: tekst(tilKunde) }).catch(() => { throw new Error(fejl); });
  await sendIgen(env, `fortryd-butik-${sek}-${email}`.slice(0, 250), { to: [env.ORDRE_MAIL || BUTIK.mail], reply_to: email, subject: `Fortrydelse: ${ordre}, ${navn}`.slice(0, 180), html: tilButik, text: tekst(tilButik) }).catch(() => {});
  return { ok: true, tid };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    try {
      if (!env.STRIPE_SECRET_KEY) return json({ error: 'Stripe-nøglen mangler på serveren.' }, 500);
      if (req.method === 'POST' && url.pathname === '/checkout') return json(await createCheckout(req, env));
      if (req.method === 'GET' && url.pathname === '/session') return json(await sessionStatus(url, env, ctx));
      if (req.method === 'POST' && url.pathname === '/fortryd') return json(await fortryd(req, env));
      if (req.method === 'POST' && url.pathname === '/stripe') {
        const h = await req.json().catch(() => ({})), id = h.data && h.data.object && h.data.object.id;
        if (!/^checkout\.session\.(completed|async_payment_succeeded)$/.test(h.type || '') || !id) return json({ ok: true });
        try { return json({ ok: true, mail: await ordremail(env, id) }); } catch (err) { console.log('Ordremail', err.message); return json({ error: 'Prøv igen' }, 500); } // Stripe prøver selv igen
      }
      return json({ ok: true, service: 'QALAM checkout', mails: !!env.RESEND_API_KEY });
    } catch (e) { return json({ error: e.message || 'Der skete en fejl.' }, 400); }
  },
};
