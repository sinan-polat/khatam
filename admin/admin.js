// QALAM admin – app til at rette butikken fra telefonen.
// Sikkerhed: ingen hemmeligheder i koden. GitHub-nøglen ligger kun krypteret i din browser og bruges kun mod api.github.com.
import { build, validate, imgPath } from '../tools/build-core.mjs';

/* ================= helpers ================= */
const $ = (s, el = document) => el.querySelector(s), $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slug = s => String(s || '').toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa')
  .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '').slice(0, 30);
const kr = n => (n === '' || n == null || isNaN(n)) ? '–' : `${(+n).toLocaleString('da-DK')} kr`;
const ICON = { plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>', cam: '<svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>' };
const KNOWN = ['id', 'name', 'ar', 'type', 'section', 'price', 'compare', 'tag', 'seo', 'lead', 'details', 'hidden', 'imgs', 'sizes', 'colors', 'optLabel', 'defSize'];
const STORE = 'qalam_admin_v1';
const DEADLINE = new Date('2027-01-25T23:59:59+01:00'), RAMADAN = new Date('2027-02-08T00:00:00+01:00'), EID = new Date('2027-03-09T00:00:00+01:00');
const FREE = 349;

/* ================= state ================= */
let cfg = null, base = null, data = null, orig = '';
const pending = new Map();   // filsti -> Blob (nye billeder)
const previews = new Map();  // billednøgle -> objectURL
let tab = 'products', editing = null, reorder = false, salesPick = null, salesCh = 'ig', variantN = 0;

/* ================= GitHub ================= */
async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${cfg.repo}${path}`, { ...opts,
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (!res.ok) {
    let m = ''; try { m = (await res.json()).message; } catch (e) {}
    if (res.status === 401) throw new Error('Din GitHub-nøgle virker ikke længere (udløbet?). Lav en ny og log ind igen.');
    if (res.status === 403 || res.status === 404) throw new Error(`GitHub sagde nej (${res.status}). Tjek at nøglen har "Contents: Read and write". ${m}`);
    if (res.status === 409 || res.status === 422) throw new Error('Butikken blev ændret samtidig et andet sted. Prøv at udgive igen.');
    throw new Error(`GitHub-fejl ${res.status}. ${m}`);
  }
  return opts.raw ? res.text() : res.json();
}
const post = (path, body, method = 'POST') => gh(path, { method, body: JSON.stringify(body) });
async function head() {
  const ref = await gh(`/git/ref/heads/${cfg.branch}`);
  const commit = await gh(`/git/commits/${ref.object.sha}`);
  const tree = await gh(`/git/trees/${commit.tree.sha}?recursive=1`);
  const shas = new Map(tree.tree.filter(t => t.type === 'blob').map(t => [t.path, t.sha]));
  return { commit: ref.object.sha, tree: commit.tree.sha, shas, dataSha: shas.get('data/products.json') };
}
const raw = (path, ref) => gh(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, { raw: true });
async function gitSha(bytes) { // samme fingeraftryk som git bruger – så vi kun sender filer, der faktisk er ændret
  const h = new TextEncoder().encode(`blob ${bytes.length}\0`), all = new Uint8Array(h.length + bytes.length); all.set(h); all.set(bytes, h.length);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-1', all))].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ================= login (krypteret nøgle) ================= */
const enc = new TextEncoder(), dec = new TextDecoder();
const u8 = b => { const a = new Uint8Array(b); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };
const b8 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function keyFrom(pass, salt) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function lockAway(pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFrom(pass, salt), enc.encode(JSON.stringify(cfg)));
  try { localStorage.setItem(STORE, JSON.stringify({ v: 1, salt: u8(salt), iv: u8(iv), ct: u8(ct) })); } catch (e) {}
}
async function unlock(pass) {
  const s = JSON.parse(localStorage.getItem(STORE));
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b8(s.iv) }, await keyFrom(pass, b8(s.salt)), b8(s.ct))));
}
const stored = () => { try { const s = JSON.parse(localStorage.getItem(STORE) || 'null'); return s && s.v === 1 && s.ct ? s : null; } catch (e) { return null; } };
function forget() { try { localStorage.removeItem(STORE); } catch (e) {} }

/* ================= kladde (overlever genindlæsning) ================= */
const idb = () => new Promise((ok, bad) => { const r = indexedDB.open('qalam_admin', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
async function kv(mode, fn) { const db = await idb(); return new Promise((ok, bad) => { const t = db.transaction('kv', mode), s = t.objectStore('kv'); const r = fn(s); t.oncomplete = () => ok(r && r.result); t.onerror = () => bad(t.error); }); }
let draftT;
function saveDraft() { clearTimeout(draftT); draftT = setTimeout(async () => {
  try { if (!isDirty()) { await kv('readwrite', s => s.delete('draft')); return; }
    await kv('readwrite', s => s.put({ dataSha: base.dataSha, data: JSON.parse(JSON.stringify(data)), files: [...pending.entries()] }, 'draft')); } catch (e) {} }, 400); }
async function loadDraft() { try { return await kv('readonly', s => s.get('draft')); } catch (e) { return null; } }
async function dropDraft() { try { await kv('readwrite', s => s.delete('draft')); } catch (e) {} }

/* ================= start ================= */
function screen(id) { $$('main>section').forEach(s => s.hidden = s.id !== id); }
async function start() {
  screen('loading'); $('#loginErr').textContent = '';
  try {
    const r = await fetch(`https://api.github.com/repos/${cfg.repo}`, { headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json' } });
    if (r.status === 401) throw new Error('Nøglen virker ikke (udløbet eller forkert).');
    if (!r.ok) throw new Error(`Kan ikke finde ${cfg.repo} med denne nøgle.`);
    const info = await r.json();
    if (!info.permissions?.push) throw new Error('Nøglen må kun læse. Giv den "Contents: Read and write".');
    cfg.branch = cfg.branch || info.default_branch || 'main';
    await reload(true);
    $('#tabs').hidden = false; go('products');
  } catch (e) { $('#loginErr').textContent = e.message; screen('login'); }
}
async function reload(useDraft) {
  base = await head();
  data = JSON.parse(await raw('data/products.json', base.commit)); data.products ||= []; data.coming ||= [];
  orig = JSON.stringify(data); pending.clear(); editing = null;
  if (useDraft) { const d = await loadDraft();
    if (d && d.dataSha === base.dataSha) { data = d.data; for (const [p, b] of d.files || []) pending.set(p, b);
      for (const p of data.products) for (const k of p.imgs || []) { const f = pending.get(imgPath(k, true)); if (f) previews.set(k, URL.createObjectURL(f)); }
      if (isDirty()) setTimeout(() => toast('Dine ændringer, som ikke er udgivet, er gendannet'), 300); }
    else if (d) await dropDraft(); }
  dirty();
}

/* ================= navigation ================= */
function go(t, opts = {}) {
  tab = t; editing = null; reorder = opts.reorder || false;
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  $('#backBtn').hidden = true;
  $('#title').textContent = { products: 'Produkter', sales: 'Salg', coming: 'Kommer snart', more: 'Mere' }[t];
  screen('s-' + t); ({ products: renderProducts, sales: renderSales, coming: renderComing, more: renderMore })[t]();
  scrollTo(0, 0);
}
function openEdit(i) {
  editing = i; screen('s-edit'); $('#backBtn').hidden = false; $('#backTxt').textContent = 'Produkter';
  renderEdit(); scrollTo(0, 0);
}

