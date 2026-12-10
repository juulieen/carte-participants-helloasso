// Tests de la logique de lecture et de résolution : node --test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('../js/resolve.js');

/* ---------- réponses figées de geo.api.gouv.fr (format réel, coordonnées arrondies) */
const com = (nom, code, dept, population, lng, lat) =>
  ({ nom, code, codeDepartement: dept, population, centre: { type: 'Point', coordinates: [lng, lat] } });

const POSTCODES = {
  '26000': [com('Valence', '26362', '26', 64000, 4.91, 44.92)],
  '26120': [
    com('Chabeuil', '26064', '26', 6833, 5.02, 44.90), com('Montélier', '26197', '26', 4323, 5.03, 44.93),
    com('Malissard', '26170', '26', 3294, 4.95, 44.90), com('Montmeyran', '26206', '26', 2960, 4.97, 44.83),
    com('Upie', '26359', '26', 1556, 4.98, 44.80),
  ],
  '07500': [com('Guilherand-Granges', '07102', '07', 11000, 4.87, 44.93)],
  '07300': [
    com('Tournon-sur-Rhône', '07324', '07', 10500, 4.83, 45.07), com('Saint-Jean-de-Muzols', '07262', '07', 2500, 4.81, 45.08),
    com('Mauves', '07152', '07', 1200, 4.83, 45.04),
  ],
  '01000': [com('Bourg-en-Bresse', '01053', '01', 41000, 5.24, 46.20), com('Saint-Denis-lès-Bourg', '01344', '01', 5800, 5.19, 46.20)],
};
const NAMES = {
  'grenoble': [com('Grenoble', '38185', '38', 156000, 5.72, 45.18)],
  'saint vallier': [
    com('Saint-Vallier', '71475', '71', 8800, 4.37, 46.64), com('Saint-Vallier', '26333', '26', 4000, 4.82, 45.18),
    com('Saint-Vallier', '16340', '16', 300, -0.05, 45.36),
  ],
  // Le service répond par approximation : aucun « Bellevue » exact.
  'bellevue': [com('Saint-Pierre-Bellevue', '23232', '23', 215, 1.9, 45.9), com('Saint-Geniès-Bellevue', '31484', '31', 2495, 1.48, 43.68)],
  'bruxelles': [],
  'geneve': [],
};

function fakeGeo() {
  const cp = new Map(Object.entries(POSTCODES).map(([k, v]) => [k, v.map(R.toCommune)]));
  const name = new Map(Object.entries(NAMES).map(([k, v]) => [k, R.exactHomonyms(v, k)]));
  return { postcode: k => (cp.has(k) ? cp.get(k) : []), name: k => (name.has(k) ? name.get(k) : []) };
}
const reg = o => ({ cp: '', cpPadded: '', city: '', address: '', foreign: false, waiting: false, cancelled: false, viaPayer: false, ...o });

/* ---------- texte */

test('norm : accents, ponctuation, « St » et ligatures', () => {
  assert.equal(R.norm('St-Benoît'), 'saint benoit');
  assert.equal(R.norm('  Ste-Foy-lès-Lyon '), 'sainte foy les lyon');
  assert.equal(R.norm("L'Isle-d'Abeau"), 'l isle d abeau');
  assert.equal(R.norm('Vœuil-et-Giget'), 'voeuil et giget');
  assert.equal(R.norm('VALENCE'), 'valence');
  assert.equal(R.norm(null), '');
});

test('cleanCity : retire code postal, département entre parenthèses, CEDEX', () => {
  assert.equal(R.cleanCity('26800 (Étoile sur Rhône)'), 'Étoile sur Rhône');
  assert.equal(R.cleanCity('Valence (26)'), 'Valence');
  assert.equal(R.cleanCity('Valence CEDEX 9'), 'Valence');
  assert.equal(R.cleanCity('7500 Guilherand-Granges'), 'Guilherand-Granges');
  assert.equal(R.cleanCity('Genève 1204'), 'Genève');
});

/* ---------- fichiers */

test('parseCSV : BOM, point-virgule, guillemets, retours à la ligne, CRLF', () => {
  const text = '﻿Nom;Adresse;Code postal\r\n"Exemple";"12 rue des Lilas; bât. B\r\n2e étage";26000\r\n"Dit ""Le Rapide""";;26120\r\n';
  const rows = R.parseCSV(text);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], ['Nom', 'Adresse', 'Code postal']);
  assert.equal(rows[1][1], '12 rue des Lilas; bât. B\r\n2e étage');
  assert.equal(rows[2][0], 'Dit "Le Rapide"');
  assert.equal(rows[2][2], '26120');
});

