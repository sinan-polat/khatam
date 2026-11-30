// QALAM admin – redigér produkter og billeder, og udgiv direkte til GitHub.
// Sikkerhed: ingen hemmeligheder i koden. GitHub-nøglen ligger kun i din egen browser og bruges kun mod api.github.com.
import { build, validate, imgPath } from '../tools/build-core.mjs';

const $ = (s, el = document) => el.querySelector(s), $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slug = s => String(s || '').toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa')
  .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '').slice(0, 30);
const KNOWN = ['id', 'name', 'ar', 'type', 'section', 'price', 'compare', 'tag', 'seo', 'lead', 'details', 'hidden', 'imgs', 'sizes', 'colors', 'optLabel', 'defSize'];
const STORE = 'qalam_admin_v1';

let cfg = null;            // {token, repo, branch}
let base = null;           // {commit, tree, paths:Set, dataSha}
let data = null, orig = '';
const pending = new Map(); // path -> Blob (nye billeder)
const previews = new Map(); // image key -> objectURL
let editing = null;        // index i data.products
let isNew = false;

/* ---------------- GitHub ---------------- */
async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${cfg.repo}${path}`, { ...opts,
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (!res.ok) {
    let m = ''; try { m = (await res.json()).message; } catch (e) {}
    if (res.status === 401) throw new Error('Nøglen virker ikke (udløbet eller forkert). Lav en ny på GitHub.');
    if (res.status === 403 || res.status === 404) throw new Error(`GitHub afviste (${res.status}). Tjek at nøglen har "Contents: Read and write" på ${cfg.repo}. ${m}`);
    throw new Error(`GitHub-fejl ${res.status}: ${m}`);
  }
  return opts.raw ? res.text() : res.json();
}
const post = (path, body, method = 'POST') => gh(path, { method, body: JSON.stringify(body) });
async function head() {
  const ref = await gh(`/git/ref/heads/${cfg.branch}`);
  const commit = await gh(`/git/commits/${ref.object.sha}`);
  const tree = await gh(`/git/trees/${commit.tree.sha}?recursive=1`);
  const paths = new Set(tree.tree.filter(t => t.type === 'blob').map(t => t.path));
  const dataSha = (tree.tree.find(t => t.path === 'data/products.json') || {}).sha;
  return { commit: ref.object.sha, tree: commit.tree.sha, paths, dataSha };
}
const raw = (path, ref) => gh(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, { raw: true });

/* ---------------- login ----------------
   Nøglen gemmes aldrig i klartekst. Uden "Husk mig" lever den kun i hukommelsen (væk ved genindlæsning).
   Med "Husk mig" krypteres den med din adgangskode (PBKDF2 + AES-GCM), så andre scripts på domænet ikke kan bruge den. */
const enc = new TextEncoder(), dec = new TextDecoder();
const u8 = b => btoa(String.fromCharCode(...new Uint8Array(b))), b8 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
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
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b8(s.iv) }, await keyFrom(pass, b8(s.salt)), b8(s.ct));
  return JSON.parse(dec.decode(pt));
}
const stored = () => { try { const s = JSON.parse(localStorage.getItem(STORE) || 'null'); return s && s.v === 1 && s.ct ? s : null; } catch (e) { return null; } };
function forget() { try { localStorage.removeItem(STORE); sessionStorage.removeItem(STORE); } catch (e) {} }

async function start() {
  $('#loginErr').textContent = '';
  try {
    const r = await fetch(`https://api.github.com/repos/${cfg.repo}`, { headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json' } });
    if (r.status === 401) throw new Error('Nøglen virker ikke (udløbet eller forkert).');
    if (!r.ok) throw new Error(`Kan ikke finde ${cfg.repo} med denne nøgle (${r.status}).`);
    const info = await r.json();
    if (!info.permissions?.push) throw new Error('Nøglen må kun læse. Giv den "Contents: Read and write".');
    cfg.branch = cfg.branch || info.default_branch || 'main';
    await reload();
    $('#login').hidden = true; $('#unlock').hidden = true; $('#topnav').hidden = false; show('products');
  } catch (e) { $('#loginErr').textContent = e.message; $('#unlock').hidden = true; $('#login').hidden = false; }
}
async function reload() {
  base = await head();
  data = JSON.parse(await raw('data/products.json', base.commit));
  data.products ||= []; data.coming ||= [];
  orig = JSON.stringify(data); pending.clear(); editing = null; dirty();
}