/* ================= produkter ================= */
const liveIds = () => JSON.parse(orig).products.map(p => p.id);
const thumb = (k, small = true) => previews.get(k) || `../${imgPath(k, small)}`;
const fromPrice = p => p.sizes?.length ? Math.min(...p.sizes.map(s => +s.price || 0)) : p.price;
const scoreColor = s => s >= 80 ? 'var(--ok)' : s >= 55 ? '#A07A1E' : 'var(--err)';
function renderProducts() {
  const live = liveIds();
  $('#s-products').innerHTML = `<div class="toolbar"><span class="muted">${data.products.length} produkter</span>
      <button id="orderBtn">${reorder ? 'Færdig' : 'Ændr rækkefølge'}</button></div>
    <div class="grid ${reorder ? 'order' : ''}">
      ${reorder ? '' : `<button class="tile new-tile" id="newProd">${ICON.plus}Nyt produkt</button>`}
      ${data.products.map((p, i) => { const sc = health(p).score; return `<div class="tile ${p.hidden ? 'off' : ''}" data-open="${i}" role="button" tabindex="0">
        <img src="${esc(p.imgs?.[0] ? thumb(p.imgs[0]) : '')}" alt="" loading="lazy">
        ${p.hidden ? '<span class="flag">Skjult</span>' : live.includes(p.id) ? '' : '<span class="flag new">Ny</span>'}
        ${reorder ? '' : `<span class="sc" style="color:${scoreColor(sc)}">${sc}%</span>`}
        <div class="t"><b>${esc(p.name || 'Uden navn')}</b><small>${p.sizes?.length ? 'Fra ' : ''}${kr(fromPrice(p))}</small></div>
        ${reorder ? `<div class="mvr"><button data-mv="${i}" data-d="-1" aria-label="Flyt frem">←</button><button data-mv="${i}" data-d="1" aria-label="Flyt tilbage">→</button></div>` : ''}
      </div>`; }).join('')}
    </div>
    ${reorder ? '<p class="muted" style="margin:14px 4px">Brug pilene. Rækkefølgen er den samme som i butikken.</p>' : '<p class="muted" style="margin:14px 4px">Procenten viser, hvor salgsklart produktet er. Tryk på et produkt for at rette det og se tips.</p>'}`;
}

/* ================= redigér ================= */
const TAGS = ['Nyhed', 'Bestseller', 'Ramadan', 'Gaveidé', 'Få tilbage'];
const OPTS = ['Størrelse', 'Design', 'Antal', 'Sæt'];
function renderEdit() {
  const p = data.products[editing], live = liveIds().includes(p.id);
  const extra = Object.fromEntries(Object.entries(p).filter(([k]) => !KNOWN.includes(k)));
  const sizes = p.sizes || [], colors = p.colors || [], h = health(p);
  $('#s-edit').innerHTML = `
    <div class="photos">${(p.imgs || []).map((k, i) => `<div class="ph"><img src="${esc(thumb(k, false))}" alt="">${i ? '' : '<span class="cover">Forsidebillede</span>'}
      <button class="more" data-photo="${i}" aria-label="Valg for billede">⋯</button></div>`).join('')}
      <button class="ph addph" id="addPhoto"><span>${ICON.cam}Tilføj foto</span></button></div>
    <div class="prev" id="prev"></div>
    <div class="group"><label class="switch-row"><span>Vis i butikken<small>Slå fra for at skjule produktet</small></span><input type="checkbox" data-f="visible" ${p.hidden ? '' : 'checked'}><i></i></label></div>

    <p class="h">Navn og pris</p>
    <div class="group">
      <label class="field"><span>Navn</span><input data-f="name" value="${esc(p.name)}" placeholder="Fx Dørskilt Eid"></label>
      <label class="field"><span>Kort undertitel</span><input data-f="type" value="${esc(p.type)}" placeholder="Fx Sæt med 4 skilte"></label>
      ${sizes.length ? `<div class="field"><span>Pris</span><span class="muted">Styres af valgmulighederne længere nede</span></div>` : `
      <label class="field"><span>Pris</span><div class="money"><input data-f="price" type="number" inputmode="numeric" min="1" value="${esc(p.price)}" placeholder="0"><em>kr</em></div></label>
      <label class="switch-row"><span>På tilbud<small>Viser en overstreget førpris og "Spar …"</small></span><input type="checkbox" id="saleSw" ${p.compare ? 'checked' : ''}><i></i></label>
      ${p.compare ? `<label class="field"><span>Førpris</span><div class="money"><input data-f="compare" type="number" inputmode="numeric" value="${esc(p.compare)}"><em>kr</em></div></label>` : ''}`}
    </div>

    <p class="h">Hvor på forsiden</p>
    <div class="group"><div class="seg" id="secSeg"><button data-sec="ramadan" class="${p.section === 'ramadan' ? 'on' : ''}">🌙 Klar til Ramadan</button><button data-sec="hjem" class="${p.section !== 'ramadan' ? 'on' : ''}">🏠 Til hjemmet</button></div></div>

    <p class="h">Beskrivelse</p>
    <div class="group">
      <label class="field"><span>Kort tekst <b class="count" id="leadN"></b></span><textarea data-f="lead" rows="3" placeholder="Hvad er det, og hvem er det til? 2–3 sætninger.">${esc(p.lead)}</textarea></label>
      <label class="field"><span>Detaljer</span><textarea data-f="details" rows="3" placeholder="Mål, materiale og hvad der følger med">${esc(p.details)}</textarea><span class="tip">Skriv målene – fx "18 × 18 cm". Det spørger kunder oftest om.</span></label>
    </div>

    <p class="h">Valgmuligheder ${sizes.length ? '' : '(valgfrit)'}</p>
    <div class="group">
      ${sizes.length ? `<label class="field"><span>Hvad vælger kunden?</span><input data-f="optLabel" value="${esc(p.optLabel || 'Størrelse')}"></label>
        <div class="chips">${OPTS.map(o => `<button class="chip ${p.optLabel === o ? 'on' : ''}" data-optl="${o}">${o}</button>`).join('')}</div>` : ''}
      ${sizes.map((s, i) => `<div class="row vrow"><input class="vl" data-s="${i}" data-k="label" value="${esc(s.label)}" placeholder="Fx Stor"><div class="money vp"><input data-s="${i}" data-k="price" type="number" inputmode="numeric" value="${esc(s.price)}" placeholder="Pris"><em>kr</em></div><button class="x" data-sdel="${i}" aria-label="Fjern">✕</button></div>`).join('')}
      <button class="row add" id="addSize">${ICON.plus}<span class="grow">Tilføj valgmulighed</span></button>
      ${sizes.length > 1 ? `<label class="field"><span>Valgt fra start</span><select data-f="defSize">${sizes.map(s => `<option value="${esc(s.id)}" ${p.defSize === s.id ? 'selected' : ''}>${esc(s.label || '–')}</option>`).join('')}</select></label>` : ''}
    </div>
    ${sizes.length ? '' : '<p class="muted" style="margin:-6px 6px 10px">Fx størrelser, designs eller "1 stk / 4 stk" med hver sin pris.</p>'}

    <p class="h">Farver (valgfrit)</p>
    <div class="group">
      ${colors.map((c, i) => `<div class="row vrow"><input class="vl" data-col="${i}" value="${esc(c.label)}" placeholder="Fx Sort med guld"><button class="x" data-coldel="${i}" aria-label="Fjern">✕</button></div>`).join('')}
      <button class="row add" id="addColor">${ICON.plus}<span class="grow">Tilføj farve</span></button>
    </div>

    <p class="h">Ekstra (valgfrit)</p>
    <div class="group">
      <label class="field"><span>Mærkat på billedet</span><input data-f="tag" value="${esc(p.tag)}" placeholder="Fx Nyhed"></label>
      <div class="chips">${TAGS.map(t => `<button class="chip ${p.tag === t ? 'on' : ''}" data-tag="${t}">${t}</button>`).join('')}</div>
      <label class="field"><span>Arabisk navn</span><input data-f="ar" value="${esc(p.ar)}" dir="rtl" placeholder="Fx عيد مبارك"></label>
      <label class="field"><span>Titel på Google</span><input data-f="seo" value="${esc(p.seo)}" placeholder="${esc((p.name || '') + ' – ' + kr(fromPrice(p)))}"></label>
    </div>

    <p class="h">Salgstips</p>
    <div class="group">
      <div class="score"><div class="ring" style="--p:${h.score};--c:${scoreColor(h.score)}"><span>${h.score}%</span></div>
        <div><b>${h.score >= 80 ? 'Klar til at sælge' : h.score >= 55 ? 'Godt på vej' : 'Mangler et par ting'}</b><br><span class="muted">${h.todo.length ? 'Gør dette for at sælge mere:' : 'Alt er på plads 👏'}</span></div></div>
      <ul class="tips">${[...h.todo, ...h.done].map(t => `<li class="${t.ok ? 'done' : ''}">${esc(t.t)}<small>${esc(t.d)}</small></li>`).join('')}</ul>
      <button class="row add" id="mkPost">✍️ <span class="grow">Lav opslag og annoncer om produktet</span>${ICON.chev}</button>
    </div>

    ${Object.keys(extra).length ? `<details class="howto" style="margin:8px 6px 14px"><summary>Avanceret</summary><p class="muted">Særlige indstillinger (fx emnevalg på hyldeskilte). Ret kun, hvis du ved, hvad det gør.</p>
      <textarea id="extra" spellcheck="false" style="width:100%;min-height:90px;font:13px monospace;border:1px solid var(--line);border-radius:10px;padding:8px;margin-top:6px">${esc(JSON.stringify(extra, null, 1))}</textarea><p class="err" id="extraErr"></p></details>` : ''}

    <div class="group">
      ${live ? `<a class="row" href="../p/${esc(p.id)}.html" target="_blank" rel="noopener"><span class="grow">Se produktet i butikken</span>${ICON.chev}</a>` : ''}
      <button class="row danger" id="delProd">Slet produkt</button>
    </div>`;
  renderPrev(); leadCount();
}
function renderPrev() {
  const p = data.products[editing], el = $('#prev'); if (!el) return;
  el.innerHTML = `<img src="${esc(p.imgs?.[0] ? thumb(p.imgs[0]) : '')}" alt=""><div style="flex:1;min-width:0"><span class="lbl">Sådan ser kunden det</span>
    <b>${esc(p.name || 'Navn')}${p.ar ? ` <span style="color:var(--gold)">${esc(p.ar)}</span>` : ''}</b><small>${esc(p.type || '')}</small><br>
    <b>${p.sizes?.length ? 'Fra ' : ''}${kr(fromPrice(p))}</b>${p.compare ? ` <s class="muted">${kr(p.compare)}</s>` : ''}${p.tag ? ` · <span class="muted">${esc(p.tag)}</span>` : ''}</div>`;
  $('#title').textContent = p.name || 'Nyt produkt';
}
function leadCount() { const p = data.products[editing], n = (p.lead || '').length, el = $('#leadN'); if (el) { el.textContent = `${n} tegn`; el.style.color = n < 60 ? 'var(--err)' : n > 260 ? '#A07A1E' : 'var(--ok)'; } }