test('parseCSV : virgule et tabulation détectées', () => {
  assert.equal(R.sniffSeparator('a,b,"c;d"\n1,2,3'), ',');
  assert.equal(R.sniffSeparator('a\tb\tc'), '\t');
  assert.equal(R.sniffSeparator('a;b,c;d'), ';');
  assert.deepEqual(R.parseCSV('Ville,Code postal\nValence,26000'), [['Ville', 'Code postal'], ['Valence', '26000']]);
});

test('decodeText : UTF-8 avec BOM, sinon Windows-1252 (CSV réenregistré par Excel)', () => {
  const utf8 = new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from('Drôme')]);
  assert.equal(R.decodeText(utf8), 'Drôme');
  const cp1252 = new Uint8Array([0x44, 0x72, 0xf4, 0x6d, 0x65]); // « Drôme » en Windows-1252
  assert.equal(R.decodeText(cp1252), 'Drôme');
});

/* ---------- colonnes */

// Format d'un export « Participants » d'événement HelloAsso : colonnes standard,
// puis les champs personnalisés du formulaire (intitulés inventés ici).
const HELLOASSO_HEADER = ['Référence commande', 'Date de la commande', 'Statut de la commande', 'Nom participant',
  'Prénom participant', 'Nom payeur', 'Prénom payeur', 'Email payeur', 'Raison sociale', 'Moyen de paiement', 'Billet',
  'Numéro de billet', 'Tarif', 'Montant tarif', 'Code Promo', 'Montant code promo', 'Date de naissance', 'Certificat',
  'Téléphone', 'Adresse', 'Code postal', 'Mail', "Contact en cas d'urgence", 'Club / association',
  'Comment as-tu connu la course ?', 'Numéro de licence'];

test("detectColumns : export HelloAsso d'un événement", () => {
  const c = R.detectColumns(HELLOASSO_HEADER);
  assert.equal(c.cp, 20);
  assert.equal(c.adresse, 19);
  assert.equal(c.ville, -1);
  assert.equal(c.statut, 2);
  assert.ok(c.waitCols.includes(12), 'Tarif');
  assert.ok(!c.waitCols.includes(11), 'Numéro de billet');
  assert.ok(!c.waitCols.includes(13), 'Montant tarif');
  assert.ok(!c.waitCols.includes(24), 'question libre sur la course');
});

test('detectColumns : le participant passe avant le payeur', () => {
  const c = R.detectColumns(['Code Postal payeur', 'Ville payeur', 'Code postal', 'Ville', 'Adresse acheteur']);
  assert.equal(c.cp, 2);
  assert.equal(c.ville, 3);
  assert.equal(c.adresse, -1);
  assert.equal(c.payer.cp, 0);
  assert.equal(c.payer.ville, 1);
  assert.equal(c.payer.adresse, 4);
});

test("detectColumns : ignore l'adresse mail, la ville de naissance, la ville du club", () => {
  const c = R.detectColumns(['Adresse mail', 'Ville de naissance', 'Ville du club', 'Adresse e-mail', 'Commune de résidence', 'CP']);
  assert.equal(c.adresse, -1);
  assert.equal(c.ville, 4);
  assert.equal(c.cp, 5);
});

test('detectColumns : colonne combinée « Ville/Code postal »', () => {
  const c = R.detectColumns(['Nom', 'Ville/Code postal']);
  assert.equal(c.cp, 1);
  assert.equal(c.ville, 1);
  const regs = R.extractRegs([['Nom', 'Ville/Code postal'], ['x', 'Chabeuil 26120']], 0, c);
  assert.equal(regs[0].cp, '26120');
  assert.equal(regs[0].city, 'Chabeuil');
});

test("findHeader : en-tête précédé de lignes de titre (Excel)", () => {
  const rows = [['Export du 10/12/2026'], [], ['Nom', 'Prénom', 'Code postal', 'Ville'], ['x', 'y', '26000', 'Valence']];
  const h = R.findHeader(rows);
  assert.equal(h.index, 2);
  assert.equal(h.columns.cp, 2);
  assert.equal(R.findHeader([['a', 'b'], ['1', '2']]), null);
});