/* ---------------- views ---------------- */
function show(tab) {
  $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === tab));
  $('#products').hidden = tab !== 'products'; $('#coming').hidden = tab !== 'coming'; $('#editor').hidden = tab !== 'editor';
  if (tab === 'products') renderList(); if (tab === 'coming') renderComing();
  scrollTo(0, 0);
}
const thumb = k => previews.get(k) || `../${imgPath(k, true)}`;
const fromPrice = p => p.sizes && p.sizes.length ? Math.min(...p.sizes.map(s => +s.price || 0)) : p.price;
function renderList() {
  const live = JSON.parse(orig).products.map(p => p.id);
  $('#plist').innerHTML = data.products.map((p, i) => `<div class="prow ${p.hidden ? 'hid' : ''}" data-edit="${i}">
    <img src="${esc(p.imgs?.[0] ? thumb(p.imgs[0]) : '')}" alt="">
    <div><b>${esc(p.name)}${p.hidden ? '<span class="badge">Skjult</span>' : ''}${live.includes(p.id) ? '' : '<span class="badge new">Ny</span>'}</b>
      <small>${p.sizes?.length ? 'Fra ' : ''}${esc(fromPrice(p))} kr · ${p.section === 'ramadan' ? 'Klar til Ramadan' : 'Til hjemmet'}</small></div>
    <div class="mv"><button data-mv="${i}" data-d="-1" aria-label="Flyt op">↑</button><button data-mv="${i}" data-d="1" aria-label="Flyt ned">↓</button></div></div>`).join('');
}
function renderComing() {
  $('#clist').innerHTML = data.coming.map((c, i) => `<div class="crow">
    <div class="grid2"><label>Titel<input data-c="${i}" data-k="t" value="${esc(c.t)}"></label><label>Arabisk (valgfri)<input data-c="${i}" data-k="ar" value="${esc(c.ar)}" dir="rtl"></label></div>
    <label>Tekst<textarea data-c="${i}" data-k="d">${esc(c.d)}</textarea></label>
    <div class="actions"><button class="btn sm line" data-cmv="${i}" data-d="-1">↑</button><button class="btn sm line" data-cmv="${i}" data-d="1">↓</button><button class="btn sm danger" data-cdel="${i}">Fjern</button></div></div>`).join('')
    || '<p class="muted">Ingen. Sektionen vises ikke på forsiden.</p>';
}