/* ================= sundhed / tips ================= */
function health(p) {
  const checks = [
    [(p.imgs || []).length >= 3, 'Mindst 3 billeder', 'Vis produktet tæt på, i brug og i et hjem. Flere billeder giver flere køb.'],
    [(p.lead || '').length >= 80, 'En beskrivelse på 2–3 sætninger', 'Fortæl hvad det er, hvem det er til, og hvornår man bruger det.'],
    [/\d\s?(mm|cm)\b/i.test(p.details || ''), 'Mål i detaljerne', 'Skriv højde og bredde i cm. Kunder tøver, hvis de er i tvivl om størrelsen.'],
    [!!p.tag, 'Et mærkat som "Nyhed" eller "Bestseller"', 'Et lille mærkat på billedet fanger øjet på forsiden.'],
    [!!(p.sizes?.length || p.compare), 'Sætpris eller valgmuligheder', 'Fx "1 stk / 4 stk" eller "alle 3 for …". Kunder lægger mere i kurven, når et sæt er billigere.'],
    [!!p.seo, 'Titel til Google', 'Skriv det, folk søger på, fx "Ramadan pynt til døren – 299 kr".'],
    [!p.hidden, 'Synlig i butikken', 'Produktet er skjult lige nu.'],
  ];
  if (p.section === 'ramadan') checks.push([/januar|25\./i.test((p.lead || '') + (p.details || '')), 'Nævn fristen 25. januar', 'Skriv "Bestil senest 25. januar, så når det frem før Ramadan".']);
  const todo = [], done = [];
  for (const [ok, t, d] of checks) (ok ? done : todo).push({ ok, t, d });
  return { score: Math.round(done.length / checks.length * 100), todo, done };
}