/* ---------- lignes */

test('extractRegs : code postal partout, zéro perdu, liste d’attente, annulation, payeur, étranger', () => {
  const header = ['Statut de la commande', 'Tarif', 'Billet', 'Adresse', 'Code postal', 'Ville', 'Pays', 'Code postal payeur', 'Ville payeur'];
  const rows = [header,
    ['Validé', 'Semi', '', '1 rue A', '26 000', 'Valence', 'France', '', ''],
    ['Validé', 'Semi', '', '', '26800 Étoile-sur-Rhône', '', '', '', ''],
    ['Validé', 'Semi', '', '', '7500', 'Guilherand-Granges', '', '', ''],
    ['Validé', "Liste d'attente semi", '', '', '26000', 'Valence', '', '', ''],
    ['Remboursé', 'Semi', '', '', '26000', 'Valence', '', '', ''],
    ['Validé', 'Semi', '', '', '', '', '', '26120', 'Chabeuil'],
    ['Validé', 'Semi', '', '', '1204', 'Genève', 'Suisse', '', ''],
    ['Validé', 'Semi', '', '4 chemin des Vignes 26120 Upie', '', '', '', '', ''],
    ['Validé', 'Semi', 'https://example.org/billets/liste-d-attente-12.pdf', '', '26000', '', '', '', ''],
    ['', '', '', '', '', '', '', '', ''],
  ];
  const cols = R.detectColumns(header);
  const regs = R.extractRegs(rows, 0, cols);
  assert.equal(regs.length, 9, 'ligne vide ignorée');
  assert.equal(regs[0].cp, '26000');
  assert.equal(regs[0].city, 'Valence');
  assert.equal(regs[1].cp, '26800');
  assert.equal(regs[1].city, 'Étoile-sur-Rhône');
  assert.equal(regs[2].cp, '');
  assert.equal(regs[2].cpPadded, '07500');
  assert.equal(regs[3].waiting, true);
  assert.equal(regs[4].cancelled, true);
  assert.equal(regs[5].viaPayer, true);
  assert.equal(regs[5].cp, '26120');
  assert.equal(regs[6].foreign, true);
  assert.equal(regs[7].cp, '26120');
  assert.equal(regs[8].waiting, false, 'un lien de billet ne compte pas');
  assert.deepEqual(R.waitingColumnsUsed(rows, 0, cols), [1]);
});

/* ---------- communes */

test('locate : code postal à une seule commune', () => {
  const r = R.locate(reg({ cp: '26000', city: 'Bourg-lès-Valence' }), fakeGeo());
  assert.equal(r.status, 'found');
  assert.equal(r.place.nom, 'Valence');
});

test('locate : code postal partagé, départagé par la ville écrite', () => {
  const r = R.locate(reg({ cp: '26120', city: 'Montelier' }), fakeGeo());
  assert.equal(r.place.nom, 'Montélier');
  assert.equal(r.how, 'cp-ville');
});

test("locate : code postal partagé, commune lue dans l'adresse (la plus à droite)", () => {
  const geo = fakeGeo();
  const r = R.locate(reg({ cp: '26120', address: '4 chemin des Vignes 26120 Upie' }), geo);
  assert.equal(r.place.nom, 'Upie');
  assert.equal(r.how, 'cp-adresse');
  // « route de Chabeuil » à Montélier : c'est Montélier, écrit après la rue.
  const r2 = R.locate(reg({ cp: '26120', address: '3 route de Chabeuil 26120 Montélier' }), geo);
  assert.equal(r2.place.nom, 'Montélier');
});

test('locate : petite faute de frappe, seulement parmi les communes du code postal', () => {
  const geo = fakeGeo();
  assert.equal(R.locate(reg({ cp: '26120', city: 'Malisard' }), geo).place.nom, 'Malissard');
  assert.equal(R.locate(reg({ cp: '26120', city: 'Chabeuille' }), geo).place.nom, 'Chabeuil');
  // Nom abrégé, une seule commune possible.
  assert.equal(R.locate(reg({ cp: '07300', city: 'Tournon' }), geo).place.nom, 'Tournon-sur-Rhône');
  assert.equal(R.locate(reg({ cp: '07300', city: 'Saint' }), geo).how, 'secteur');
  // Une autre commune, pas une faute : secteur.
  assert.equal(R.locate(reg({ cp: '26120', city: 'Valence' }), geo).how, 'secteur');
});

