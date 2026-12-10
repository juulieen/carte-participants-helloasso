// Tests de la logique de lecture et de résolution : node --test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const R = require('../js/resolve.js');

/* ---------- réponses figées de geo.api.gouv.fr (format réel, coordonnées arrondies ; EPCI inventés) */
const com = (nom, code, dept, population, lng, lat, epci) => ({
  nom, code, codeDepartement: dept, population, centre: { type: 'Point', coordinates: [lng, lat] },
  ...(epci ? { codeEpci: epci[0], epci: { code: epci[0], nom: epci[1] } } : {}),
});
const AGGLO = ['200000001', 'Agglomération exemple'];
const COLLINES = ['200000002', 'Communauté de communes des Collines (exemple)'];

const POSTCODES = {
  '26000': [com('Valence', '26362', '26', 64000, 4.91, 44.92, AGGLO)],
  '26120': [
    com('Chabeuil', '26064', '26', 6833, 5.02, 44.90, AGGLO), com('Montélier', '26197', '26', 4323, 5.03, 44.93, AGGLO),
    com('Malissard', '26170', '26', 3294, 4.95, 44.90, AGGLO), com('Montmeyran', '26206', '26', 2960, 4.97, 44.83, COLLINES),
    com('Upie', '26359', '26', 1556, 4.98, 44.80, COLLINES),
  ],
  '07500': [com('Guilherand-Granges', '07102', '07', 11000, 4.87, 44.93)],
  '07300': [
    com('Tournon-sur-Rhône', '07324', '07', 10500, 4.83, 45.07), com('Saint-Jean-de-Muzols', '07262', '07', 2500, 4.81, 45.08),
    com('Mauves', '07152', '07', 1200, 4.83, 45.04),
  ],
  '01000': [com('Bourg-en-Bresse', '01053', '01', 41000, 5.24, 46.20), com('Saint-Denis-lès-Bourg', '01344', '01', 5800, 5.19, 46.20)],
  '86000': [com('Poitiers', '86194', '86', 89000, 0.36, 46.58)],
};
const NAMES = {
  'grenoble': [com('Grenoble', '38185', '38', 156000, 5.72, 45.18)],
  'poitiers': [com('Poitiers', '86194', '86', 89000, 0.36, 46.58)],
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
  assert.deepEqual(p.codes, ['26064', '26197', '26170', '26206', '26359']);
  assert.equal(p.epci, AGGLO[0]);
  assert.equal(p.epciNom, AGGLO[1]);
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
  assert.equal(share.version, 2);
  assert.deepEqual(Object.keys(share.communes[0]).sort(), ['count', 'dept', 'epci', 'id', 'insee', 'lat', 'lng', 'nom']);
  const valence = share.communes.find(c => c.nom === 'Valence');
  assert.equal(valence.insee, '26362');
  assert.equal(valence.epci, AGGLO[0]);
  const secteur = share.communes.find(c => c.id === 'cp:26120');
  assert.deepEqual(secteur.insee, ['26064', '26197', '26170', '26206', '26359'], 'un secteur exporte la liste de ses codes INSEE');
  assert.equal(secteur.epci, AGGLO[0]);
  assert.deepEqual(share.epcis, [{ code: AGGLO[0], nom: AGGLO[1], count: 4 }]);
  const back = R.fromShare(JSON.parse(json));
  assert.equal(back.title, 'Démo');
  assert.equal(back.summary.located, 4);
  assert.equal(back.summary.participants, 6);
  assert.deepEqual(back.summary.communes.find(c => c.id === 'cp:26120').communes.length, 5);
  // Recharger le JSON redonne exactement les mêmes territoires, donc la même carte.
  const strip = list => list.map(({ id, nom, dept, insee, epci, epciNom, lng, lat, count, communes }) => ({ id, nom, dept, insee, epci, epciNom, lng, lat, count, communes }));
  assert.deepEqual(strip(back.summary.communes), strip(s.communes));
  assert.deepEqual(R.epcis(back.summary.communes), R.epcis(s.communes));
  assert.deepEqual(R.toShare(back.summary, { title: 'Démo', venue: back.venue, generatedAt: '2026-12-10' }), share);
  assert.throws(() => R.fromShare({ format: 'autre' }), /pas une carte/);
  assert.throws(() => R.fromShare({ format: R.FORMAT, version: 1, communes: [] }), /aucune commune/);
  assert.throws(() => R.fromShare({ format: R.FORMAT, version: 3, communes: [] }), /Version/);
});