/* ================= salg ================= */
const dayMs = 864e5, days = d => Math.ceil((d - Date.now()) / dayMs);
const fmtD = d => d.toLocaleDateString('da-DK', { day: 'numeric', month: 'short' });
function plan() {
  const at = (m, d, yr = 2027) => new Date(yr, m - 1, d);
  return [
    [at(11, 30, 2026), 'Vis de nye produkter', 'Ét Instagram-opslag om dagen i en uge – ét produkt ad gangen.'],
    [at(12, 8, 2026), 'Bag kulisserne', 'Reel: printeren i gang og guldet, der kommer frem. Folk elsker at se, hvordan det laves.'],
    [at(12, 15, 2026), 'Gaveidé-opslag', 'Bogmærker og Qibla-markør som små gaver til venner og familie.'],
    [at(1, 2), 'Start annoncer', 'Instagram- og Google-annoncer for Ramadan-kasserne. Start med 50–75 kr om dagen.'],
    [at(1, 10), 'To uger til fristen', 'Story med nedtælling (countdown-sticker) til 25. januar.'],
    [at(1, 20), 'Sidste chance', 'Opslag og story: "5 dage til sidste bestilling før Ramadan".'],
    [DEADLINE, 'Sidste bestilling før Ramadan', 'Herefter: "Bestil nu – leveres i Ramadan".'],
    [RAMADAN, 'Ramadan begynder (ca.)', 'Ramadan Mubarak-opslag. Del billeder fra kunder (spørg om lov).'],
    [at(2, 22), 'Eid-gaver', 'Skub Qibla-markør, bogmærker og hyldeskilte som Eid-gaver.'],
    [EID, 'Eid (ca.)', 'Eid Mubarak-opslag og tak til kunderne.'],
  ];
}
const HASH = { base: '#qalam #arabiskkalligrafi #islamiskindretning #muslimidanmark #dansklavet', ramadan: '#ramadan #ramadankareem #ramadan2027 #ramadanpynt #iftar', hjem: '#islamiskkunst #islamichomedecor #eidgave #muslimhome #bogreol' };
function texts(p, ch, v) {
  const price = `${p.sizes?.length ? 'Fra ' : ''}${kr(fromPrice(p))}`, url = `qalam.dk/p/${p.id}.html`, ram = p.section === 'ramadan';
  const dl = Date.now() < DEADLINE ? '⏳ Bestil senest 25. januar, så når det frem før Ramadan.' : '';
  const hooks = ram ? ['Ramadan er tættere på, end du tror 🌙', 'Gør hjemmet klar til Ramadan ✨', 'Den lille detalje, der gør Ramadan særlig 🤍']
                    : ['Lille ting – stor forskel ✨', 'Giv hjemmet et strejf af kalligrafi 🤍', 'Den perfekte lille gave 🎁'];
  const tags = `${HASH.base} ${ram ? HASH.ramadan : HASH.hjem}`, first = (p.details || '').split('.')[0];
  if (ch === 'ig') return [{ t: 'Instagram-opslag', x: [
    `${hooks[v % 3]}\n\n${p.name}${p.ar ? ' · ' + p.ar : ''}\n${p.lead || ''}\n\n💛 ${price}\n🚚 Gratis fragt over ${FREE} kr · printet i Danmark\n${dl}\n👉 Link i bio · ${url}\n\n${tags}`,
    `${p.name} ${p.ar || ''} ✨\n\n${p.type || ''}${first ? '. ' + first + '.' : ''}\n\nHvem skal have en? Tag dem herunder 👇\n\n${price} · ${url}\n${dl}\n\n${tags}`,
    `Leder du efter ${ram ? 'Ramadan-pynt' : 'en gave'}, der holder i mange år? 🤍\n\n${p.name} – ${p.type || ''}\n✔️ Kontrolleret i hånden\n✔️ 14 dages returret\n✔️ Gratis fragt over ${FREE} kr\n\n${price} · link i bio\n\n${tags}`][v % 3].replace(/\n{3,}/g, '\n\n') }];
  if (ch === 'story') return [{ t: 'Idéer til stories og reels', x: [
    `🎥 Reel (7–10 sek.): Hold ${p.name} op foran kameraet, og drej den langsomt i lyset. Tekst: "${hooks[0]}". Brug rolig lyd.`,
    `📊 Story-afstemning: "${p.colors?.length > 1 ? p.colors.map(c => c.label).join(' eller ') + '?' : p.sizes?.length > 1 ? p.sizes.slice(0, 2).map(s => s.label).join(' eller ') + '?' : 'Hvor ville du sætte den?'}"`,
    `⏳ Story med nedtællings-sticker til 25. januar: "Sidste bestilling før Ramadan".`,
    `🧵 Reel "Fra printer til hjem": 3 klip – printeren, guldet der kommer frem, produktet på plads hjemme.`,
    `💬 Story: "Spørg mig om noget" – svar på spørgsmål om mål, levering og farver.`].join('\n\n') }];
  if (ch === 'ad') return [
    { t: 'Primær tekst', limit: 125, x: [`${hooks[v % 3]} ${p.name} i sort og guld – printet i Danmark. ${price}.`, `${p.name}: ${p.type || ''}. Gratis fragt over ${FREE} kr og 14 dages returret.`, `${ram ? 'Klar til Ramadan? ' : ''}${p.name} – ${price}. Kontrolleret i hånden før afsendelse.`][v % 3] },
    { t: 'Overskrift', limit: 40, x: [`${p.name} – ${price}`, ram ? 'Klar til Ramadan 2027' : 'Arabisk kalligrafi i guld', `Gratis fragt over ${FREE} kr`][v % 3] },
    { t: 'Knap, link og målgruppe', x: `Knap: Køb nu\nLink: https://${url}\nMålgruppe: Danmark, 20–55 år. Interesser: Ramadan, islam, indretning.\nBudget: start med 50 kr om dagen i 5 dage, og se hvilken tekst der virker bedst.` }];
  if (ch === 'google') {
    const H = [p.name, `${p.name} ${kr(fromPrice(p))}`, 'Printet i Danmark', `Gratis fragt over ${FREE} kr`, ram ? 'Klar til Ramadan 2027' : 'Arabisk kalligrafi i guld', 'Bestil før 25. januar', 'Kontrolleret i hånden', '14 dages returret', 'Sort og guld design', 'QALAM – qalam.dk'];
    const D = [`${p.name} i sort og guld. Printet efter bestilling i Danmark. ${price}.`, 'Kontrolleret i hånden og sendt inden for 3–5 hverdage. 14 dages returret.', `${ram ? 'Bestil senest 25. januar, så når det frem før Ramadan.' : 'Den perfekte gave med arabisk kalligrafi.'} Gratis fragt over ${FREE} kr.`, 'Betal med MobilePay, kort eller Apple Pay. Hurtig levering med PostNord.'];
    const K = [p.name.toLowerCase(), ...(ram ? ['ramadan pynt', 'ramadan dekoration', 'ramadan lanterne', 'iftar bord pynt', 'ramadan kareem skilt'] : ['islamisk gave', 'eid gave', 'arabisk kalligrafi', 'islamisk indretning']), ...(/qibla/i.test(p.name) ? ['qibla retning', 'qibla skilt'] : []), ...(/bogm/i.test(p.name) ? ['islamisk bogmærke', 'koran bogmærke'] : [])];
    return [{ t: 'Overskrifter (maks. 30 tegn)', limit: 30, list: H }, { t: 'Beskrivelser (maks. 90 tegn)', limit: 90, list: D }, { t: 'Søgeord', x: K.join(', ') }];
  }
  return [];
}
function bundles() {
  const P = data.products.filter(p => !p.hidden && fromPrice(p) > 0), out = [];
  for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
    const a = P[i], b = P[j], sum = fromPrice(a) + fromPrice(b);
    if (sum >= FREE && sum <= FREE + 60) out.push({ t: `${a.name} + ${b.name}`, d: `${kr(sum)} – lige over grænsen for gratis fragt. Opslag: "Køb begge, og få fri fragt".` });
    else if (sum < FREE && sum >= FREE - 50) out.push({ t: `${a.name} + ${b.name}`, d: `${kr(sum)} – kun ${kr(FREE - sum)} fra gratis fragt. Foreslå et bogmærke oveni.` });
  }
  return out.slice(0, 6);
}
function renderSales() {
  const vis = data.products.filter(p => !p.hidden);
  if (!salesPick || !vis.some(p => p.id === salesPick)) salesPick = vis[0]?.id;
  const p = data.products.find(x => x.id === salesPick), dd = days(DEADLINE), dr = days(RAMADAN), now = Date.now();
  const sorted = data.products.map((x, i) => ({ x, i, h: health(x) })).sort((a, b) => a.h.score - b.h.score);
  const pl = plan(), nowIdx = pl.findIndex(([d], i) => (pl[i + 1] ? pl[i + 1][0].getTime() : Infinity) > now), bl = bundles();
  $('#s-sales').innerHTML = `
    <div class="count-card"><div class="two">
      ${dd > 0 ? `<div><div class="n">${dd}</div><p>dage til sidste<br>bestilling (25. jan)</p></div>` : ''}
      ${dr > 0 ? `<div><div class="n">${dr}</div><p>dage til Ramadan<br>(ca. 8. februar)</p></div>` : '<div><p>Ramadan Mubarak 🌙</p></div>'}</div></div>

    <p class="h">Lav et opslag</p>
    <div class="ptabs">${vis.map(x => `<button class="chip ${x.id === salesPick ? 'on' : ''}" data-pick="${esc(x.id)}">${esc(x.name)}</button>`).join('')}</div>
    <div class="ptabs">${[['ig', '📸 Instagram-opslag'], ['story', '🎥 Stories og reels'], ['ad', '📣 Annonce på Instagram/Facebook'], ['google', '🔎 Google-annonce']].map(([k, l]) => `<button class="chip ${salesCh === k ? 'on' : ''}" data-ch="${k}">${l}</button>`).join('')}</div>
    <div class="group">${p ? texts(p, salesCh, variantN).map((b, bi) => b.list
      ? `<div class="gen"><div class="meta"><b>${esc(b.t)}</b></div>${b.list.map((l, li) => `<div class="meta" style="margin-top:6px;gap:8px"><pre style="flex:1;margin:0">${esc(l)}</pre><span class="${l.length > b.limit ? 'over' : ''}">${l.length}</span><button class="copy" data-copy="${bi}:${li}">Kopiér</button></div>`).join('')}</div>`
      : `<div class="gen"><div class="meta"><b>${esc(b.t)}</b>${b.limit ? `<span class="${b.x.length > b.limit ? 'over' : ''}">${b.x.length}/${b.limit} tegn</span>` : ''}</div><pre>${esc(b.x)}</pre><div class="meta"><span></span><button class="copy" data-copy="${bi}">Kopiér</button></div></div>`).join('') : '<p class="gen muted">Ingen synlige produkter.</p>'}
      ${['ig', 'ad'].includes(salesCh) ? '<button class="row add" id="newVar">🔄 <span class="grow">Vis en anden version</span></button>' : ''}</div>
    <p class="muted" style="margin:-6px 6px 6px">Brug dine egne fotos, og ret gerne teksten, så den lyder som dig.</p>

    <p class="h">Kampagneplan frem mod Ramadan</p>
    <div class="group"><ul class="plan">${pl.map(([d, t, s], i) => `<li class="${i < nowIdx ? 'past' : i === nowIdx ? 'now' : ''}"><span class="d">${i === nowIdx ? 'Nu' : fmtD(d)}</span><div><b>${esc(t)}</b><span>${esc(s)}</span></div></li>`).join('')}</ul></div>

    <p class="h">Gør produkterne salgsklare</p>
    <div class="group">${sorted.map(({ x, i, h }) => `<button class="row" data-open="${i}"><div class="ring" style="--p:${h.score};--c:${scoreColor(h.score)};width:40px;height:40px"><span style="width:31px;height:31px;font-size:12px">${h.score}</span></div>
      <span class="grow"><b>${esc(x.name)}</b><small>${h.todo[0] ? esc(h.todo[0].t) : 'Alt er på plads'}</small></span>${ICON.chev}</button>`).join('')}</div>

    ${bl.length ? `<p class="h">Pakketilbud-idéer (gratis fragt fra ${FREE} kr)</p><div class="group"><ul class="tips">${bl.map(b => `<li>${esc(b.t)}<small>${esc(b.d)}</small></li>`).join('')}</ul></div>` : ''}

    <p class="h">Gode vaner, der giver salg</p>
    <div class="group"><ul class="tips">
      <li>Svar på beskeder samme dag<small>Mange køb starter med et spørgsmål i en DM.</small></li>
      <li>Bed de første kunder om et foto<small>Et billede fra et rigtigt hjem sælger bedre end et produktbillede. Spørg om lov til at dele det.</small></li>
      <li>Link direkte til produktet<small>Brug produktets egen adresse i bio og stories, fx qalam.dk/p/qibla.html.</small></li>
      <li>Fortæl historien bag QALAM<small>"Qalam betyder pen". Folk køber af mennesker – vis dig selv og printeren.</small></li>
      <li>Følg med i tallene<small>Når Google Analytics er sat op, kan du se, hvilke opslag der giver besøg og salg.</small></li>
    </ul></div>`;
}