test('locate : commune non écrite → secteur au barycentre pondéré, jamais la plus peuplée', () => {
  const r = R.locate(reg({ cp: '26120' }), fakeGeo());
  assert.equal(r.how, 'secteur');
  const p = r.place;
  assert.equal(p.id, 'cp:26120');
  assert.equal(p.nom, 'Secteur 26120');
  assert.equal(p.dept, '26');
  assert.deepEqual(p.communes, ['Chabeuil', 'Montélier', 'Malissard', 'Montmeyran', 'Upie']);
  const cands = POSTCODES['26120'];
  const w = cands.reduce((s, c) => s + c.population, 0);
  const lng = cands.reduce((s, c) => s + c.centre.coordinates[0] * c.population, 0) / w;
  assert.ok(Math.abs(p.lng - lng) < 1e-9);
  assert.notEqual(p.nom, 'Chabeuil');
});

test('locate : nom seul, exact uniquement ; homonymes → département principal puis population', () => {
  const geo = fakeGeo();
  assert.equal(R.locate(reg({ city: 'GRENOBLE' }), geo).place.nom, 'Grenoble');
  assert.equal(R.locate(reg({ city: 'St Vallier' }), geo).place.dept, '71', 'sans préférence : la plus peuplée');
  assert.equal(R.locate(reg({ city: 'Saint-Vallier' }), geo, { preferDept: '26' }).place.dept, '26');
  const lieuDit = R.locate(reg({ city: 'Bellevue' }), geo);
  assert.equal(lieuDit.status, 'unresolved');
  assert.equal(lieuDit.reason, 'nom-inconnu');
});

test('locate : code à 4 chiffres complété seulement si la ville le confirme', () => {
  const geo = fakeGeo();
  const ok = R.locate(reg({ cpPadded: '07500', city: 'Guilherand-Granges' }), geo);
  assert.equal(ok.place.nom, 'Guilherand-Granges');
  assert.equal(ok.how, 'cp-complete');
  const brux = R.locate(reg({ cpPadded: '01000', city: 'Bruxelles' }), geo);
  assert.equal(brux.status, 'unresolved', '1000 Bruxelles ne devient pas Bourg-en-Bresse');
});

test('locate : étranger, rue sans commune, rien du tout, demande au cache', () => {
  const geo = fakeGeo();
  assert.equal(R.locate(reg({ cp: '26000', foreign: true }), geo).reason, 'etranger');
  assert.equal(R.locate(reg({ city: '12 rue des Lilas' }), geo).reason, 'illisible');
  assert.equal(R.locate(reg({}), geo).reason, 'vide');
  const empty = { postcode: () => undefined, name: () => undefined };
  assert.deepEqual(R.locate(reg({ cp: '26120' }), empty), { status: 'need', kind: 'cp', key: '26120' });
  assert.deepEqual(R.locate(reg({ city: 'St Vallier' }), empty), { status: 'need', kind: 'name', key: 'saint vallier' });
});

test('resolveAll : une requête par code postal et par nom, département principal déduit', async () => {
  const calls = { cp: [], name: [] };
  const api = {
    postcode: async cp => { calls.cp.push(cp); return POSTCODES[cp] || []; },
    name: async n => { calls.name.push(n); return NAMES[n] || []; },
  };
  const regs = [
    reg({ cp: '26000', city: 'Valence' }), reg({ cp: '26000' }), reg({ cp: '26120', city: 'Chabeuil' }),
    reg({ city: 'Saint-Vallier' }), reg({ city: 'St Vallier' }), reg({ cpPadded: '07500', city: 'Guilherand Granges' }),
  ];
  const { results, preferDept } = await R.resolveAll(regs, api);
  assert.equal(preferDept, '26');
  assert.deepEqual(calls.cp.sort(), ['07500', '26000', '26120']);
  assert.deepEqual(calls.name, ['saint vallier']);
  assert.equal(results[3].place.dept, '26');
  assert.ok(results.every(r => r.status === 'found'));
});

test("resolveAll : une erreur réseau rend la ligne non localisée, sans tout casser", async () => {
  const api = { postcode: async cp => { if (cp === '26120') throw new Error('503'); return POSTCODES[cp] || []; }, name: async () => [] };
  const { results } = await R.resolveAll([reg({ cp: '26120' }), reg({ cp: '26000' })], api);
  assert.equal(results[0].reason, 'reseau');
  assert.equal(results[1].place.nom, 'Valence');
});