test('fromShare : une carte de version 1 (sans INSEE de secteur ni EPCI) reste lisible', () => {
  const v1 = {
    format: R.FORMAT, version: 1, title: 'Ancienne', totals: { participants: 3 },
    communes: [
      { id: '26362', nom: 'Valence', dept: '26', lng: 4.91, lat: 44.92, count: 2 },
      { id: 'cp:26120', nom: 'Secteur 26120', dept: '26', lng: 4.99, lat: 44.89, count: 1, communes: ['Chabeuil', 'Upie'] },
    ],
  };
  const back = R.fromShare(v1);
  const [valence, secteur] = back.summary.communes;
  assert.equal(valence.insee, '26362', "l'identifiant d'une commune est son code INSEE");
  assert.equal(valence.epci, null, 'EPCI inconnu : la page le lit dans le contour de la commune');
  assert.deepEqual(secteur.insee, [], 'codes du secteur inconnus : la page les retrouve par le code postal');
  assert.equal(R.toShare(back.summary).communes[0].epci, '');
  assert.equal(back.summary.participants, 3);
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

/* ---------- intercommunalités */

test('secteur : il compte pour l’EPCI qui réunit le plus d’habitants, pas pour celui de la plus grosse commune', () => {
  const X = ['200000010', 'EPCI X'], Y = ['200000020', 'EPCI Y'];
  const cands = [
    com('Grande', '99001', '26', 6000, 5.0, 45.0, X),
    com('Moyenne', '99002', '26', 4000, 5.1, 45.0, Y),
    com('Petite', '99003', '07', 3500, 5.2, 45.0, Y),
  ].map(R.toCommune);
  const s = R.sector('99999', cands);
  assert.equal(s.epci, Y[0], 'Y : 7 500 habitants contre 6 000');
  assert.equal(s.epciNom, 'EPCI Y');
  assert.equal(s.dept, '26');
  assert.deepEqual(s.codes, ['99001', '99002', '99003']);
  // À égalité, le plus petit code : résultat stable, le même qu'en Python.
  const tie = R.sector('99998', [com('A', '99004', '26', 100, 5, 45, Y), com('B', '99005', '26', 100, 5, 45, X)].map(R.toCommune));
  assert.equal(tie.epci, X[0]);
  // Communes sans EPCI (îles) : pas d'EPCI.
  assert.equal(R.sector('99997', [com('Île', '99006', '85', 10, -2, 46)].map(R.toCommune)).epci, '');
});

test('epcis et sectorsByCommune : effectifs par intercommunalité, secteurs par commune', () => {
  const { regs, results } = sample();
  const s = R.aggregate(regs, results);
  assert.deepEqual(R.epcis(s.communes), [{ code: AGGLO[0], nom: AGGLO[1], count: 4 }]);
  const bySector = R.sectorsByCommune(s.communes);
  assert.deepEqual([...bySector.keys()], ['26064', '26197', '26170', '26206', '26359']);
  assert.equal(bySector.get('26359')[0].nom, 'Secteur 26120');
  const mixed = [
    { id: 'a', nom: 'A', epci: '2', epciNom: 'Deux', count: 3 }, { id: 'b', nom: 'B', epci: '1', count: 3 },
    { id: 'c', nom: 'C', epci: '', count: 9 }, { id: 'd', nom: 'D', epci: '1', epciNom: 'Un', count: 1 },
  ];
  assert.deepEqual(R.epcis(mixed), [{ code: '1', nom: 'Un', count: 4 }, { code: '2', nom: 'Deux', count: 3 }]);
});

/* ---------- classes de couleur */

test('classBreaks : peu de valeurs, une classe par valeur', () => {
  assert.deepEqual(R.classBreaks([]), []);
  assert.deepEqual(R.classBreaks([1, 1, 1]), [1]);
  assert.deepEqual(R.classBreaks([1, 2, 2, 3]), [1, 2, 3]);
  assert.deepEqual(R.classBreaks([3, 7, 5]), [3, 4, 5, 6, 7]);
});

test('classBreaks : 5 classes aux bornes rondes, de 30 à plusieurs milliers de participants', () => {
  assert.deepEqual(R.classBreaks([1, 1, 1, 2, 3, 4, 6, 12, 40]), [1, 2, 5, 10, 20]);
  assert.deepEqual(R.classBreaks([1, 2, 6]), [1, 2, 3, 5]);
  assert.deepEqual(R.classBreaks([1, 1, 2, 3, 150]), [1, 3, 10, 20, 50]);
  assert.deepEqual(R.classBreaks([1, 5, 80, 420]), [1, 3, 10, 30, 150]);
  assert.deepEqual(R.classBreaks([1, 2, 40, 600, 2400]), [1, 5, 20, 100, 500]);
  assert.deepEqual(R.classBreaks([12, 30, 95, 700]), [12, 30, 50, 150, 300]);
  // Toujours croissantes, la première est le plus petit effectif, aucune au-delà du plus grand.
  for (let max = 2; max < 5000; max = Math.ceil(max * 1.37)) {
    const b = R.classBreaks([1, max]);
    assert.equal(b[0], 1);
    assert.ok(b.length <= 5 && b.every((v, i) => i === 0 || v > b[i - 1]) && b[b.length - 1] <= max, `max ${max} : ${b}`);
  }
});

test('classOf, shadeOf, classLabels', () => {
  const b = [1, 2, 5, 10, 20];
  assert.deepEqual([1, 2, 4, 5, 19, 20, 64].map(v => R.classOf(v, b)), [0, 1, 1, 2, 3, 4, 4]);
  assert.deepEqual(R.classLabels(b, 64), ['1', '2 à 4', '5 à 9', '10 à 19', '20 à 64']);
  assert.deepEqual(R.classLabels([1, 2, 3], 3), ['1', '2', '3']);
  assert.deepEqual(R.classLabels([1, 5, 20, 100, 500], 2400), ['1 à 4', '5 à 19', '20 à 99', '100 à 499', `500 à 2${String.fromCharCode(0x202f)}400`]);
  // Moins de 5 classes : les teintes s'étalent sur toute la palette.
  assert.deepEqual([0, 1, 2, 3, 4].map(k => R.shadeOf(k, 5)), [0, 1, 2, 3, 4]);
  assert.deepEqual([0, 1, 2, 3].map(k => R.shadeOf(k, 4)), [0, 1, 3, 4]);
  assert.deepEqual([0, 1].map(k => R.shadeOf(k, 2)), [0, 4]);
  assert.equal(R.shadeOf(0, 1), 2);
});

/* ---------- géométrie */

test('labelPoint : le chiffre tombe dans le territoire, même en forme de croissant', () => {
  // Un « C » : son centre de gravité et le centre de son emprise sont dehors.
  const c = { type: 'Polygon', coordinates: [[[0, 0], [3, 0], [3, 1], [1, 1], [1, 2], [3, 2], [3, 3], [0, 3], [0, 0]]] };
  const [x, y] = R.labelPoint(c);
  assert.ok(R.polygonDistance(x, y, c.coordinates) > 0.2, `${x},${y} dans le C`);
  assert.ok(x < 1, 'dans le dos du C');
  // Multipolygone : dans le plus grand morceau.
  const multi = { type: 'MultiPolygon', coordinates: [
    [[[10, 10], [10.1, 10], [10.1, 10.1], [10, 10.1], [10, 10]]],
    [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]],
  ] };
  const [mx, my] = R.labelPoint(multi);
  assert.ok(Math.abs(mx - 1) < 0.1 && Math.abs(my - 1) < 0.1);
  assert.equal(R.labelPoint(null), null);
  assert.deepEqual(R.bbox(c, multi), [[0, 0], [10.1, 10.1]]);
  assert.equal(R.bbox(), null);
});

test('contours des départements : 96 départements de métropole, coordonnées à 3 décimales', () => {
  const deps = require('../data/departements.js');
  assert.equal(deps.features.length, 96);
  const codes = deps.features.map(f => f.properties.code);
  for (const code of Object.keys(R.DEPARTEMENTS).filter(k => k.length === 2)) assert.ok(codes.includes(code), code);
  for (const f of deps.features) {
    assert.equal(f.properties.nom, R.DEPARTEMENTS[f.properties.code], f.properties.code);
    const json = JSON.stringify(f.geometry.coordinates);
    assert.ok(!/\.\d{4,}/.test(json), 'au plus 3 décimales');
    const p = R.labelPoint(f.geometry);
    assert.ok(R.polygonDistance(p[0], p[1], (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates)
      .reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a))) > 0, f.properties.nom);
  }
});