/* ================= kommer snart / mere ================= */
function renderComing() {
  $('#s-coming').innerHTML = `<p class="muted" style="margin:0 4px 12px">Vises nederst på forsiden med "Giv mig besked". Tom liste = skjult.</p>
    ${data.coming.map((c, i) => `<div class="group">
      <label class="field"><span>Titel</span><input data-c="${i}" data-k="t" value="${esc(c.t)}" placeholder="Fx Sadaqah-boks"></label>
      <label class="field"><span>Arabisk (valgfrit)</span><input data-c="${i}" data-k="ar" value="${esc(c.ar)}" dir="rtl"></label>
      <label class="field"><span>Kort tekst</span><textarea data-c="${i}" data-k="d" rows="2">${esc(c.d)}</textarea></label>
      <div class="row"><button class="chip" data-cmv="${i}" data-d="-1">↑ Op</button><button class="chip" data-cmv="${i}" data-d="1">↓ Ned</button><span class="grow"></span><button class="chip" style="color:var(--err)" data-cdel="${i}">Fjern</button></div>
    </div>`).join('')}
    <button class="big light" id="newComing">+ Tilføj "kommer snart"</button>`;
}
function renderMore() {
  $('#s-more').innerHTML = `<div class="group">
      <a class="row" href="../" target="_blank" rel="noopener"><span class="grow">Se butikken</span>${ICON.chev}</a>
      <button class="row" id="homeHelp"><span class="grow">Læg admin på hjemmeskærmen</span>${ICON.chev}</button>
      <button class="row" id="secHelp"><span class="grow">Sikkerhed</span>${ICON.chev}</button>
      <button class="row" id="refresh"><span class="grow">Hent seneste version<small>Hvis du har ændret noget fra computeren</small></span>${ICON.chev}</button></div>
    <div class="group"><button class="row" id="lock"><span class="grow">Lås admin</span></button><button class="row danger" id="logout">Log helt ud på denne telefon</button></div>
    <p class="muted" style="text-align:center">Butik: ${esc(cfg.repo)}</p>`;
}

/* ================= sheets ================= */
function sheet(html) { $('#sheet').innerHTML = `<div class="grab"></div>${html}`; $('#sheet').hidden = false; $('#sheetBg').hidden = false; }
function closeSheet() { $('#sheet').hidden = true; $('#sheetBg').hidden = true; }
$('#sheetBg').onclick = closeSheet;

/* ================= billeder ================= */
let fitMode = 'cover';
const loadImg = blob => new Promise((ok, bad) => { const u = URL.createObjectURL(blob), im = new Image();
  im.onload = () => ok(im); im.onerror = () => bad(new Error('Billedet kunne ikke læses. Prøv et andet.')); im.src = u; });
