// QALAM – Stripe Checkout via Cloudflare Workers
//
// The shop on GitHub Pages sends the cart here. This worker looks up the real prices (never trusts prices
// from the browser), adds shipping, and creates a Stripe Checkout Session. The customer is then sent to
// Stripe's own payment page (MobilePay, card, Apple Pay, Google Pay – whatever is enabled in the Stripe dashboard).
//
// Secret: STRIPE_SECRET_KEY (set it in the Cloudflare dashboard: Worker → Settings → Variables and Secrets → Add → type "Secret").
// Optional variable: SITE_URL (default https://qalam.dk).
//
// Endpoints
//   POST /checkout          body: { items:[...], checkout:{...} }   → { url }
//   GET  /session?id=cs_... → { paid, order, email, total }

// ---- Produkter og priser hentes fra hjemmesiden (data/products.json) – samme fil, som admin-siden retter.
// Workeren stoler aldrig på priser fra browseren. Fragt står her:
const FREE = 349, SHIP_PS = 45, SHIP_HOME = 59, HOME_UPGRADE = 15;
const MIN_PRICE = 10; // sikkerhedsnet: varer under 10 kr afvises (beskytter mod en fejl eller et hack i produktfilen)
// Testvare til 5 kr uden fragt. Kan kun bestilles via qalam.dk/#/test. Slet alt med "testvare" her og i index.html for at fjerne den igen.
const TESTVARE = { id: 'testvare', name: 'Testvare', type: 'Kun til test af betaling. Der bliver ikke sendt noget.', price: 5 };
// Sådan ser Stripes betalingsside ud: QALAMs navn, logo og farver
const BRAND = { display_name: 'QALAM', background_color: '#F7F4EE', button_color: '#1F4A3D', border_style: 'rounded', font_family: 'inter',
  icon: { type: 'url', url: 'https://qalam.dk/icons/icon-512.png' } };
const SUBJECTS = { quran: 'Quran', tafsir: 'Tafsir', hadith: 'Hadith', aqidah: 'Aqidah', fiqh: 'Fiqh', seerah: 'Seerah', tazkiyah: 'Tazkiyah', adab: 'Adab', tarikh: 'Tarikh' };
const ALLOWED_ORIGINS = ['https://qalam.dk', 'https://www.qalam.dk', 'https://sinan-polat.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765'];

let CATALOG = null, CATALOG_AT = 0;
async function catalog(env) {
  if (CATALOG && Date.now() - CATALOG_AT < 60_000) return CATALOG;
  const site = (env.SITE_URL || 'https://qalam.dk').replace(/\/$/, '');
  const res = await fetch(`${site}/data/products.json`, { cf: { cacheTtl: 60 } });
  if (!res.ok) { if (CATALOG) return CATALOG; throw new Error('Butikken kan ikke hente priserne lige nu. Prøv igen om lidt.'); }
  const data = await res.json();
  CATALOG = Object.fromEntries((data.products || []).filter(p => !p.hidden).map(p => [p.id, p])); CATALOG.testvare = TESTVARE; CATALOG_AT = Date.now();
  return CATALOG;
}

const clean = (s, n = 40) => String(s ?? '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);
const sizeOf = (p, it) => (p.sizes || []).find(s => s.id === it.size);
const price = (P, it) => { const p = P[it.id]; return p.sizes ? sizeOf(p, it).price : p.price; };
const title = (P, it) => { const p = P[it.id]; if (it.id === 'testvare') return p.name; return p.sizes ? `${p.name} – ${sizeOf(p, it).label}` : `${p.name}${p.type ? ' – ' + p.type : ''}`; };
function describe(P, it) {
  const p = P[it.id], parts = [];
  if (it.subjects) parts.push('Emner: ' + it.subjects.map(k => SUBJECTS[k]).join(', '));
  if (it.color) parts.push('Farve: ' + p.colors.find(c => c.id === it.color).label);
  const s = p.sizes && sizeOf(p, it); if (s && s.meta) parts.push(s.meta);
  return parts.join(' · ') || p.type || p.name;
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
    if (!(price(P, it) >= MIN_PRICE) && it.id !== 'testvare') throw new Error('Prisen på en vare ser forkert ud. Skriv til os.');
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
  const test = items.every(it => it.id === 'testvare');
  const free = goods >= FREE, home = c.ship === 'home';
  const ship = test ? 0 : home ? (free ? HOME_UPGRADE : SHIP_HOME) : (free ? 0 : SHIP_PS);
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

  const metadata = { ordre: order, levering: test ? 'TEST – skal ikke sendes' : home ? 'Til døren' : 'Pakkeshop', telefon: phone, besked: clean(c.note, 480) };
  items.forEach((it, i) => { metadata[`vare_${i + 1}`] = `${it.qty} × ${title(P, it)}: ${describe(P, it)}`.slice(0, 480); });

  const params = {
    mode: 'payment', locale: 'da', client_reference_id: order,
    customer_email: /^\S+@\S+\.\S+$/.test(email) ? email : undefined,
    line_items, metadata,
    // altid i kroner – uden dette viser Stripe udenlandsk valuta til kunder på udenlandsk net
    adaptive_pricing: { enabled: 'false' },
    // receipt_email: kunden får altid en kvittering på mail, uanset indstillingen i Stripe
    payment_intent_data: { description: `QALAM ordre ${order}`, metadata, receipt_email: /^\S+@\S+\.\S+$/.test(email) ? email : undefined,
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

async function sessionStatus(url, env) {
  const id = url.searchParams.get('id') || '';
  if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new Error('Ugyldigt id.');
  const s = await stripe(env, 'GET', 'checkout/sessions/' + id);
  return { paid: s.payment_status === 'paid', order: s.client_reference_id, email: s.customer_details?.email || s.customer_email, total: (s.amount_total || 0) / 100 };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    try {
      if (!env.STRIPE_SECRET_KEY) return json({ error: 'Stripe-nøglen mangler på serveren.' }, 500);
      if (req.method === 'POST' && url.pathname === '/checkout') return json(await createCheckout(req, env));
      if (req.method === 'GET' && url.pathname === '/session') return json(await sessionStatus(url, env));
      return json({ ok: true, service: 'QALAM checkout' });
    } catch (e) { return json({ error: e.message || 'Der skete en fejl.' }, 400); }
  },
};