/* ---------- formulaires : quatre façons de demander la commune, et aucune */

function fakeApi() {
  return { postcode: async cp => POSTCODES[cp] || [], name: async n => NAMES[n] || [] };
}
async function mapFromRows(rows) {
  const header = R.findHeader(rows);
  if (!header) return { header, problem: R.placeProblem(null, []) };
  const regs = R.extractRegs(rows, header.index, header.columns);
  const problem = R.placeProblem(header, regs);
  if (problem) return { header, regs, problem };
  const { results } = await R.resolveAll(regs, fakeApi());
  return { header, regs, summary: R.aggregate(regs, results) };
}
const counts = s => s.communes.map(c => [c.nom, c.count]);

test('formulaire 1 : un champ « Code postal » seul', async () => {
  const rows = [['Nom participant', 'Prénom participant', 'Tarif', 'Code postal'],
    ['x', 'y', '10 km', '26000'], ['x', 'y', '10 km', '26 000'], ['x', 'y', '10 km', '26120'], ['x', 'y', '10 km', '86000']];
  const { header, summary } = await mapFromRows(rows);
  assert.equal(header.columns.cp, 3);
  assert.equal(header.columns.ville, -1);
  assert.deepEqual(counts(summary), [['Valence', 2], ['Poitiers', 1], ['Secteur 26120', 1]]);
});