function paint(im, W, H, fit) {
  const c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
  if (fit === 'beige') {
    const g = x.createRadialGradient(W / 2, H * .42, 0, W / 2, H * .42, W * .75); g.addColorStop(0, '#F6F0E5'); g.addColorStop(1, '#E2D5C0');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    const s = Math.min(W * .74 / im.naturalWidth, H * .74 / im.naturalHeight), w = im.naturalWidth * s, h = im.naturalHeight * s;
    x.shadowColor = 'rgba(0,0,0,.28)'; x.shadowBlur = W * .02; x.shadowOffsetY = W * .01; x.drawImage(im, (W - w) / 2, (H - h) / 2, w, h);
  } else { const s = Math.max(W / im.naturalWidth, H / im.naturalHeight), w = im.naturalWidth * s, h = im.naturalHeight * s; x.drawImage(im, (W - w) / 2, (H - h) / 2, w, h); }
  return c;
}
const toBlob = (c, type, q) => new Promise(ok => c.toBlob(ok, type, q));
async function encodeImg(c) { let b = await toBlob(c, 'image/webp', .86); if (!b || b.type !== 'image/webp') b = await toBlob(c, 'image/jpeg', .88); return b; }
function nextKey(id) { const all = [...base.shas.keys(), ...pending.keys()];
  for (let n = 1; ; n++) { const k = `${id}-${n}`; if (!all.some(p => p.startsWith(`img/p/${k}.`) || p.startsWith(`img/p/${k}-s.`))) return k; } }
async function addImages(files) {
  const p = data.products[editing];
  if (!p.id) { toast('Skriv produktets navn først'); return; }
  for (const [i, f] of files.entries()) {
    toast(`Behandler foto ${i + 1} af ${files.length} …`);
    try {
      const im = await loadImg(f);
      const big = await encodeImg(paint(im, 1600, 1200, fitMode)), small = await encodeImg(paint(im, 800, 600, fitMode));
      const ext = big.type === 'image/webp' ? 'webp' : 'jpg', k = nextKey(p.id), key = ext === 'webp' ? k : `${k}.jpg`;
      pending.set(`img/p/${k}.${ext}`, big); pending.set(`img/p/${k}-s.${ext}`, small); previews.set(key, URL.createObjectURL(small));
      (p.imgs ||= []).push(key);
    } catch (e) { toast(e.message); return; }
  }
  toast(files.length > 1 ? `${files.length} fotos tilføjet` : 'Foto tilføjet'); renderEdit(); changed();
  setTimeout(() => { const ph = $$('.ph'); ph[ph.length - 2]?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); }, 50);
}
async function ogFor(p) {
  const big = pending.get(imgPath(p.imgs?.[0] || '')); if (!big) return null;
  const im = await loadImg(big), c = document.createElement('canvas'); c.width = 1200; c.height = 630; c.getContext('2d').drawImage(im, 0, -135, 1200, 900);
  return toBlob(c, 'image/jpeg', .86);
}

/* ================= ændringer / udgiv ================= */
function isDirty() { return !!data && (JSON.stringify(data) !== orig || pending.size > 0); }
function changes() {
  const o = JSON.parse(orig), out = [], byId = Object.fromEntries(o.products.map(p => [p.id, p]));
  for (const p of data.products) { const a = byId[p.id];
    if (!a) { out.push(`➕ Nyt produkt: ${p.name || 'uden navn'}`); continue; }
    if (fromPrice(a) !== fromPrice(p) || JSON.stringify(a.sizes) !== JSON.stringify(p.sizes)) out.push(`💰 ${p.name}: pris ${kr(fromPrice(a))} → ${kr(fromPrice(p))}`);
    if (!!a.hidden !== !!p.hidden) out.push(p.hidden ? `🙈 ${p.name} skjules` : `👀 ${p.name} vises igen`);
    if (a.name !== p.name) out.push(`✏️ Nyt navn: ${a.name} → ${p.name}`);
    const add = (p.imgs || []).filter(k => !(a.imgs || []).includes(k)).length, gone = (a.imgs || []).filter(k => !(p.imgs || []).includes(k)).length;
    if (add) out.push(`📷 ${p.name}: ${add} nye fotos`); if (gone) out.push(`🗑 ${p.name}: ${gone} fotos fjernet`);
    if (!add && !gone && JSON.stringify(a.imgs) !== JSON.stringify(p.imgs)) out.push(`🔀 ${p.name}: billeder i ny rækkefølge`);
    for (const [k, l] of [['lead', 'kort tekst'], ['details', 'detaljer'], ['type', 'undertitel'], ['tag', 'mærkat'], ['seo', 'Google-titel'], ['ar', 'arabisk navn'], ['section', 'placering på forsiden'], ['compare', 'tilbud'], ['colors', 'farver']])
      if (JSON.stringify(a[k] ?? '') !== JSON.stringify(p[k] ?? '')) out.push(`✏️ ${p.name}: ${l}`);
  }
  for (const a of o.products) if (!data.products.some(p => p.id === a.id)) out.push(`🗑 Slettet: ${a.name}`);
  const kept = data.products.filter(p => byId[p.id]).map(p => p.id).join();
  if (kept !== o.products.filter(a => data.products.some(p => p.id === a.id)).map(a => a.id).join()) out.push('🔀 Ny rækkefølge på forsiden');
  if (JSON.stringify(o.coming) !== JSON.stringify(data.coming)) out.push('⭐ "Kommer snart" er ændret');
  return [...new Set(out)];
}
function dirty() { const d = isDirty(); $('#pubBtn').hidden = !d || !cfg; $('#pubN').textContent = d ? Math.max(1, changes().length) : ''; }
function changed() { dirty(); saveDraft(); }
function tidy() {
  for (const p of data.products) {
    for (const k of Object.keys(p)) if (p[k] === '' || p[k] === null || (Array.isArray(p[k]) && !p[k].length && k !== 'imgs')) delete p[k];
    if (p.sizes) { p.sizes = p.sizes.filter(s => s.label); p.sizes.forEach(s => { s.price = +s.price; if (s.compare) s.compare = +s.compare; else delete s.compare; }); if (!p.sizes.length) delete p.sizes; }
    if (p.sizes) { p.price = Math.min(...p.sizes.map(s => s.price)); delete p.compare; if (!p.sizes.some(s => s.id === p.defSize)) delete p.defSize; if (!p.optLabel) p.optLabel = 'Størrelse'; }
    else { delete p.optLabel; delete p.defSize; if (p.price) p.price = +p.price; if (p.compare) p.compare = +p.compare; if (!(p.compare > p.price)) delete p.compare; }
    if (p.colors) { p.colors = p.colors.filter(c => c.label); if (!p.colors.length) delete p.colors; }
    if (!p.hidden) delete p.hidden;
  }
  data.coming = data.coming.filter(c => c.t);
}
function openPublish() {
  tidy(); const errs = validate(data), ch = changes();
  sheet(`<h2>Udgiv ændringer</h2><p class="sub">${errs.length ? 'Ret dette først:' : 'Det her kommer på qalam.dk:'}</p>
    <div class="group"><ul class="changes">${(errs.length ? errs.map(e => '⚠️ ' + e) : ch).map(c => `<li>${esc(c)}</li>`).join('') || '<li>Ingen ændringer</li>'}</ul></div>
    ${errs.length ? '<button class="big light" id="closeSheet">OK</button>' : `<button class="big" id="doPublish">Udgiv nu</button><div class="bar" id="pbar" hidden><i></i></div><p class="sub" id="ptxt" style="text-align:center;margin-top:8px"></p>
    <button class="link" id="discardAll" style="color:var(--err)">Fortryd alle ændringer</button>`}`);
}
async function publish() {
  const btn = $('#doPublish'), say = (t, pct) => { $('#ptxt').textContent = t; if (pct != null) $('#pbar i').style.width = pct + '%'; };
  btn.disabled = true; $('#pbar').hidden = false; $('#discardAll').hidden = true;
  try {
    say('Forbinder …', 5);
    const now = await head();
    if (now.dataSha !== base.dataSha) throw new Error('Butikken er ændret et andet sted, siden du åbnede admin. Tryk "Fortryd alle ændringer" for at hente den nye version, og lav ændringen igen.');
    const html = await raw('index.html', now.commit);
    const imgs = new Map(pending);
    for (const p of data.products) { const og = await ogFor(p); if (og) imgs.set(`img/og/${p.id}.jpg`, og); }
    const ogKeys = [...now.shas.keys(), ...imgs.keys()].filter(p => /^img\/og\/[^/]+\.jpg$/.test(p)).map(p => p.slice(7, -4));
    say('Bygger siderne …', 15);
    const { files } = build({ html, data, ogKeys });
    files['data/products.json'] = JSON.stringify(data, null, 1) + '\n';
    const todo = [];
    for (const [path, text] of Object.entries(files)) { if (await gitSha(enc.encode(text)) !== now.shas.get(path)) todo.push([path, { content: text, encoding: 'utf-8' }]); }
    for (const [path, blob] of imgs) todo.push([path, { content: u8(await blob.arrayBuffer()), encoding: 'base64' }]);
    const total = todo.length, tree = []; let n = 0;
    await Promise.all(Array.from({ length: 4 }, async () => { while (todo.length) { const [path, body] = todo.shift();
      const b = await post('/git/blobs', body); tree.push({ path, mode: '100644', type: 'blob', sha: b.sha }); n++; say(`Sender ${n} af ${total} …`, 15 + n / total * 70); } }));
    say('Gemmer …', 90);
    const t = await post('/git/trees', { base_tree: now.tree, tree });
    const c = await post('/git/commits', { message: 'Admin: ' + (changes()[0] || 'opdatering').replace(/^[^\p{L}\d]+/u, ''), tree: t.sha, parents: [now.commit] });
    await post(`/git/refs/heads/${cfg.branch}`, { sha: c.sha, force: false }, 'PATCH');
    say('Færdig!', 100); await dropDraft(); await reload(false);
    setTimeout(() => { closeSheet(); go(tab); toast('Udgivet ✓ Butikken er opdateret om ca. 1 minut'); }, 500);
  } catch (e) { say(e.message); btn.disabled = false; $('#discardAll').hidden = false; }
}