function renderEditor() {
  const p = data.products[editing];
  const extra = Object.fromEntries(Object.entries(p).filter(([k]) => !KNOWN.includes(k)));
  const sizes = p.sizes || [], colors = p.colors || [];
  $('#editor').innerHTML = `<div class="card">
    <div class="bar"><h1>${isNew ? 'Nyt produkt' : esc(p.name)}</h1><button class="btn sm line" id="back">← Tilbage</button></div>
    ${isNew ? '' : `<p class="muted">Adresse: <a href="../p/${esc(p.id)}.html" target="_blank" rel="noopener">qalam.dk/p/${esc(p.id)}.html</a></p>`}
    <div class="grid2">
      <label>Navn<input data-f="name" value="${esc(p.name)}"></label>
      <label>Arabisk navn <span class="hint">(valgfri)</span><input data-f="ar" value="${esc(p.ar)}" dir="rtl"></label>
      ${isNew ? `<label>Adresse-id <span class="hint">(a-z og tal, kan ikke ændres senere)</span><input data-f="id" value="${esc(p.id)}"></label>` : ''}
      <label>Undertitel <span class="hint">(fx "Sæt med 4 hyldeskilte")</span><input data-f="type" value="${esc(p.type)}"></label>
      <label>Sektion på forsiden<select data-f="section"><option value="ramadan" ${p.section === 'ramadan' ? 'selected' : ''}>Klar til Ramadan</option><option value="hjem" ${p.section !== 'ramadan' ? 'selected' : ''}>Til hjemmet og bøgerne</option></select></label>
      <label>Mærkat på billedet <span class="hint">(fx "Nyhed")</span><input data-f="tag" value="${esc(p.tag)}"></label>
    </div>
    <h2>Pris</h2>
    ${sizes.length ? `<p class="muted">Prisen styres af varianterne nedenfor.</p>` : `<div class="grid2">
      <label>Pris (kr)<input data-f="price" type="number" min="1" inputmode="numeric" value="${esc(p.price)}"></label>
      <label>Førpris <span class="hint">(valgfri – viser "Spar …")</span><input data-f="compare" type="number" min="0" inputmode="numeric" value="${esc(p.compare)}"></label></div>`}
    <h2>Tekster</h2>
    <label>Kort beskrivelse <span class="hint">(øverst på produktsiden)</span><textarea data-f="lead">${esc(p.lead)}</textarea></label>
    <label>Detaljer <span class="hint">(mål, materiale, indhold)</span><textarea data-f="details">${esc(p.details)}</textarea></label>
    <label>Titel til Google <span class="hint">(valgfri)</span><input data-f="seo" value="${esc(p.seo)}"></label>

    <h2>Billeder</h2>
    <p class="muted">Første billede vises på forsiden og i kurven. Billeder gøres automatisk mindre.</p>
    <div class="fitpick">Nye billeder:
      <label><input type="radio" name="fit" value="cover" checked> Foto – udfyld billedet</label>
      <label><input type="radio" name="fit" value="beige"> Produkt på beige baggrund</label></div>
    <div class="imgs">${(p.imgs || []).map((k, i) => `<div class="im">${i ? '' : '<span class="first">Forside</span>'}<img src="${esc(thumb(k))}" alt="">
      <div class="ctl"><button data-im="${i}" data-d="-1" aria-label="Flyt til venstre">←</button><button data-imdel="${i}" aria-label="Fjern">✕</button><button data-im="${i}" data-d="1" aria-label="Flyt til højre">→</button></div></div>`).join('')}
      <label class="up">+ Tilføj billeder<input type="file" accept="image/*" multiple id="upl"></label></div>
    <p class="progress" id="upMsg"></p>

    <h2>Varianter <span class="hint">(størrelser, designs, antal – valgfrit)</span></h2>
    ${sizes.length ? `<label>Overskrift over valget<input data-f="optLabel" value="${esc(p.optLabel || 'Størrelse')}"></label>` : ''}
    <table class="vt">${sizes.length ? '<tr><th>Navn</th><th>Pris</th><th>Førpris</th><th></th></tr>' : ''}
      ${sizes.map((s, i) => `<tr><td><input data-s="${i}" data-k="label" value="${esc(s.label)}"></td><td><input data-s="${i}" data-k="price" type="number" inputmode="numeric" value="${esc(s.price)}"></td>
        <td><input data-s="${i}" data-k="compare" type="number" inputmode="numeric" value="${esc(s.compare)}"></td><td><button class="x" data-sdel="${i}" aria-label="Fjern">×</button></td></tr>`).join('')}</table>
    <button class="add" id="addSize">+ Tilføj variant</button>
    ${sizes.length > 1 ? `<label>Valgt fra start<select data-f="defSize">${sizes.map(s => `<option value="${esc(s.id)}" ${p.defSize === s.id ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</select></label>` : ''}

    <h2>Farver <span class="hint">(valgfrit)</span></h2>
    <table class="vt">${colors.map((c, i) => `<tr><td><input data-col="${i}" value="${esc(c.label)}"></td><td><button class="x" data-cldel="${i}" aria-label="Fjern">×</button></td></tr>`).join('')}</table>
    <button class="add" id="addColor">+ Tilføj farve</button>

    <h2>Synlighed</h2>
    <label class="row"><input type="checkbox" data-f="hidden" ${p.hidden ? 'checked' : ''}> Skjul produktet på siden</label>

    <details class="help"><summary>Avanceret</summary>
      <p class="muted">Ekstra felter, som formularen ikke viser (fx emnevalg på hyldeskilte). Ret kun, hvis du ved, hvad det gør.</p>
      <textarea id="extra" spellcheck="false" style="font-family:monospace;font-size:13px">${esc(Object.keys(extra).length ? JSON.stringify(extra, null, 1) : '')}</textarea>
      <p class="err" id="extraErr"></p></details>

    <div class="actions"><button class="btn sm" id="done">Færdig</button><button class="btn sm danger" id="delProd">Slet produkt</button></div>
  </div>`;
}

/* ---------------- billeder ---------------- */
const loadImg = file => new Promise((ok, bad) => { const u = URL.createObjectURL(file), im = new Image();
  im.onload = () => ok(im); im.onerror = () => bad(new Error(`Kan ikke læse ${file.name}. Brug JPG, PNG eller WEBP.`)); im.src = u; });
function paint(im, W, H, fit) {
  const c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  if (fit === 'beige') {
    const g = x.createRadialGradient(W / 2, H * .42, 0, W / 2, H * .42, W * .75); g.addColorStop(0, '#F6F0E5'); g.addColorStop(1, '#E2D5C0');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    const s = Math.min(W * .78 / im.naturalWidth, H * .78 / im.naturalHeight), w = im.naturalWidth * s, h = im.naturalHeight * s;
    x.shadowColor = 'rgba(0,0,0,.28)'; x.shadowBlur = W * .02; x.shadowOffsetY = W * .01;
    x.drawImage(im, (W - w) / 2, (H - h) / 2, w, h);
  } else {
    const s = Math.max(W / im.naturalWidth, H / im.naturalHeight), w = im.naturalWidth * s, h = im.naturalHeight * s;
    x.drawImage(im, (W - w) / 2, (H - h) / 2, w, h);
  }
  return c;
}
const toBlob = (c, type, q) => new Promise(ok => c.toBlob(ok, type, q));
async function encode(c) { let b = await toBlob(c, 'image/webp', .86); if (!b || b.type !== 'image/webp') b = await toBlob(c, 'image/jpeg', .88); return b; }
function nextKey(id) {
  for (let n = 1; ; n++) { const k = `${id}-${n}`;
    if (![...base.paths, ...pending.keys()].some(p => p.startsWith(`img/p/${k}.`) || p.startsWith(`img/p/${k}-s.`))) return k; }
}
async function addImages(files) {
  const p = data.products[editing], fit = ($('input[name=fit]:checked') || {}).value || 'cover', msg = $('#upMsg');
  if (!p.id) { msg.textContent = 'Udfyld navn/adresse-id først.'; return; }
  for (const f of files) {
    msg.textContent = `Behandler ${f.name} …`;
    try {
      const im = await loadImg(f);
      const big = await encode(paint(im, 1600, 1200, fit)), small = await encode(paint(im, 800, 600, fit));
      const ext = big.type === 'image/webp' ? 'webp' : 'jpg', k = nextKey(p.id), key = ext === 'webp' ? k : `${k}.jpg`;
      pending.set(`img/p/${k}.${ext}`, big); pending.set(`img/p/${k}-s.${ext}`, small);
      previews.set(key, URL.createObjectURL(small));
      (p.imgs ||= []).push(key);
    } catch (e) { msg.textContent = e.message; return; }
  }
  msg.textContent = ''; renderEditor(); dirty();
}
async function ogFor(p) {
  const k = p.imgs[0], big = [...pending.entries()].find(([path]) => path === imgPath(k));
  if (!big) return null;
  const im = await loadImg(big[1]); const c = document.createElement('canvas'); c.width = 1200; c.height = 630;
  c.getContext('2d').drawImage(im, 0, -135, 1200, 900);
  return toBlob(c, 'image/jpeg', .86);
}

/* ---------------- udgiv ---------------- */
const b64 = blob => new Promise(ok => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
function tidy() {
  for (const p of data.products) {
    for (const k of Object.keys(p)) if (p[k] === '' || p[k] === null || (Array.isArray(p[k]) && !p[k].length && k !== 'imgs')) delete p[k];
    if (p.sizes) { p.sizes.forEach(s => { s.price = +s.price; if (s.compare) s.compare = +s.compare; else delete s.compare; });
      p.price = Math.min(...p.sizes.map(s => s.price)); delete p.compare;
      if (!p.sizes.some(s => s.id === p.defSize)) delete p.defSize; }
    else { delete p.optLabel; delete p.defSize; if (p.price) p.price = +p.price; if (p.compare) p.compare = +p.compare; if (!(p.compare > p.price)) delete p.compare; }
    if (!p.hidden) delete p.hidden;
  }
  data.coming = data.coming.filter(c => c.t);
}
async function publish() {
  const btn = $('#publish'); tidy();
  const errs = validate(data); if (errs.length) { alert('Ret dette først:\n\n' + errs.join('\n')); return; }
  btn.disabled = true; const say = t => { $('#dirtyTxt').textContent = t; };
  try {
    say('Henter seneste version …');
    const now = await head();
    if (now.dataSha !== base.dataSha) throw new Error('Produkterne er blevet ændret et andet sted, siden du åbnede admin. Tryk "Fortryd alt" for at hente den nye version, og lav ændringen igen.');
    const html = await raw('index.html', now.commit);
    const extraFiles = new Map(pending);
    for (const p of data.products) { const og = await ogFor(p); if (og) extraFiles.set(`img/og/${p.id}.jpg`, og); }
    const ogKeys = [...now.paths, ...extraFiles.keys()].filter(p => /^img\/og\/[^/]+\.jpg$/.test(p)).map(p => p.slice(7, -4));
    say('Bygger siderne …');
    const { files } = build({ html, data, ogKeys });
    files['data/products.json'] = JSON.stringify(data, null, 1) + '\n';
    const tree = [];
    let n = 0; const total = Object.keys(files).length + extraFiles.size;
    for (const [path, text] of Object.entries(files)) { say(`Uploader ${++n}/${total} …`);
      const b = await post('/git/blobs', { content: text, encoding: 'utf-8' }); tree.push({ path, mode: '100644', type: 'blob', sha: b.sha }); }
    for (const [path, blob] of extraFiles) { say(`Uploader ${++n}/${total} …`);
      const b = await post('/git/blobs', { content: await b64(blob), encoding: 'base64' }); tree.push({ path, mode: '100644', type: 'blob', sha: b.sha }); }
    say('Gemmer …');
    const t = await post('/git/trees', { base_tree: now.tree, tree });
    const c = await post('/git/commits', { message: 'Admin: opdatering af produkter', tree: t.sha, parents: [now.commit] });
    await post(`/git/refs/heads/${cfg.branch}`, { sha: c.sha, force: false }, 'PATCH');
    await reload(); show($('#editor').hidden ? ($('#coming').hidden ? 'products' : 'coming') : 'products');
    toast('Udgivet ✓ Siden er opdateret om ca. 1 minut.');
  } catch (e) { alert(e.message); say('Ændringer er ikke udgivet'); }
  btn.disabled = false; dirty();
}

/* ---------------- events ---------------- */
function dirty() { const d = data && (JSON.stringify(data) !== orig || pending.size > 0); $('#savebar').hidden = !d; if (d) $('#dirtyTxt').textContent = 'Ændringer er ikke udgivet'; }
let toastT; function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 3500); }
const move = (arr, i, d) => { const j = i + d; if (j < 0 || j >= arr.length) return; [arr[i], arr[j]] = [arr[j], arr[i]]; };

$('#remember').onchange = e => { $('#passWrap').hidden = !e.target.checked; };
$('#loginBtn').onclick = async () => { cfg = { token: $('#tok').value.trim(), repo: $('#repo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, ''), branch: '' };
  if (!cfg.token) { $('#loginErr').textContent = 'Indsæt din nøgle.'; return; }
  if ($('#remember').checked) { const pw = $('#pass').value; if (pw.length < 8) { $('#loginErr').textContent = 'Adgangskoden skal være mindst 8 tegn.'; return; } await lockAway(pw); }
  else forget();
  $('#tok').value = ''; $('#pass').value = ''; start(); };
$('#unlockBtn').onclick = async () => { $('#unlockErr').textContent = '';
  try { cfg = await unlock($('#upass').value); $('#upass').value = ''; start(); } catch (e) { $('#unlockErr').textContent = 'Forkert adgangskode.'; } };
$('#upass').addEventListener('keydown', e => { if (e.key === 'Enter') $('#unlockBtn').click(); });
$('#forgetDev').onclick = () => { forget(); $('#unlock').hidden = true; $('#login').hidden = false; };
$('#tok').addEventListener('keydown', e => { if (e.key === 'Enter') $('#loginBtn').click(); });
$('#logout').onclick = () => { if (pending.size || JSON.stringify(data) !== orig) { if (!confirm('Du har ændringer, der ikke er udgivet. Log ud alligevel?')) return; } forget(); location.reload(); };
$$('.tab').forEach(t => t.onclick = () => show(t.dataset.tab));
$('#publish').onclick = publish;
$('#discard').onclick = async () => { if (!confirm('Fortryd alle ændringer, der ikke er udgivet?')) return; await reload(); show('products'); };
$('#newProd').onclick = () => { data.products.push({ id: '', name: '', type: '', section: 'hjem', price: '', lead: '', details: '', imgs: [] });
  editing = data.products.length - 1; isNew = true; renderEditor(); show('editor'); };
$('#newComing').onclick = () => { data.coming.push({ t: '', ar: '', d: '' }); renderComing(); dirty(); };
addEventListener('beforeunload', e => { if (data && (pending.size || JSON.stringify(data) !== orig)) { e.preventDefault(); e.returnValue = ''; } });

$('#plist').addEventListener('click', e => {
  const m = e.target.closest('[data-mv]'); if (m) { e.stopPropagation(); move(data.products, +m.dataset.mv, +m.dataset.d); renderList(); dirty(); return; }
  const r = e.target.closest('[data-edit]'); if (r) { editing = +r.dataset.edit; isNew = !JSON.parse(orig).products.some(p => p.id === data.products[editing].id); renderEditor(); show('editor'); }
});
$('#clist').addEventListener('input', e => { const i = e.target.dataset.c; if (i == null) return; data.coming[+i][e.target.dataset.k] = e.target.value; dirty(); });
$('#clist').addEventListener('click', e => {
  const m = e.target.closest('[data-cmv]'); if (m) { move(data.coming, +m.dataset.cmv, +m.dataset.d); renderComing(); dirty(); }
  const d = e.target.closest('[data-cdel]'); if (d) { data.coming.splice(+d.dataset.cdel, 1); renderComing(); dirty(); }
});

const ed = $('#editor');
ed.addEventListener('input', e => {
  const p = data.products[editing], el = e.target;
  if (el.dataset.f) { const f = el.dataset.f;
    p[f] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? (el.value === '' ? '' : +el.value) : el.value;
    if (f === 'name' && isNew) { p.id = slug(el.value); const idf = $('[data-f=id]', ed); if (idf && document.activeElement !== idf) idf.value = p.id; }
    if (f === 'id') { p.id = slug(el.value); }
  }
  if (el.dataset.s != null) { const s = p.sizes[+el.dataset.s], k = el.dataset.k;
    s[k] = el.type === 'number' ? (el.value === '' ? '' : +el.value) : el.value;
    if (k === 'label') { const used = p.sizes.filter(x => x !== s).map(x => x.id); let id = slug(el.value) || 'v'; while (used.includes(id)) id += '2';
      if (p.defSize === s.id) p.defSize = id; s.id = id; } }
  if (el.dataset.col != null) { const c = p.colors[+el.dataset.col]; c.label = el.value; c.id = slug(el.value) || 'farve'; }
  if (el.id === 'extra') {
    try { const v = el.value.trim() ? JSON.parse(el.value) : {};
      for (const k of Object.keys(p)) if (!KNOWN.includes(k)) delete p[k];
      for (const [k, val] of Object.entries(v)) if (!KNOWN.includes(k)) p[k] = val;
      $('#extraErr').textContent = ''; } catch (err) { $('#extraErr').textContent = 'Ugyldig JSON – ændringen er ikke gemt endnu.'; }
  }
  dirty();
});
ed.addEventListener('change', e => { if (e.target.id === 'upl') { addImages([...e.target.files]); e.target.value = ''; }
  if (e.target.dataset.f === 'section' || e.target.dataset.f === 'hidden') dirty(); });
ed.addEventListener('click', e => {
  const p = data.products[editing], t = e.target;
  if (t.id === 'back' || t.id === 'done') { if (!p.name && !p.imgs?.length) data.products.splice(editing, 1); show('products'); dirty(); return; }
  if (t.id === 'delProd') { if (confirm(`Slet "${p.name || 'produktet'}"? Det forsvinder fra siden, når du udgiver.`)) { data.products.splice(editing, 1); show('products'); dirty(); } return; }
  const im = t.closest('[data-im]'); if (im) { move(p.imgs, +im.dataset.im, +im.dataset.d); renderEditor(); dirty(); return; }
  const imd = t.closest('[data-imdel]'); if (imd) { p.imgs.splice(+imd.dataset.imdel, 1); renderEditor(); dirty(); return; }
  if (t.id === 'addSize') { (p.sizes ||= []).push({ id: 'v' + (p.sizes.length + 1), label: '', price: p.price || '' }); if (!p.optLabel) p.optLabel = 'Størrelse'; renderEditor(); dirty(); return; }
  const sd = t.closest('[data-sdel]'); if (sd) { p.sizes.splice(+sd.dataset.sdel, 1); if (!p.sizes.length) delete p.sizes; renderEditor(); dirty(); return; }
  if (t.id === 'addColor') { (p.colors ||= []).push({ id: '', label: '' }); renderEditor(); dirty(); return; }
  const cd = t.closest('[data-cldel]'); if (cd) { p.colors.splice(+cd.dataset.cldel, 1); if (!p.colors.length) delete p.colors; renderEditor(); dirty(); }
});

if (stored()) { $('#unlock').hidden = false; setTimeout(() => $('#upass').focus(), 50); } else $('#login').hidden = false;
