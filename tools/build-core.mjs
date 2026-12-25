// QALAM build – runs both in Node (tools/seo.mjs) and in the browser (admin/).
// Input: index.html (template), data/products.json, which share images exist. Output: { path: text } for every generated file.
// Pure string work: no file system, no network, no secrets.

const esc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const x = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// JSON that is safe inside <script>
const js = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16));

export const imgPath = (k, small) => { const m = String(k).match(/^(.*)\.(jpe?g|png|webp)$/i);
  return m ? `img/p/${m[1]}${small ? '-s' : ''}.${m[2]}` : `img/p/${k}${small ? '-s' : ''}.webp`; };

export function validate(data) {
  const errs = [], ids = new Set();
  for (const p of data.products || []) {
    const n = p.name || p.id || '?';
    if (!/^[a-z0-9]+$/.test(p.id || '')) errs.push(`${n}: id må kun have små bogstaver a-z og tal (fx "dorskilt").`);
    if (ids.has(p.id)) errs.push(`${n}: id "${p.id}" findes allerede.`); ids.add(p.id);
    if (!p.name) errs.push(`${p.id}: mangler navn.`);
    if (!p.imgs || !p.imgs.length) errs.push(`${n}: mangler mindst ét billede.`);
    if (!p.sizes && !(p.price > 0)) errs.push(`${n}: mangler pris.`);
    for (const s of p.sizes || []) if (!s.id || !s.label || !(s.price > 0)) errs.push(`${n}: en variant mangler navn eller pris.`);
    for (const c of p.colors || []) if (!c.id || !c.label) errs.push(`${n}: en farve mangler navn.`);
  }
  return errs;
}