/* ================= events ================= */
let toastT; function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 3000); }
const move = (arr, i, d) => { const j = i + d; if (j < 0 || j >= arr.length) return false; [arr[i], arr[j]] = [arr[j], arr[i]]; return true; };

$('#remember').onchange = e => { $('#passWrap').hidden = !e.target.checked; };
$('#loginBtn').onclick = async () => {
  cfg = { token: $('#tok').value.trim(), repo: $('#repo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, ''), branch: '' };
  if (!cfg.token) { $('#loginErr').textContent = 'Sæt din GitHub-nøgle ind.'; return; }
  if ($('#remember').checked) { const pw = $('#pass').value; if (pw.length < 8) { $('#loginErr').textContent = 'Koden skal være mindst 8 tegn.'; return; } await lockAway(pw); } else forget();
  $('#tok').value = ''; $('#pass').value = ''; start(); };
$('#unlockBtn').onclick = async () => { $('#unlockErr').textContent = ''; $('#unlockBtn').disabled = true;
  try { cfg = await unlock($('#upass').value); $('#upass').value = ''; start(); } catch (e) { $('#unlockErr').textContent = 'Forkert kode. Prøv igen.'; } $('#unlockBtn').disabled = false; };
$('#upass').addEventListener('keydown', e => { if (e.key === 'Enter') $('#unlockBtn').click(); });
$('#forgetDev').onclick = () => { forget(); screen('login'); };
$$('.tabs button').forEach(b => b.onclick = () => go(b.dataset.tab));
$('#backBtn').onclick = () => { const p = data.products[editing]; if (p && !p.name && !p.imgs?.length && !liveIds().includes(p.id)) { data.products.splice(editing, 1); changed(); } go('products'); };
$('#pubBtn').onclick = openPublish;
addEventListener('pagehide', () => { if (isDirty()) saveDraft(); });

document.addEventListener('click', async e => {
  const t = e.target, c = s => t.closest(s);
  if (c('#closeSheet')) return closeSheet();
  if (c('#doPublish')) return publish();
  if (c('#discardAll')) { if (confirm('Fortryd alle ændringer, der ikke er udgivet?')) { await dropDraft(); await reload(false); closeSheet(); go('products'); toast('Ændringerne er fortrudt'); } return; }
  // produkter
  if (c('#orderBtn')) { reorder = !reorder; renderProducts(); return; }
  const mv = c('[data-mv]'); if (mv) { e.stopPropagation(); if (move(data.products, +mv.dataset.mv, +mv.dataset.d)) { renderProducts(); changed(); } return; }
  if (c('#newProd')) { data.products.unshift({ id: '', name: '', type: '', section: 'hjem', price: '', lead: '', details: '', imgs: [] }); openEdit(0); return; }
  const op = c('[data-open]'); if (op && !reorder) { openEdit(+op.dataset.open); return; }
  // redigér
  if (editing !== null && !$('#s-edit').hidden && c('#s-edit')) { const p = data.products[editing];
    if (c('#addPhoto')) { sheet(`<h2>Tilføj foto</h2><p class="sub">Hvordan skal billedet vises?</p><div class="group">
        <button class="row" data-fit="cover"><span class="grow"><b>Foto</b><small>Fylder hele billedet – til fotos taget med telefonen</small></span>${ICON.chev}</button>
        <button class="row" data-fit="beige"><span class="grow"><b>Produkt på beige baggrund</b><small>Til billeder med hvid eller gennemsigtig baggrund</small></span>${ICON.chev}</button></div>`); return; }
    const ph = c('[data-photo]'); if (ph) { const i = +ph.dataset.photo; sheet(`<h2>Foto ${i + 1}</h2><div class="group">
        ${i ? `<button class="row" data-pact="cover" data-i="${i}">⭐️ <span class="grow">Gør til forsidebillede</span></button><button class="row" data-pact="left" data-i="${i}">← <span class="grow">Flyt til venstre</span></button>` : ''}
        ${i < p.imgs.length - 1 ? `<button class="row" data-pact="right" data-i="${i}">→ <span class="grow">Flyt til højre</span></button>` : ''}
        <button class="row danger" data-pact="del" data-i="${i}">Fjern foto</button></div><button class="big light" id="closeSheet">Annullér</button>`); return; }
    if (c('#saleSw')) { setTimeout(() => { if ($('#saleSw').checked) p.compare = Math.round((+p.price || 0) * 1.2); else delete p.compare; renderEdit(); changed(); }, 0); return; }
    const sec = c('[data-sec]'); if (sec) { p.section = sec.dataset.sec; $$('#secSeg button').forEach(b => b.classList.toggle('on', b === sec)); changed(); return; }
    const tg = c('[data-tag]'); if (tg) { p.tag = p.tag === tg.dataset.tag ? '' : tg.dataset.tag; renderEdit(); changed(); return; }
    const ol = c('[data-optl]'); if (ol) { p.optLabel = ol.dataset.optl; renderEdit(); changed(); return; }
    if (c('#addSize')) { (p.sizes ||= []).push({ id: 'v' + Date.now().toString(36), label: '', price: p.sizes.length ? '' : (p.price || '') }); p.optLabel ||= 'Størrelse'; renderEdit(); changed(); setTimeout(() => $$('.vl[data-s]').at(-1)?.focus(), 30); return; }
    const sd = c('[data-sdel]'); if (sd) { p.sizes.splice(+sd.dataset.sdel, 1); if (!p.sizes.length) { delete p.sizes; delete p.optLabel; delete p.defSize; } renderEdit(); changed(); return; }
    if (c('#addColor')) { (p.colors ||= []).push({ id: '', label: '' }); renderEdit(); changed(); setTimeout(() => $$('.vl[data-col]').at(-1)?.focus(), 30); return; }
    const cd = c('[data-coldel]'); if (cd) { p.colors.splice(+cd.dataset.coldel, 1); if (!p.colors.length) delete p.colors; renderEdit(); changed(); return; }
    if (c('#mkPost')) { salesPick = p.id; salesCh = 'ig'; go('sales'); return; }
    if (c('#delProd')) { if (confirm(`Slet "${p.name || 'produktet'}"? Det forsvinder fra butikken, når du udgiver.`)) { data.products.splice(editing, 1); changed(); go('products'); } return; }
  }
  const fit = c('[data-fit]'); if (fit) { fitMode = fit.dataset.fit; closeSheet(); $('#picker').click(); return; }
  const pa = c('[data-pact]'); if (pa) { const p = data.products[editing], i = +pa.dataset.i, a = pa.dataset.pact;
    if (a === 'cover') { const [k] = p.imgs.splice(i, 1); p.imgs.unshift(k); } if (a === 'left') move(p.imgs, i, -1); if (a === 'right') move(p.imgs, i, 1); if (a === 'del') p.imgs.splice(i, 1);
    closeSheet(); renderEdit(); changed(); return; }
  // salg
  const pk = c('[data-pick]'); if (pk) { salesPick = pk.dataset.pick; variantN = 0; renderSales(); return; }
  const chn = c('[data-ch]'); if (chn) { salesCh = chn.dataset.ch; variantN = 0; renderSales(); return; }
  if (c('#newVar')) { variantN++; renderSales(); return; }
  const cp = c('[data-copy]'); if (cp) { const p = data.products.find(x => x.id === salesPick), [bi, li] = cp.dataset.copy.split(':'), b = texts(p, salesCh, variantN)[+bi];
    const txt = li != null ? b.list[+li] : b.x;
    try { await navigator.clipboard.writeText(txt); cp.textContent = 'Kopieret ✓'; cp.classList.add('ok'); setTimeout(() => { cp.textContent = 'Kopiér'; cp.classList.remove('ok'); }, 1600); } catch (err) { toast('Kunne ikke kopiere – markér teksten og kopiér selv'); } return; }
  // kommer snart
  if (c('#newComing')) { data.coming.push({ t: '', ar: '', d: '' }); renderComing(); changed(); setTimeout(() => $$('[data-k=t]').at(-1)?.focus(), 30); return; }
  const cm = c('[data-cmv]'); if (cm) { if (move(data.coming, +cm.dataset.cmv, +cm.dataset.d)) { renderComing(); changed(); } return; }
  const cdel = c('[data-cdel]'); if (cdel) { data.coming.splice(+cdel.dataset.cdel, 1); renderComing(); changed(); return; }
  // mere
  if (c('#homeHelp')) { sheet(`<h2>Læg admin på hjemmeskærmen</h2><div class="group"><ul class="tips">
      <li>Åbn qalam.dk/admin i Safari</li><li>Tryk på del-knappen<small>Firkanten med pilen op</small></li>
      <li>Vælg "Føj til hjemmeskærm"</li><li>Tryk "Tilføj"<small>Nu åbner admin som en app med QALAM-ikonet</small></li></ul></div><button class="big light" id="closeSheet">OK</button>`); return; }
  if (c('#secHelp')) { sheet(`<h2>Sikkerhed</h2><div class="group"><ul class="tips">
      <li>Din Stripe-nøgle er ikke her<small>Den ligger kun hos Cloudflare. Admin kan hverken se eller ændre den.</small></li>
      <li>GitHub-nøglen er krypteret<small>Den gemmes kun på denne telefon og låses med din kode.</small></li>
      <li>Nøglen kan kun ændre hjemmesiden<small>Den har kun adgang til ét repository og udløber efter 90 dage.</small></li>
      <li>Mistet telefonen?<small>Slet nøglen på github.com → Settings → Developer settings → Fine-grained tokens.</small></li>
      <li>Priser under 10 kr afvises<small>Betalingen stopper, hvis en pris ser forkert ud.</small></li></ul></div><button class="big light" id="closeSheet">OK</button>`); return; }
  if (c('#refresh')) { if (isDirty() && !confirm('Du har ændringer, der ikke er udgivet. Hent alligevel (ændringerne forsvinder)?')) return; await dropDraft(); screen('loading'); await reload(false); go('products'); toast('Opdateret'); return; }
  if (c('#lock')) { if (isDirty()) saveDraft(); cfg = null; $('#tabs').hidden = true; $('#pubBtn').hidden = true; $('#title').textContent = 'QALAM'; screen(stored() ? 'unlock' : 'login'); return; }
  if (c('#logout')) { if (!confirm('Log ud og glem nøglen på denne telefon?')) return; forget(); await dropDraft(); location.reload(); return; }
});

document.addEventListener('input', e => {
  const el = e.target;
  if (editing !== null && el.closest('#s-edit')) { const p = data.products[editing];
    if (el.dataset.f) { const f = el.dataset.f;
      if (f === 'visible') { if (el.checked) delete p.hidden; else p.hidden = true; }
      else p[f] = el.type === 'number' ? (el.value === '' ? '' : +el.value) : el.value;
      if (f === 'name' && !liveIds().includes(p.id)) { const used = data.products.filter(x => x !== p).map(x => x.id), b = slug(el.value); let id = b, n = 2; while (used.includes(id)) id = b + n++; p.id = id; }
      if (f === 'lead') leadCount(); }
    if (el.dataset.s != null) { const s = p.sizes[+el.dataset.s], k = el.dataset.k;
      s[k] = el.type === 'number' ? (el.value === '' ? '' : +el.value) : el.value;
      if (k === 'label') { const used = p.sizes.filter(x => x !== s).map(x => x.id), b = slug(el.value) || 'v'; let id = b, n = 2; while (used.includes(id)) id = b + n++; if (p.defSize === s.id) p.defSize = id; s.id = id; } }
    if (el.dataset.col != null) { const cc = p.colors[+el.dataset.col]; cc.label = el.value; cc.id = slug(el.value) || 'farve'; }
    if (el.id === 'extra') { try { const v = el.value.trim() ? JSON.parse(el.value) : {}; for (const k of Object.keys(p)) if (!KNOWN.includes(k)) delete p[k];
        for (const [k, val] of Object.entries(v)) if (!KNOWN.includes(k)) p[k] = val; $('#extraErr').textContent = ''; } catch (err) { $('#extraErr').textContent = 'Ugyldigt format – ikke gemt endnu.'; } }
    renderPrev(); changed(); return; }
  if (el.dataset.c != null) { data.coming[+el.dataset.c][el.dataset.k] = el.value; changed(); }
});
document.addEventListener('change', e => { if (e.target.id === 'picker') { const f = [...e.target.files]; e.target.value = ''; if (f.length) addImages(f); } });

/* ================= go ================= */
if (stored()) { screen('unlock'); setTimeout(() => $('#upass').focus(), 80); } else screen('login');
