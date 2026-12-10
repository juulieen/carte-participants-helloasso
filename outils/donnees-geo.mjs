#!/usr/bin/env node
// Prépare les données géographiques servies avec la page, pour ne plus dépendre
// de l'API Géo pendant l'utilisation (elle répond parfois en 8 à 10 secondes) :
//
//   data/communes.json               toutes les communes : code INSEE, nom, codes postaux,
//                                    centre, département, population, intercommunalité
//                                    (API Géo, Licence Ouverte)
//   data/contours/communes/<dép>.json  contours des communes, un fichier TopoJSON par département
//   data/contours/epci/<dép>.json      contours des intercommunalités qui touchent ce département
//                                    (IGN Admin Express via Etalab, version simplifiée à 100 m,
//                                    Licence Ouverte ; une intercommunalité = la fusion de ses
//                                    communes d'après l'index, pour rester cohérente avec lui)
//
// La page ne charge que les départements dont elle a besoin. À relancer une fois par an,
// après la mise à jour du Code officiel géographique :
//
//   node outils/donnees-geo.mjs [année des contours, 2026 par défaut]
//
// Demande une connexion et npx (mapshaper est téléchargé à la volée).

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ANNEE = process.argv[2] || '2026';
const GEO = 'https://geo.api.gouv.fr';
const ETALAB = `https://etalab-datasets.geo.data.gouv.fr/contours-administratifs/${ANNEE}/geojson`;
const MAPSHAPER = ['-y', 'mapshaper@0.8.21'];
const HEADERS = { 'User-Agent': 'carte-participants-helloasso (outil libre, préparation des données)' };

async function get(url) {
  const res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
  if (!res.ok) throw new Error(`${url} : HTTP ${res.status}`);
  return res;
}

function mapshaper(args) {
  execFileSync('npx', [...MAPSHAPER, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
}

function size(path) {
  const files = statSync(path).isDirectory() ? readdirSync(path).map(f => join(path, f)) : [path];
  return files.reduce((total, f) => total + statSync(f).size, 0);
}

const mo = bytes => (bytes / 1e6).toFixed(1) + ' Mo';

// 1. Index des communes ----------------------------------------------------------------

const communes = await (await get(`${GEO}/communes?fields=nom,code,codesPostaux,centre,population,codeEpci,codeDepartement&format=json`)).json();
const epciNoms = new Map((await (await get(`${GEO}/epcis?fields=nom,code&format=json`)).json()).map(e => [e.code, e.nom]));
const r4 = x => Math.round(x * 1e4) / 1e4;
const rows = communes
  .filter(c => c.centre && c.centre.coordinates)
  .map(c => [c.code, c.nom, (c.codesPostaux || []).join(' '), r4(c.centre.coordinates[0]), r4(c.centre.coordinates[1]),
    c.codeDepartement || '', c.population || 0, c.codeEpci || ''])
  .sort((a, b) => (a[0] < b[0] ? -1 : 1));
const utiles = new Set(rows.map(r => r[7]).filter(Boolean));
const epcis = Object.fromEntries([...epciNoms].filter(([code]) => utiles.has(code)).sort());
const index = join(ROOT, 'data', 'communes.json');
// Une commune par ligne : les mises à jour restent lisibles dans git.
writeFileSync(index, '{"source":"API Géo (geo.api.gouv.fr), Licence Ouverte",'
  + `"date":"${new Date().toISOString().slice(0, 10)}",`
  + '"colonnes":["code","nom","codesPostaux","lng","lat","departement","population","epci"],\n'
  + `"epcis":${JSON.stringify(epcis)},\n"communes":[\n`
  + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]}\n');
console.log(`data/communes.json : ${rows.length} communes, ${Object.keys(epcis).length} intercommunalités, ${mo(size(index))}`);

// 2. Contours ----------------------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), 'carte-participants-'));
try {
  const gz = Buffer.from(await (await get(`${ETALAB}/communes-100m.geojson.gz`)).arrayBuffer());
  writeFileSync(join(tmp, 'communes.geojson'), gunzipSync(gz));
  const out = join(ROOT, 'data', 'contours');
  rmSync(out, { recursive: true, force: true });
  for (const sub of ['communes', 'epci']) mkdirSync(join(out, sub), { recursive: true });

  // Communes : un fichier par département, avec le seul code INSEE (« c »).
  mapshaper(['-i', join(tmp, 'communes.geojson'),
    '-filter-fields', 'code,departement', '-rename-fields', 'c=code',
    '-split', 'departement', '-filter-fields', 'c', 'target=*',
    '-o', join(out, 'communes') + '/', 'format=topojson', 'quantization=50000', 'singles']);

  // Intercommunalités : fusion des communes de chacune, d'après l'index (l'API Géo
  // connaît des intercommunalités récentes que le fichier d'Etalab n'a pas encore).
  // Une intercommunalité à cheval sur deux départements figure dans les deux fichiers.
  const epciDe = new Map(rows.map(r => [r[0], r[7]]));
  const departements = new Map();
  for (const r of rows) {
    if (!r[7]) continue;
    if (!departements.has(r[7])) departements.set(r[7], new Set());
    departements.get(r[7]).add(r[5]);
  }
  const brut = JSON.parse(readFileSync(join(tmp, 'communes.geojson')));
  for (const f of brut.features) f.properties = { epci: epciDe.get(f.properties.code) || '' };
  writeFileSync(join(tmp, 'communes-epci.geojson'), JSON.stringify(brut));
  mapshaper(['-i', join(tmp, 'communes-epci.geojson'), '-filter', "epci != ''", '-dissolve', 'epci',
    '-o', join(tmp, 'epci.geojson'), 'format=geojson']);
  const features = [];
  for (const f of JSON.parse(readFileSync(join(tmp, 'epci.geojson'))).features) {
    for (const d of departements.get(f.properties.epci) || []) {
      features.push({ type: 'Feature', properties: { c: f.properties.epci, d }, geometry: f.geometry });
    }
  }
  writeFileSync(join(tmp, 'epci-dep.geojson'), JSON.stringify({ type: 'FeatureCollection', features }));
  mapshaper(['-i', join(tmp, 'epci-dep.geojson'),
    '-split', 'd', '-filter-fields', 'c', 'target=*',
    '-o', join(out, 'epci') + '/', 'format=topojson', 'quantization=50000', 'singles']);

  for (const sub of ['communes', 'epci']) {
    const dir = join(out, sub);
    console.log(`data/contours/${sub}/ : ${readdirSync(dir).length} départements, ${mo(size(dir))}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