export function build({ html, data, ogKeys = [], today = new Date().toISOString().slice(0, 10) }) {
  const errs = validate(data); if (errs.length) throw new Error(errs.join('\n'));
  const P = data.products.filter(p => !p.hidden);
  const COMING = data.coming || [];
  if (!/\/\*DATA\*\/[\s\S]*?\/\*\/DATA\*\//.test(html)) throw new Error('index.html mangler /*DATA*/ … /*/DATA*/');
  html = html.replace(/\/\*DATA\*\/[\s\S]*?\/\*\/DATA\*\//, () => `/*DATA*/const P = ${js(P)};\nconst COMING = ${js(COMING)};/*/DATA*/`);
  const SITE = html.match(/const SITE_URL = '([^']+)'/)[1].replace(/\/?$/, '/');
  const FREE = +html.match(/const FREE = (\d+)/)[1];
  const SHIP = +html.match(/SHIP_PS = (\d+)/)[1];
  if (!html.includes('<!--seo-->') || !html.includes('<!--/seo-->')) throw new Error('index.html mangler <!--seo--> ... <!--/seo-->');
  const out = { 'index.html': html };

  function page({ file, boot, title, desc, img, ld, depth, alt, type, preload }) {
    const url = SITE + file;
    const head = `<!--seo-->
${depth ? '<base href="../">\n' : ''}<script>window.QALAM_BOOT = ${JSON.stringify(boot)};</script>
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">
<meta property="og:site_name" content="QALAM">
<meta property="og:locale" content="da_DK">
<meta property="og:type" content="${type || 'website'}">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${img}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(alt || title)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${img}">
${preload ? `<link rel="preload" as="image" href="${preload}" fetchpriority="high">\n` : ''}${ld ? [].concat(ld).map(v => `<script type="application/ld+json">${js(v)}</script>\n`).join('') : ''}<!--/seo-->`;
    out[file] = html.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, () => head);
    return url;
  }
  const redirect = (file, to) => { out[file] = `<!DOCTYPE html><html lang="da"><head><meta charset="utf-8"><title>QALAM</title><meta name="robots" content="noindex"><link rel="canonical" href="${to}"><meta http-equiv="refresh" content="0; url=${to}"><script>location.replace(${JSON.stringify(to)})</script></head><body><a href="${to}">Gå til QALAM</a></body></html>\n`; };

  const og = key => ogKeys.includes(key) ? `${SITE}img/og/${key}.jpg` : `${SITE}img/og/forside.jpg`;
  const pics = p => p.imgs.map(k => SITE + imgPath(k));
  const ORG = { '@type': 'Organization', name: 'QALAM', url: SITE };
  const shipping = price => ({ '@type': 'OfferShippingDetails',
    shippingRate: { '@type': 'MonetaryAmount', value: String(price >= FREE ? 0 : SHIP), currency: 'DKK' },
    shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'DK' },
    deliveryTime: { '@type': 'ShippingDeliveryTime',
      handlingTime: { '@type': 'QuantitativeValue', minValue: 3, maxValue: 5, unitCode: 'DAY' },
      transitTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 3, unitCode: 'DAY' } } });
  const RETURNS = { '@type': 'MerchantReturnPolicy', applicableCountry: 'DK', returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow', merchantReturnDays: 14,
    returnMethod: 'https://schema.org/ReturnByMail', returnFees: 'https://schema.org/ReturnShippingFees', merchantReturnLink: SITE + 'levering-og-faq.html' };
  const offer = (price, url) => ({ '@type': 'Offer', price: String(price), priceCurrency: 'DKK', availability: 'https://schema.org/InStock',
    itemCondition: 'https://schema.org/NewCondition', url, seller: ORG, shippingDetails: shipping(price), hasMerchantReturnPolicy: RETURNS });
  const from = p => p.sizes ? Math.min(...p.sizes.map(s => s.price)) : p.price;

  const urls = [SITE], feed = [];
  for (const p of P) {
    const file = `p/${p.id}.html`, url = SITE + file, name = `${p.name} – ${p.type || ''}`.replace(/ – $/, ''), images = pics(p);
    let desc = `${p.lead || ''} ${p.sizes ? 'Fra ' + from(p) : p.price} kr. Gratis pakkeshop fra ${FREE} kr.`.trim();
    if (desc.length > 158) desc = `${p.name} i sort og guld. ${p.sizes ? 'Fra ' + from(p) : p.price} kr. Kontrolleret i hånden. Gratis pakkeshop fra ${FREE} kr.`.slice(0, 158);
    const full = `${p.lead || ''} ${p.details || ''}`.trim();
    let ld;
    if (p.sizes) {
      ld = { '@context': 'https://schema.org', '@type': 'ProductGroup', name: `${p.name} ${p.ar || ''}`.trim(), description: full, image: images,
        brand: { '@type': 'Brand', name: 'QALAM' }, productGroupID: p.id, variesBy: ['https://schema.org/size'], url,
        hasVariant: p.sizes.map(s => ({ '@type': 'Product', name: `${p.name} – ${s.label}`, sku: `${p.id}-${s.id}`, size: s.label, image: images[0], offers: offer(s.price, url+"?variant="+encodeURIComponent(s.id)) })) };
    } else {
      ld = { '@context': 'https://schema.org', '@type': 'Product', name: `${p.name} ${p.ar || ''}`.trim(), description: full, image: images,
        brand: { '@type': 'Brand', name: 'QALAM' }, sku: p.id, offers: offer(p.price, url) };
    }
    const crumbs = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'QALAM', item: SITE }, { '@type': 'ListItem', position: 2, name: p.name, item: url }] };
    urls.push(page({ file, depth: 1, boot: `/p/${p.id}`, img: og(p.id), alt: name, type: 'product', preload: p.pick ? '' : imgPath(p.imgs[0]), title: `${p.seo || name} | QALAM`, desc, ld: [ld, crumbs] }));
    const variants = p.sizes ? p.sizes.map(s => ({ id: `${p.id}-${s.id}`, title: `${p.name} – ${s.label}`, price: s.price, size: s.label, group: p.id }))
      : [{ id: p.id, title: name, price: p.price }];
    for (const v of variants) feed.push({ ...v, desc: full, link: v.group ? url+"?variant="+encodeURIComponent(v.id.slice(p.id.length+1)) : url, images });
  }
  urls.push(page({ file: 'levering-og-faq.html', depth: 0, boot: '/info', img: og('forside'),
    title: 'Levering, retur og spørgsmål | QALAM', desc: `Fragt, leveringstid, Ramadan-frist, 14 dages returret og svar på de mest stillede spørgsmål. Gratis pakkeshop fra ${FREE} kr.`, ld: null }));

  // hidden products and old addresses → forsiden / nyt sted
  for (const p of data.products.filter(p => p.hidden)) redirect(`p/${p.id}.html`, SITE);
  const OLD = { bayt: 'p/hyldeskilt.html', mubarak: 'p/lanterne.html', tabaq: '', eidiyya: '', gaveaeske: '', usra: '' };
  for (const [id, to] of Object.entries(OLD)) if (!P.some(p => p.id === id)) redirect(`p/${id}.html`, SITE + to);
  for (const c of ['hjem', 'ramadan', 'born']) redirect(`c/${c}.html`, SITE);

  out['sitemap.xml'] = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url><loc>${u}</loc><lastmod>${today}</lastmod></url>`).join('\n')}
</urlset>
`;
  out['robots.txt'] = `User-agent: *\nAllow: /\nDisallow: /admin/\n\nSitemap: ${SITE}sitemap.xml\n`;
  out['products.xml'] = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
<title>QALAM</title>
<link>${SITE}</link>
<description>Arabisk kalligrafi og Ramadan-pynt i sort og guld</description>
${feed.map(f => `<item>
  <g:id>${f.id}</g:id>
  <g:title>${x(f.title)}</g:title>
  <g:description>${x(f.desc)}</g:description>
  <g:link>${f.link}</g:link>
  <g:image_link>${f.images[0]}</g:image_link>
${f.images.slice(1, 10).map(i => `  <g:additional_image_link>${i}</g:additional_image_link>`).join('\n')}
  <g:availability>in_stock</g:availability>
  <g:condition>new</g:condition>
  <g:price>${f.price}.00 DKK</g:price>
  <g:brand>QALAM</g:brand>
  <g:identifier_exists>no</g:identifier_exists>
  <g:google_product_category>Home &amp; Garden &gt; Decor</g:google_product_category>
${f.group ? `  <g:item_group_id>${f.group}</g:item_group_id>\n  <g:size>${x(f.size)}</g:size>\n` : ''}  <g:shipping><g:country>DK</g:country><g:service>PostNord pakkeshop</g:service><g:price>${f.price >= FREE ? 0 : SHIP}.00 DKK</g:price></g:shipping>
</item>`).join('\n')}
</channel>
</rss>
`;
  return { files: out, pages: urls.length, feed: feed.length };
}