test('formulaire 2 : un champ unique « Ville/Code postal », dans les deux ordres', async () => {
  for (const h of ['Ville/Code postal', 'Ville / Code postal', 'Code postal et ville', 'CP - Ville', 'Ville (code postal)', 'Commune / CP', 'Localité – code postal']) {
    const c = R.detectColumns(['Nom', h]);
    assert.equal(c.cp, 1, h);
    assert.equal(c.ville, 1, h);
  }
  const rows = [['Nom', 'Ville/Code postal'], ['x', '86000 Poitiers'], ['x', 'Poitiers 86000'], ['x', 'POITIERS (86)'],
    ['x', 'Montélier 26120'], ['x', '26120 Upie'], ['x', '26120']];
  const { regs, summary } = await mapFromRows(rows);
  assert.deepEqual(regs.map(r => [r.cp, r.city]), [['86000', 'Poitiers'], ['86000', 'Poitiers'], ['', 'POITIERS'],
    ['26120', 'Montélier'], ['26120', 'Upie'], ['26120', '']]);
  assert.deepEqual(counts(summary), [['Poitiers', 3], ['Montélier', 1], ['Secteur 26120', 1], ['Upie', 1]]);
});

test('formulaire 3 : une « Ville » seule, sans code postal', async () => {
  const rows = [['Nom', 'Ville'], ['x', 'Poitiers'], ['x', 'GRENOBLE'], ['x', 'St Vallier'], ['x', 'Bellevue'], ['x', '']];
  const { header, summary } = await mapFromRows(rows);
  assert.equal(header.columns.ville, 1);
  assert.equal(header.columns.cp, -1);
  assert.deepEqual(counts(summary), [['Grenoble', 1], ['Poitiers', 1], ['Saint-Vallier', 1]]);
  assert.deepEqual(summary.unresolved.map(u => [u.label, u.reason]), [['Bellevue', 'nom-inconnu'], ['Aucun lieu', 'vide']]);
});

test("formulaire 4 : seulement l'adresse du payeur", async () => {
  const rows = [['Nom participant', 'Email payeur', 'Adresse payeur', 'Code postal payeur', 'Ville payeur', 'Pays payeur'],
    ['x', 'a@example.org', '3 rue des Écoles', '26120', 'Malissard', 'France'],
    ['x', 'b@example.org', '8 avenue de la Gare 86000 Poitiers', '', '', 'France']];
  const { header, regs, summary } = await mapFromRows(rows);
  assert.deepEqual([header.columns.cp, header.columns.ville, header.columns.adresse], [-1, -1, -1]);
  assert.deepEqual([header.columns.payer.adresse, header.columns.payer.cp, header.columns.payer.ville], [2, 3, 4]);
  assert.ok(regs.every(r => r.viaPayer));
  assert.equal(summary.viaPayer, 2);
  assert.deepEqual(counts(summary), [['Malissard', 1], ['Poitiers', 1]]);
});

test('formulaire sans aucun lieu : un message clair, pas une carte vide', async () => {
  const none = await mapFromRows([['Nom participant', 'Prénom participant', 'Email payeur', 'Tarif', 'Date de naissance'], ['x', 'y', 'a@example.org', '10 km', '01/01/1990']]);
  assert.equal(none.header, null);
  assert.equal(none.problem.kind, 'colonnes');
  assert.match(none.problem.message, /aucune colonne de code postal, de ville ou d'adresse/);
  assert.match(none.problem.message, /ajoute un champ « Code postal »/);
  const empty = await mapFromRows([['Nom', 'Code postal', 'Ville', 'Code postal payeur'], ['x', '', ' ', ''], ['y', '', '', '']]);
  assert.equal(empty.problem.kind, 'vide');
  assert.match(empty.problem.message, /colonnes de lieu de ce fichier sont vides/);
  assert.equal(R.placeProblem({ index: 0 }, []).kind, 'lignes');
  assert.equal(R.placeProblem({ index: 0 }, [reg({ cp: '26000' })]), null);
});

/* ---------- parité avec la CLI Python */

test('parité : même entrée, même JSON que cli/helloasso_carte.py (test/parite.json)', async () => {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'parite.json'), 'utf8'));
  const api = { postcode: async cp => fx.postcodes[cp] || [], name: async n => fx.names[n] || [] };
  const { results } = await R.resolveAll(fx.regs, api);
  const share = R.toShare(R.aggregate(fx.regs, results), fx.meta);
  assert.deepEqual(share, fx.expected);
  assert.deepEqual(Object.fromEntries(share.departements.map(d => [d.code, d.nom])), fx.deptNames);
});

