// Bygger siden ud fra data/products.json og index.html (samme kode som admin-siden bruger).
// Kør efter ændringer, du laver direkte i filerne:   node tools/seo.mjs
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build-core.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const data = JSON.parse(readFileSync(join(root, 'data/products.json'), 'utf8'));
const ogKeys = readdirSync(join(root, 'img/og')).filter(f => f.endsWith('.jpg')).map(f => f.slice(0, -4));
const { files, pages, feed } = build({ html, data, ogKeys });
for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); }
console.log(`OK: ${pages} sider, ${feed} varer i feed`);