/* ---------- agrégats et partage */

function sample() {
  const regs = [
    reg({ cp: '26000' }), reg({ cp: '26000' }), reg({ cp: '26120', city: 'Chabeuil' }), reg({ cp: '26120' }),
    reg({ cp: '26000', waiting: true }), reg({ cp: '26000', cancelled: true }), reg({ city: 'Bellevue' }),
    reg({ cpPadded: '01204', city: 'Genève' }),
  ];
  const geo = fakeGeo();
  return { regs, results: regs.map(r => R.locate(r, geo)) };
}

test("aggregate : liste d'attente et annulations exclues par défaut, réglables", () => {
  const { regs, results } = sample();
  const s = R.aggregate(regs, results);
  assert.equal(s.rows, 8);
  assert.deepEqual(s.excluded, { attente: 1, annule: 1 });
  assert.equal(s.participants, 6);
  assert.equal(s.located, 4);
  assert.deepEqual(s.communes.map(c => [c.nom, c.count]), [['Valence', 2], ['Chabeuil', 1], ['Secteur 26120', 1]]);
  assert.deepEqual(s.unresolved.map(u => [u.label, u.reason]).sort(), [['1204 Genève', 'nom-inconnu'], ['Bellevue', 'nom-inconnu']]);
  const all = R.aggregate(regs, results, { excludeWaiting: false, excludeCancelled: false });
  assert.equal(all.participants, 8);
  assert.equal(all.communes[0].count, 4);
});

test('departements et distances', () => {
  const { regs, results } = sample();
  const s = R.aggregate(regs, results);
  assert.deepEqual(R.departements(s.communes), [{ code: '26', nom: 'Drôme', count: 4 }]);
  const d = R.distances(s.communes, { lng: 4.91, lat: 44.92 });
  assert.equal(d.farthest.nom, 'Chabeuil'); // ≈ 9 km ; le barycentre du secteur est un peu plus près
  assert.equal(Math.round(d.median), 0);
  assert.equal(d.within30, 4);
  assert.ok(Math.abs(R.haversineKm({ lng: 2.3522, lat: 48.8566 }, { lng: 4.8357, lat: 45.764 }) - 392) < 2, 'Paris–Lyon ≈ 392 km');
});

test('toShare / fromShare : aller-retour sans donnée personnelle', () => {
  const { regs, results } = sample();
  const s = R.aggregate(regs, results);
  const share = R.toShare(s, { title: 'Démo', venue: { name: 'Valence', lng: 4.91, lat: 44.92 }, generatedAt: '2026-12-10' });
  const json = JSON.stringify(share);
  assert.ok(!/Bellevue/.test(json), 'les lieux non trouvés ne sont pas exportés');
  assert.deepEqual(Object.keys(share.communes[0]).sort(), ['count', 'dept', 'id', 'lat', 'lng', 'nom']);
  const back = R.fromShare(JSON.parse(json));
  assert.equal(back.title, 'Démo');
  assert.equal(back.summary.located, 4);
  assert.equal(back.summary.participants, 6);
  assert.deepEqual(back.summary.communes.find(c => c.id === 'cp:26120').communes.length, 5);
  assert.throws(() => R.fromShare({ format: 'autre' }), /pas une carte/);
  assert.throws(() => R.fromShare({ format: R.FORMAT, version: 1, communes: [] }), /aucune commune/);
});

/* ---------- fichier de démonstration */

test('demo/participants-demo.csv : lisible, colonnes reconnues, liste d’attente repérée', () => {
  const bytes = fs.readFileSync(path.join(__dirname, '..', 'demo', 'participants-demo.csv'));
  const rows = R.parseCSV(R.decodeText(new Uint8Array(bytes)));
  const h = R.findHeader(rows);
  assert.equal(h.index, 0);
  assert.equal(rows[0][h.columns.cp], 'Code postal');
  assert.equal(rows[0][h.columns.ville], 'Ville');
  assert.equal(rows[0][h.columns.adresse], 'Adresse');
  const regs = R.extractRegs(rows, h.index, h.columns);
  assert.equal(regs.length, 185);
  assert.equal(regs.filter(r => r.waiting).length, 5);
  assert.deepEqual(R.waitingColumnsUsed(rows, h.index, h.columns).map(i => rows[0][i]), ['Tarif']);
});