/* ---------- index local des communes (data/communes.json) */

/** Réponses de l'API (format réel) → données au format de data/communes.json. */
function indexFrom(...lists) {
  const byCode = new Map(), epcis = {};
  for (const [cp, list] of lists.flatMap(l => Object.entries(l))) {
    for (const c of list) {
      const row = byCode.get(c.code) || [c.code, c.nom, [], c.centre.coordinates[0], c.centre.coordinates[1], c.codeDepartement, c.population, c.codeEpci || ''];
      if (/^\d[\dAB]\d{3}$/.test(cp) && !row[2].includes(cp)) row[2].push(cp);
      if (c.epci) epcis[c.epci.code] = c.epci.nom;
      byCode.set(c.code, row);
    }
  }
  return { epcis, communes: [...byCode.values()].map(r => [r[0], r[1], r[2].join(' '), ...r.slice(3)]) };
}

test('index local : répond comme l’API Géo', () => {
  const geo = R.localGeo(indexFrom(POSTCODES, NAMES));
  assert.deepEqual(geo.postcode('26000').map(R.toCommune), POSTCODES['26000'].map(R.toCommune));
  assert.deepEqual(geo.postcode('26120').map(c => c.code).sort(), POSTCODES['26120'].map(c => c.code).sort());
  assert.deepEqual(geo.postcode('99999'), []);
  // Recherche par nom : homonymes exacts seulement, accents, casse et « St » compris.
  assert.deepEqual(R.exactHomonyms(geo.name('saint vallier'), 'saint vallier').map(c => c.id).sort(), ['16340', '26333', '71475']);
  assert.deepEqual(geo.name('ST-VALLIER').length, 3);
  assert.deepEqual(geo.name('bellevue'), []);
  assert.equal(geo.epciDept(AGGLO[0]), '26');
  assert.equal(geo.epciNom(AGGLO[0]), AGGLO[1]);
  assert.equal(R.toCommune(geo.commune('07102')).epci, '');
});

test('index local : même carte qu’avec l’API (fixture de parité)', async () => {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'parite.json'), 'utf8'));
  const geo = R.localGeo(indexFrom(fx.postcodes, fx.names));
  const api = { postcode: async cp => geo.postcode(cp), name: async n => geo.name(n) };
  const { results } = await R.resolveAll(fx.regs, api);
  assert.deepEqual(R.toShare(R.aggregate(fx.regs, results), fx.meta), fx.expected);
});

test('données servies : chaque commune et chaque intercommunalité a son contour', () => {
  const root = path.join(__dirname, '..', 'data');
  const geo = R.localGeo(JSON.parse(fs.readFileSync(path.join(root, 'communes.json'), 'utf8')));
  assert.ok(geo.size > 34000, `${geo.size} communes`);
  assert.deepEqual(geo.postcode('86000').map(c => c.nom), ['Poitiers']);
  assert.deepEqual(geo.postcode('75018').map(c => c.code), ['75056']);
  const data = JSON.parse(fs.readFileSync(path.join(root, 'communes.json'), 'utf8'));
  const codes = new Map();
  const shapes = (kind, dept) => {
    const key = kind + '/' + dept;
    if (!codes.has(key)) {
      const file = path.join(root, 'contours', kind, dept + '.json');
      const topo = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
      codes.set(key, new Set(topo ? Object.values(topo.objects)[0].geometries.map(g => g.properties.c) : []));
    }
    return codes.get(key);
  };
  const missing = [];
  for (const [code, , , , , dept, , epci] of data.communes) {
    if (!shapes('communes', dept).has(code)) missing.push('commune ' + code);
    if (epci && !shapes('epci', geo.epciDept(epci)).has(epci)) missing.push('epci ' + epci);
  }
  assert.deepEqual(missing, []);
});
