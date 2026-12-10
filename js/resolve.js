/*
 * Carte des participants — lecture d'un export et résolution des communes.
 *
 * Aucune dépendance, aucun accès au DOM : ce fichier tourne dans le navigateur
 * (script classique, pour que la page marche aussi ouverte en file://) et sous
 * Node pour les tests (`node --test`).
 *
 * Les appels réseau sont injectés : resolveAll() reçoit des fonctions qui
 * interrogent l'API Géo. Le reste est pur et testable.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Resolve = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------ texte */

  /** Minuscules sans accents ni ponctuation : « St-Benoît » → « saint benoit ». */
  function norm(text) {
    return String(text == null ? '' : text)
      .toLowerCase()
      .replace(/œ/g, 'oe').replace(/æ/g, 'ae')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\bst\b/g, 'saint').replace(/\bste\b/g, 'sainte')
      .trim();
  }

  /** Distance d'édition (Levenshtein), pour les petites fautes de frappe. */
  function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[b.length];
  }

  /* ------------------------------------------------------------ fichiers */

  /** Octets → texte. UTF-8 (avec ou sans BOM), sinon Windows-1252 (CSV réenregistré par Excel). */
  function decodeText(bytes) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
    } catch (e) {
      return new TextDecoder('windows-1252').decode(bytes);
    }
  }

  /** Séparateur le plus fréquent sur la première ligne, hors guillemets : `;`, `,` ou tabulation. */
  function sniffSeparator(text) {
    const counts = { ';': 0, ',': 0, '\t': 0 };
    let quoted = false;
    for (const c of text) {
      if (c === '"') quoted = !quoted;
      else if (!quoted && (c === '\n' || c === '\r')) break;
      else if (!quoted && c in counts) counts[c]++;
    }
    let best = ';';
    for (const c of [',', '\t']) if (counts[c] > counts[best]) best = c;
    return best;
  }

  /** CSV → tableau de lignes. Guillemets, `""` échappés, retours à la ligne dans les champs, CRLF. */
  function parseCSV(text, sep) {
    text = String(text).replace(/^﻿/, '');
    sep = sep || sniffSeparator(text);
    const rows = [];
    let row = [], field = '', quoted = false, i = 0;
    while (i < text.length) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          quoted = false; i++; continue;
        }
        field += c; i++; continue;
      }
      if (c === '"' && field === '') { quoted = true; i++; continue; }
      if (c === sep) { row.push(field); field = ''; i++; continue; }
      if (c === '\r' || c === '\n') {
        row.push(field); rows.push(row); row = []; field = '';
        i += (c === '\r' && text[i + 1] === '\n') ? 2 : 1;
        continue;
      }
      field += c; i++;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  /* ------------------------------------------------------------ colonnes */

  const PAYER = /\b(payeur|acheteur|payer|buyer|facturation|souscripteur)\b/;
  // Colonnes qui parlent d'un autre lieu que le domicile du participant.
  const OTHER_PLACE = /\b(naissance|club|association|urgence|prevenir|mail|email|courriel|electronique|employeur|entreprise|societe|ecole|etablissement|travail|structure)\b/;

  const FIELDS = {
    cp: h => (h === 'cp' || h === 'code postal' || h === 'codepostal') ? 3
      : /\b(code postal|codepostal|zip|zipcode|postcode|postal code)\b/.test(h) ? 2
      : /\b(cp|postal)\b/.test(h) ? 1 : 0,
    ville: h => /^(ville|commune|localite|city|town)$/.test(h) ? 3
      : /^(ville|commune|localite|city)\b/.test(h) ? 2
      : /\b(ville|commune|localite|city)\b/.test(h) ? 1 : 0,
    adresse: h => /^(adresse|address|adresse postale)$/.test(h) ? 3
      : /^(adresse|address)\b/.test(h) ? 2
      : /\b(adresse|address|domicile)\b/.test(h) ? 1 : 0,
    pays: h => /^(pays|country)$/.test(h) ? 3 : /\b(pays|country)\b/.test(h) ? 1 : 0,
  };
  // Colonnes où HelloAsso écrit le nom du tarif (« Liste d'attente semi-marathon »).
  // Pas les questions libres : « Comment as-tu découvert la course ? » ne doit rien exclure.
  const WAIT_COLUMN = /\b(tarif|tarifs|formule|billet|offre|categorie|epreuve)\b/;
  const NOT_WAIT_COLUMN = /\b(montant|numero|prix|promo|date|reference|url|lien)\b/;
  const STATUS_COLUMN = /^(statut|status|etat)\b/;

  function emptySet() { return { cp: -1, ville: -1, adresse: -1, pays: -1 }; }

  /**
   * Repère les colonnes utiles d'une ligne d'en-tête. Les champs du participant
   * (ou les champs personnalisés, sans mention de rôle) passent avant ceux du payeur.
   */
  function detectColumns(header) {
    const heads = (header || []).map(norm);
    const best = { main: emptySet(), payer: emptySet() };
    const score = { main: {}, payer: {} };
    heads.forEach((h, i) => {
      if (!h || OTHER_PLACE.test(h)) return;
      const who = PAYER.test(h) ? 'payer' : 'main';
      for (const key of Object.keys(FIELDS)) {
        const s = FIELDS[key](h);
        if (s > (score[who][key] || 0)) { score[who][key] = s; best[who][key] = i; }
      }
    });
    const waitCols = [];
    let statut = -1;
    heads.forEach((h, i) => {
      if (WAIT_COLUMN.test(h) && !NOT_WAIT_COLUMN.test(h) && !PAYER.test(h) && h.split(' ').length <= 5) waitCols.push(i);
      if (statut < 0 && STATUS_COLUMN.test(h)) statut = i;
    });
    return { ...best.main, payer: best.payer, waitCols, statut };
  }

  function hasLocation(cols) {
    const any = s => s.cp >= 0 || s.ville >= 0 || s.adresse >= 0;
    return any(cols) || any(cols.payer);
  }

  /** Première ligne (parmi les 25 premières) qui ressemble à un en-tête avec un lieu. */
  function findHeader(rows) {
    const limit = Math.min(rows.length, 25);
    for (let i = 0; i < limit; i++) {
      const cols = detectColumns(rows[i]);
      if (hasLocation(cols)) return { index: i, columns: cols };
    }
    return null;
  }

  /* ------------------------------------------------------------ lignes */

  const CP_RE = /\b(\d{2}) ?(\d{3})\b/g;
  const CP4_RE = /^\s*(\d{4})\b/;
  const STREET_RE = /\d|\b(rue|chemin|impasse|avenue|av|route|rte|boulevard|bd|place|allee|lotissement|residence|lieu dit|lieudit|hameau|quartier|bat|batiment|appartement|apt|bp|cedex)\b/;
  const FRANCE = /^(france|fr|fra|france metropolitaine|guadeloupe|martinique|guyane|guyane francaise|la reunion|reunion|mayotte)$/;

  function lastCp(text) {
    let m, last = '';
    CP_RE.lastIndex = 0;
    while ((m = CP_RE.exec(text))) last = m[1] + m[2];
    return last;
  }

  /** Texte de commune nettoyé : sans code postal, sans « (26) », sans « CEDEX ». */
  function cleanCity(text) {
    return String(text || '')
      .replace(CP_RE, ' ')
      .replace(/\b\d{4}\b/g, ' ')
      .replace(/\(\s*\d{1,3}\s*\)/g, ' ')
      .replace(/\bcedex\b(\s*\d+)?/gi, ' ')
      .replace(/[()]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s,;\-/]+|[\s,;\-/]+$/g, '');
  }

  function readPlace(row, set) {
    const get = i => (i >= 0 ? String(row[i] == null ? '' : row[i]).trim() : '');
    const cpField = get(set.cp);
    const villeField = set.ville !== set.cp ? get(set.ville) : '';
    const address = set.adresse !== set.cp && set.adresse !== set.ville ? get(set.adresse) : '';
    const country = get(set.pays);
    let cp = lastCp(cpField) || lastCp(villeField) || lastCp(address);
    let cpPadded = '';
    if (!cp) {
      // Excel supprime le zéro initial : 07500 devient 7500.
      const m = CP4_RE.exec(cpField);
      if (m) cpPadded = '0' + m[1];
    }
    const city = cleanCity([villeField, cpField].join(' '));
    return { cp, cpPadded, city, address, country };
  }

  function isEmptyPlace(p) {
    return !p.cp && !p.cpPadded && !p.city && !p.address;
  }

  /**
   * Lignes de données → inscriptions { cp, cpPadded, city, address, foreign, waiting, cancelled, viaPayer }.
   * Rien n'est exclu ici : les exclusions (liste d'attente, annulations) sont
   * des drapeaux, appliqués ensuite selon les réglages.
   */
  function extractRegs(rows, headerIndex, cols) {
    const regs = [];
    for (let i = headerIndex + 1; i < rows.length; i++) {
      const row = rows[i] || [];
      if (!row.some(v => String(v == null ? '' : v).trim() !== '')) continue;
      let place = readPlace(row, cols);
      let viaPayer = false;
      if (isEmptyPlace(place) && hasLocation({ ...cols.payer, payer: emptySet() })) {
        const p = readPlace(row, cols.payer);
        if (!isEmptyPlace(p)) { place = p; viaPayer = true; }
      }
      const country = norm(place.country);
      const waiting = cols.waitCols.some(c => isWaiting(row[c]));
      const cancelled = cols.statut >= 0 && /annul|rembours|cancel|refund/.test(norm(row[cols.statut]));
      regs.push({
        line: i + 1,
        cp: place.cp, cpPadded: place.cpPadded, city: place.city, address: place.address,
        foreign: !!country && !FRANCE.test(country),
        waiting, cancelled, viaPayer,
      });
    }
    return regs;
  }

  /** Colonnes de tarif où « attente » apparaît au moins une fois (pour l'afficher). */
  function waitingColumnsUsed(rows, headerIndex, cols) {
    return cols.waitCols.filter(c => rows.slice(headerIndex + 1).some(r => isWaiting((r || [])[c])));
  }

  /** « Liste d'attente semi-marathon » oui ; un lien de billet (qui peut contenir le nom du formulaire) non. */
  function isWaiting(value) {
    const v = String(value == null ? '' : value).trim();
    return !/^https?:\/\//i.test(v) && /\battente\b/.test(norm(v));
  }

  /* ------------------------------------------------------------ communes */

  /** Champs demandés à geo.api.gouv.fr pour résoudre une commune (l'EPCI sert à la vue par intercommunalité). */
  const GEO_FIELDS = 'nom,code,centre,codeDepartement,population,codeEpci,epci';

  /** Réponse de geo.api.gouv.fr → commune compacte. */
  function toCommune(c) {
    if (!c || !c.centre || !c.centre.coordinates) return null;
    const epci = c.epci || {};
    return {
      id: c.code, nom: c.nom, dept: c.codeDepartement || '',
      population: c.population || 0,
      epci: c.codeEpci || epci.code || '', epciNom: epci.nom || '',
      lng: c.centre.coordinates[0], lat: c.centre.coordinates[1],
    };
  }

  /**
   * Index local des communes (data/communes.json, écrit par outils/donnees-geo.mjs).
   * Il répond comme l'API Géo, avec les mêmes objets : la résolution ne change pas,
   * mais rien ne part sur le réseau et la réponse est immédiate.
   *   geo.postcode(cp)    → communes de ce code postal (tableau, vide s'il est inconnu)
   *   geo.name(nom)       → communes dont le nom normalisé est le même
   *   geo.commune(code)   → commune d'un code INSEE, ou null
   *   geo.epciDept(code)  → un département de l'intercommunalité (pour trouver son fichier de contours)
   *   geo.epciNom(code)   → nom de l'intercommunalité
   */
  function localGeo(data) {
    const byCode = new Map(), byCp = new Map(), byName = new Map(), epciDept = new Map();
    const epciNoms = (data && data.epcis) || {};
    const push = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
    for (const row of (data && data.communes) || []) {
      const [code, nom, cps, lng, lat, dept, population, epci] = row;
      const c = { code, nom, centre: { type: 'Point', coordinates: [lng, lat] }, codeDepartement: dept, population: population || 0 };
      if (epci) {
        c.codeEpci = epci;
        c.epci = { code: epci, nom: epciNoms[epci] || '' };
        if (!epciDept.has(epci)) epciDept.set(epci, dept);
      }
      byCode.set(code, c);
      for (const cp of String(cps || '').split(' ')) if (cp) push(byCp, cp, c);
      push(byName, norm(nom), c);
    }
    return {
      size: byCode.size,
      postcode: cp => (byCp.get(String(cp)) || []).slice(),
      name: n => (byName.get(norm(n)) || []).slice(),
      commune: code => byCode.get(code) || null,
      epciDept: code => epciDept.get(code) || '',
      epciNom: code => epciNoms[code] || '',
    };
  }

  /** Comparaison simple et déterministe (la même qu'en Python : ordre des caractères). */
  function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

  /** Clé du plus gros total d'un dictionnaire { clé: total } ; à égalité, la plus petite clé. */
  function topKey(totals) {
    return Object.keys(totals).sort((a, b) => (totals[b] - totals[a]) || cmp(a, b))[0];
  }

  /** Homonymes exacts (après normalisation) d'un nom cherché. */
  function exactHomonyms(list, name) {
    const n = norm(name);
    return (list || []).map(toCommune).filter(c => c && norm(c.nom) === n);
  }

  function mentions(text, nom) {
    return (' ' + norm(text) + ' ').indexOf(' ' + norm(nom) + ' ') >= 0;
  }

  /** Commune la plus probable parmi celles d'un code postal, d'après le texte écrit. */
  function pickByText(candidates, reg) {
    // 1. Nom de commune écrit dans le champ ville (ou après le code postal).
    const inCity = candidates.filter(c => reg.city && mentions(reg.city, c.nom));
    if (inCity.length) return { place: longest(inCity), how: 'cp-ville' };
    // 1 bis. Nom abrégé : « Tournon » pour Tournon-sur-Rhône, s'il n'y a qu'une commune possible.
    const typedName = norm(reg.city);
    if (typedName.length >= 4 && !/^(saint|sainte|le|la|les)$/.test(typedName)) {
      const starts = candidates.filter(c => norm(c.nom).startsWith(typedName + ' '));
      if (starts.length === 1) return { place: starts[0], how: 'cp-ville' };
    }
    // 2. Dans l'adresse : la mention la plus à droite (la commune suit la rue).
    const addr = ' ' + norm(reg.address) + ' ';
    let best = null, bestPos = -1;
    for (const c of candidates) {
      const pos = addr.lastIndexOf(' ' + norm(c.nom) + ' ');
      if (pos < 0) continue;
      if (pos > bestPos || (pos === bestPos && c.nom.length > best.nom.length)) { best = c; bestPos = pos; }
    }
    if (best) return { place: best, how: 'cp-adresse' };
    // 3. Petite faute de frappe dans la ville, limitée aux communes de ce code postal.
    const typed = norm(reg.city).replace(/ /g, '');
    if (typed.length >= 4) {
      const scored = candidates
        .map(c => ({ c, d: levenshtein(typed, norm(c.nom).replace(/ /g, '')) }))
        .sort((a, b) => a.d - b.d);
      const max = typed.length >= 8 ? 2 : 1;
      if (scored.length && scored[0].d <= max && (scored.length === 1 || scored[1].d > scored[0].d)) {
        return { place: scored[0].c, how: 'cp-approx' };
      }
    }
    return null;
  }

  function longest(list) {
    return list.reduce((a, b) => (b.nom.length > a.nom.length ? b : a));
  }

  /**
   * Code postal partagé sans commune écrite : un « secteur » au barycentre pondéré par la population.
   * Il garde la liste de ses communes (noms et codes INSEE, de la plus peuplée à la moins peuplée).
   * Département et intercommunalité : ceux qui réunissent le plus d'habitants de ses communes
   * (à égalité, le plus petit code).
   */
  function sector(cp, candidates) {
    const w = c => Math.max(c.population, 1);
    const total = candidates.reduce((s, c) => s + w(c), 0);
    const byPop = candidates.slice().sort((a, b) => b.population - a.population);
    const depts = {}, epcis = {}, epciNames = {};
    for (const c of candidates) {
      depts[c.dept] = (depts[c.dept] || 0) + w(c);
      if (c.epci) { epcis[c.epci] = (epcis[c.epci] || 0) + w(c); epciNames[c.epci] = c.epciNom || ''; }
    }
    const epci = topKey(epcis) || '';
    return {
      id: 'cp:' + cp,
      nom: 'Secteur ' + cp,
      dept: topKey(depts),
      population: total,
      communes: byPop.map(c => c.nom),
      codes: byPop.map(c => c.id),
      epci, epciNom: epci ? epciNames[epci] : '',
      lng: candidates.reduce((s, c) => s + c.lng * w(c), 0) / total,
      lat: candidates.reduce((s, c) => s + c.lat * w(c), 0) / total,
    };
  }

  /** Nom de commune utilisable pour une recherche par nom seul, ou '' (rue, lieu-dit chiffré…). */
  function nameQuery(reg) {
    const city = cleanCity(reg.city);
    const n = norm(city);
    if (n.length < 2 || STREET_RE.test(n)) return '';
    return n;
  }

  /**
   * Commune d'une inscription. `geo` répond de façon synchrone depuis un cache :
   *   geo.postcode(cp) → communes du code postal, null (erreur réseau) ou undefined (pas encore demandé)
   *   geo.name(nom)    → homonymes exacts, null ou undefined
   * Renvoie { status: 'found', place, how } | { status: 'need', kind, key } | { status: 'unresolved', reason }.
   */
  function locate(reg, geo, opts) {
    const preferDept = opts && opts.preferDept;
    if (reg.foreign) return { status: 'unresolved', reason: 'etranger' };
    let networkError = false;

    if (reg.cp) {
      const cands = geo.postcode(reg.cp);
      if (cands === undefined) return { status: 'need', kind: 'cp', key: reg.cp };
      if (cands === null) networkError = true;
      else if (cands.length === 1) return { status: 'found', place: cands[0], how: 'cp' };
      else if (cands.length > 1) {
        const hit = pickByText(cands, reg);
        if (hit) return { status: 'found', place: hit.place, how: hit.how };
        return { status: 'found', place: sector(reg.cp, cands), how: 'secteur' };
      }
    } else if (reg.cpPadded) {
      // Code à 4 chiffres : on ne le complète que si la ville écrite le confirme
      // (sinon « 1000 Bruxelles » deviendrait Bourg-en-Bresse, 01000).
      const cands = geo.postcode(reg.cpPadded);
      if (cands === undefined) return { status: 'need', kind: 'cp', key: reg.cpPadded };
      if (cands && cands.length) {
        const hit = pickByText(cands, reg);
        if (hit) return { status: 'found', place: hit.place, how: 'cp-complete' };
      }
    }

    const q = nameQuery(reg);
    if (!q) {
      if (networkError) return { status: 'unresolved', reason: 'reseau' };
      if (reg.cp) return { status: 'unresolved', reason: 'cp-inconnu' };
      return { status: 'unresolved', reason: reg.city || reg.address || reg.cpPadded ? 'illisible' : 'vide' };
    }
    const homs = geo.name(q);
    if (homs === undefined) return { status: 'need', kind: 'name', key: q };
    if (homs === null) return { status: 'unresolved', reason: 'reseau' };
    if (!homs.length) return { status: 'unresolved', reason: networkError ? 'reseau' : 'nom-inconnu' };
    // Homonymes : le département principal de l'événement d'abord, puis la plus peuplée.
    const sorted = homs.slice().sort((a, b) =>
      ((a.dept !== preferDept) - (b.dept !== preferDept)) || (b.population - a.population));
    return { status: 'found', place: sorted[0], how: 'nom' };
  }

  /** Exécute `worker` sur chaque élément, `size` à la fois. */
  async function pool(items, worker, size) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(size || 6, items.length) }, async () => {
      while (next < items.length) { const k = next++; await worker(items[k], k); }
    });
    await Promise.all(lanes);
  }

  function dominantDept(results) {
    const counts = {};
    for (const r of results) {
      if (r.status === 'found' && r.how !== 'nom' && r.place.dept) counts[r.place.dept] = (counts[r.place.dept] || 0) + 1;
    }
    return topKey(counts) || '';
  }

  /**
   * Résout toutes les inscriptions. `api.postcode(cp)` et `api.name(nom)` renvoient
   * la réponse brute de geo.api.gouv.fr (tableau) ou lèvent une erreur.
   * Les codes postaux d'abord ; puis les noms seuls, en préférant le département
   * qui domine parmi les inscrits déjà placés.
   */
  async function resolveAll(regs, api, opts) {
    opts = opts || {};
    const cache = opts.cache || { cp: new Map(), name: new Map() };
    const geo = { postcode: cp => cache.cp.get(cp), name: n => cache.name.get(n) };
    const progress = opts.onProgress || function () {};
    const concurrency = opts.concurrency || 6;
    let done = 0, total = 0;

    async function fetchAll(kind, keys) {
      const todo = keys.filter(k => !(kind === 'cp' ? cache.cp : cache.name).has(k));
      total += todo.length;
      progress(done, total, kind);
      await pool(todo, async key => {
        let value = null;
        try {
          value = kind === 'cp'
            ? (await api.postcode(key)).map(toCommune).filter(Boolean)
            : exactHomonyms(await api.name(key), key);
        } catch (e) { value = null; }
        (kind === 'cp' ? cache.cp : cache.name).set(key, value);
        done++;
        progress(done, total, kind);
      }, concurrency);
    }

    const run = preferDept => regs.map(r => locate(r, geo, { preferDept }));
    const needs = (results, kind) =>
      [...new Set(results.filter(r => r.status === 'need' && r.kind === kind).map(r => r.key))];

    let results = run('');
    await fetchAll('cp', needs(results, 'cp'));
    results = run('');
    const preferDept = opts.preferDept || dominantDept(results);
    await fetchAll('name', needs(results, 'name'));
    results = run(preferDept);
    return { results, preferDept, cache };
  }

  /* ------------------------------------------------------------ agrégats */

  function haversineKm(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
  }

  const round4 = x => Math.round(x * 1e4) / 1e4;

  /**
   * Inscriptions + résultats → communes et effectifs (aucune donnée personnelle).
   * settings : { excludeWaiting, excludeCancelled }.
   */
  function aggregate(regs, results, settings) {
    settings = settings || {};
    const excluded = { attente: 0, annule: 0 };
    const byId = new Map();
    const unresolved = new Map();
    let participants = 0, located = 0, viaPayer = 0, foreign = 0;
    regs.forEach((reg, i) => {
      if (reg.waiting && settings.excludeWaiting !== false) { excluded.attente++; return; }
      if (reg.cancelled && settings.excludeCancelled !== false) { excluded.annule++; return; }
      participants++;
      const r = results[i];
      if (!r || r.status !== 'found') {
        if (reg.foreign) foreign++;
        const cpShown = reg.cp || (reg.cpPadded ? reg.cpPadded.slice(1) : '');
        const label = [cpShown, reg.city].filter(Boolean).join(' ') || (reg.address ? 'Adresse sans code postal ni commune' : 'Aucun lieu');
        const reason = r ? r.reason : 'vide';
        const key = reason + '|' + label;
        const u = unresolved.get(key) || { label, reason, count: 0 };
        u.count++;
        unresolved.set(key, u);
        return;
      }
      located++;
      if (reg.viaPayer) viaPayer++;
      const p = r.place;
      const c = byId.get(p.id) || placeEntry(p);
      c.count++;
      byId.set(p.id, c);
    });
    const communes = [...byId.values()].sort(byCount);
    return {
      rows: regs.length, participants, located, viaPayer, foreign, excluded,
      unresolved: [...unresolved.values()].sort((a, b) => b.count - a.count),
      communes,
    };
  }

  /**
   * Commune ou secteur tel qu'il apparaît dans la carte (et dans le JSON) :
   * `insee` est le code de la commune, ou la liste des codes des communes du secteur.
   */
  function placeEntry(p) {
    const e = {
      id: p.id, nom: p.nom, dept: p.dept || '',
      insee: p.codes ? p.codes.slice() : p.id,
      epci: p.epci || '', epciNom: p.epciNom || '',
      lng: round4(p.lng), lat: round4(p.lat), count: 0,
    };
    if (p.communes) e.communes = p.communes.slice();
    return e;
  }

  /** Effectif décroissant, puis nom (sans accents), puis nom exact : le même ordre qu'en Python. */
  function byCount(a, b) {
    return (b.count - a.count) || cmp(norm(a.nom), norm(b.nom)) || cmp(a.nom, b.nom);
  }

  function isSector(c) { return Array.isArray(c.communes); }

  /** Effectifs par département, à partir des communes. */
  function departements(communes) {
    const m = new Map();
    for (const c of communes) m.set(c.dept, (m.get(c.dept) || 0) + c.count);
    return [...m.entries()]
      .map(([code, count]) => ({ code, nom: DEPARTEMENTS[code] || '', count }))
      .sort((a, b) => (b.count - a.count) || cmp(a.code, b.code));
  }

  /**
   * Effectifs par intercommunalité (EPCI). Un secteur compte entièrement pour l'EPCI
   * qui réunit le plus d'habitants de ses communes (voir sector()). Les communes
   * sans EPCI (quelques îles) n'y figurent pas : la carte les montre seules.
   */
  function epcis(communes) {
    const m = new Map();
    for (const c of communes) {
      if (!c.epci) continue;
      const e = m.get(c.epci) || { code: c.epci, nom: '', count: 0 };
      if (!e.nom && c.epciNom) e.nom = c.epciNom;
      e.count += c.count;
      m.set(c.epci, e);
    }
    return [...m.values()].sort((a, b) => (b.count - a.count) || cmp(a.code, b.code));
  }

  /** Code INSEE → secteurs qui couvrent cette commune (une commune peut avoir plusieurs codes postaux). */
  function sectorsByCommune(communes) {
    const m = new Map();
    for (const c of communes) {
      if (!isSector(c) || !Array.isArray(c.insee)) continue;
      for (const code of c.insee) {
        if (!m.has(code)) m.set(code, []);
        m.get(code).push(c);
      }
    }
    return m;
  }

  /** Au moins une inscription porte un lieu (code postal, ville ou adresse) ? */
  function hasAnyPlace(regs) {
    return (regs || []).some(r => r.cp || r.cpPadded || r.city || r.address);
  }

  const ADD_FIELD = "Pour tes prochaines inscriptions, ajoute un champ « Code postal » à ton formulaire HelloAsso.";

  /**
   * Pourquoi ce fichier ne peut donner aucune carte (message à afficher), ou null.
   * `header` : résultat de findHeader() (null si aucune colonne de lieu reconnue).
   */
  function placeProblem(header, regs) {
    if (!header) {
      return {
        kind: 'colonnes',
        message: "Ce fichier n'a aucune colonne de code postal, de ville ou d'adresse, ni pour les participants " +
          "ni pour le payeur : la carte ne peut placer personne. Si ces informations sont dans une colonne " +
          'au nom inhabituel, choisis-la à la main. ' + ADD_FIELD,
      };
    }
    if (!regs || !regs.length) return { kind: 'lignes', message: "Aucune ligne de participant sous l'en-tête de ce fichier." };
    if (!hasAnyPlace(regs)) {
      return {
        kind: 'vide',
        message: 'Les colonnes de lieu de ce fichier sont vides : aucun participant (ni payeur) ' +
          "n'a de code postal, de ville ou d'adresse, il n'y a donc rien à placer sur la carte. " + ADD_FIELD,
      };
    }
    return null;
  }

  /* ------------------------------------------------------------ classes de couleur */

  // Bornes « rondes » : 1, 2, 3, 5, 10, 15, 20, 30, 50, 100, 150…
  const NICE = [1, 1.5, 2, 3, 5];

  /** Nombre rond le plus proche de x, en échelle logarithmique. */
  function niceNumber(x) {
    if (!(x > 1)) return 1;
    let best = 1, gap = Infinity;
    const k0 = Math.floor(Math.log10(x));
    for (let k = Math.max(0, k0 - 1); k <= k0 + 1; k++) {
      for (const step of NICE) {
        const v = Math.round(step * Math.pow(10, k) * 10) / 10;
        if (!Number.isInteger(v)) continue;
        const d = Math.abs(Math.log(v / x));
        if (d < gap) { gap = d; best = v; }
      }
    }
    return best;
  }

  /**
   * Bornes basses des classes de couleur d'un niveau (départements, intercommunalités
   * ou communes), calculées sur tous les effectifs de ce niveau, donc stables tant
   * qu'on y reste. Peu de valeurs différentes : une classe par valeur. Sinon
   * `n` classes en progression géométrique entre le plus petit et le plus grand
   * effectif, arrondies à des nombres ronds (les effectifs sont très inégaux :
   * beaucoup de 1, quelques gros). Une classe peut rester vide.
   */
  function classBreaks(values, n) {
    n = n || 5;
    const vals = (values || []).filter(v => v > 0);
    if (!vals.length) return [];
    let lo = Infinity, hi = 0;
    for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi - lo + 1 <= n) return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
    const breaks = [lo];
    for (let i = 1; i < n; i++) {
      const v = niceNumber(lo * Math.pow(hi / lo, i / n));
      if (v > breaks[breaks.length - 1] && v <= hi) breaks.push(v);
    }
    return breaks;
  }

  /** Indice de la classe d'un effectif (-1 s'il est sous la première borne). */
  function classOf(value, breaks) {
    let k = -1;
    for (let i = 0; i < breaks.length; i++) if (value >= breaks[i]) k = i;
    return k;
  }

  /** Teinte (0 à steps-1) d'une classe : les classes s'étalent sur toute la palette. */
  function shadeOf(k, count, steps) {
    steps = steps || 5;
    if (k < 0) return -1;
    if (count <= 1) return Math.floor(steps / 2);
    return Math.round((k * (steps - 1)) / (count - 1));
  }

  /** Libellés des classes : « 1 », « 2 à 4 », … jusqu'au plus grand effectif du niveau. */
  function classLabels(breaks, max) {
    const f = n => n.toLocaleString('fr-FR');
    return breaks.map((b, i) => {
      const top = i + 1 < breaks.length ? breaks[i + 1] - 1 : Math.max(max || b, b);
      return top > b ? f(b) + ' à ' + f(top) : f(b);
    });
  }

  /* ------------------------------------------------------------ géométrie */

  function polygonsOf(g) {
    if (!g) return [];
    if (g.type === 'Polygon') return [g.coordinates];
    if (g.type === 'MultiPolygon') return g.coordinates;
    return [];
  }

  /** Emprise [[ouest, sud], [est, nord]] d'une ou plusieurs géométries, ou null. */
  function bbox() {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const g of arguments) {
      for (const poly of polygonsOf(g)) {
        for (const [x, y] of poly[0] || []) {
          if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y;
        }
      }
    }
    return isFinite(w) ? [[w, s], [e, n]] : null;
  }

  function ringArea(r) {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
    return a / 2;
  }

  /** Au plus `max` points par anneau : la position de l'étiquette n'a pas besoin de plus. */
  function thin(ring, max) {
    if (ring.length <= max) return ring;
    const step = Math.ceil(ring.length / max);
    const out = ring.filter((_, i) => i % step === 0);
    out.push(ring[0]);
    return out;
  }

  function segDist2(px, py, a, b) {
    let x = a[0], y = a[1], dx = b[0] - x, dy = b[1] - y;
    if (dx || dy) {
      const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
      if (t > 1) { x = b[0]; y = b[1]; } else if (t > 0) { x += dx * t; y += dy * t; }
    }
    dx = px - x; dy = py - y;
    return dx * dx + dy * dy;
  }

  /** Distance signée d'un point au bord d'un polygone (positive dedans). */
  function polygonDistance(x, y, rings) {
    let inside = false, min = Infinity;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i], b = ring[j];
        if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
        min = Math.min(min, segDist2(x, y, a, b));
      }
    }
    return (inside ? 1 : -1) * Math.sqrt(min);
  }

  /**
   * Point le plus éloigné des bords (« pôle d'inaccessibilité », d'après l'algorithme
   * polylabel de Mapbox) : là où un chiffre tient le mieux, même dans une commune en croissant.
   */
  function poleOfInaccessibility(rings, precision) {
    const outer = rings[0];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of outer) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    const size = Math.min(x1 - x0, y1 - y0);
    if (!(size > 0)) return [x0, y0];
    const cell = (x, y, h) => { const d = polygonDistance(x, y, rings); return { x, y, h, d, max: d + h * Math.SQRT2 }; };
    const queue = [];
    for (let x = x0; x < x1; x += size) for (let y = y0; y < y1; y += size) queue.push(cell(x + size / 2, y + size / 2, size / 2));
    // Départ : le centre de gravité s'il est dedans, sinon le centre de l'emprise.
    let a = 0, cx = 0, cy = 0;
    for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
      const p = outer[i], q = outer[j], f = p[0] * q[1] - q[0] * p[1];
      cx += (p[0] + q[0]) * f; cy += (p[1] + q[1]) * f; a += f * 3;
    }
    let best = a ? cell(cx / a, cy / a, 0) : cell(outer[0][0], outer[0][1], 0);
    const mid = cell((x0 + x1) / 2, (y0 + y1) / 2, 0);
    if (mid.d > best.d) best = mid;
    for (let guard = 0; queue.length && guard < 4000; guard++) {
      let k = 0;
      for (let i = 1; i < queue.length; i++) if (queue[i].max > queue[k].max) k = i;
      const c = queue[k];
      queue[k] = queue[queue.length - 1];
      queue.pop();
      if (c.d > best.d) best = c;
      if (c.max - best.d <= precision) continue;
      const h = c.h / 2;
      queue.push(cell(c.x - h, c.y - h, h), cell(c.x + h, c.y - h, h), cell(c.x - h, c.y + h, h), cell(c.x + h, c.y + h, h));
    }
    return [best.x, best.y];
  }

  /** Où poser le chiffre d'un territoire : dans son plus grand morceau, loin des bords. */
  function labelPoint(g) {
    let best = null, area = 0;
    for (const poly of polygonsOf(g)) {
      const a = poly[0] ? Math.abs(ringArea(poly[0])) : 0;
      if (a > area) { area = a; best = poly; }
    }
    if (!best) return null;
    const box = bbox({ type: 'Polygon', coordinates: best });
    const k = Math.cos((((box[0][1] + box[1][1]) / 2) * Math.PI) / 180) || 1;
    const rings = best.map(r => thin(r, 400).map(([x, y]) => [x * k, y]));
    const span = Math.max((box[1][0] - box[0][0]) * k, box[1][1] - box[0][1]);
    const [x, y] = poleOfInaccessibility(rings, span / 60);
    return [Math.round((x / k) * 1e5) / 1e5, Math.round(y * 1e5) / 1e5];
  }

  /** Distances au lieu de l'événement : la plus lointaine, la médiane (par participant). */
  function distances(communes, venue) {
    if (!venue || !communes.length) return null;
    const list = communes.map(c => ({ c, km: haversineKm(venue, c) })).sort((a, b) => a.km - b.km);
    const total = list.reduce((s, x) => s + x.c.count, 0);
    let seen = 0, median = 0, within = 0;
    for (const x of list) {
      if (seen < total / 2 && seen + x.c.count >= total / 2) median = x.km;
      seen += x.c.count;
      if (x.km <= 30) within += x.c.count;
    }
    const far = list[list.length - 1];
    return { farthest: { nom: far.c.nom, dept: far.c.dept, km: far.km }, median, within30: within, total };
  }

  /* ------------------------------------------------------------ partage */

  const FORMAT = 'carte-participants-helloasso';
  const VERSION = 2;
  const INSEE_RE = /^(\d{5}|2[AB]\d{3})$/;

  /** Carte agrégée, sans donnée personnelle, rechargeable par la page. */
  function toShare(summary, meta) {
    meta = meta || {};
    return {
      format: FORMAT,
      version: VERSION,
      title: meta.title || '',
      generatedAt: meta.generatedAt || new Date().toISOString().slice(0, 10),
      venue: meta.venue ? { name: meta.venue.name || '', lng: round4(meta.venue.lng), lat: round4(meta.venue.lat) } : null,
      totals: {
        participants: summary.participants,
        located: summary.located,
        unresolved: summary.participants - summary.located,
        excluded: { ...summary.excluded },
      },
      communes: summary.communes.map(c => {
        const e = {
          id: c.id, nom: c.nom, dept: c.dept,
          insee: Array.isArray(c.insee) ? c.insee.slice() : (c.insee || ''),
          epci: c.epci || '', lng: c.lng, lat: c.lat, count: c.count,
        };
        if (isSector(c)) e.communes = c.communes.slice();
        return e;
      }),
      departements: departements(summary.communes),
      epcis: epcis(summary.communes),
    };
  }

  /** Lit une carte partagée ; lève une erreur lisible si le fichier n'en est pas une. */
  function fromShare(obj) {
    if (!obj || obj.format !== FORMAT) throw new Error("Ce fichier JSON n'est pas une carte exportée par cet outil.");
    // Version 1 : sans codes INSEE de secteur ni EPCI ; la page les retrouve avec les contours.
    if (obj.version !== 1 && obj.version !== VERSION) throw new Error('Version de carte non prise en charge : ' + obj.version + '.');
    const num = v => (typeof v === 'number' && isFinite(v) ? v : NaN);
    const epciNames = new Map((Array.isArray(obj.epcis) ? obj.epcis : []).map(e => [String(e.code), String(e.nom || '')]));
    const communes = (obj.communes || []).map(c => {
      const id = String(c.id || c.nom);
      const sector = Array.isArray(c.communes);
      // null : EPCI inconnu (carte de version 1) ; '' : commune sans intercommunalité.
      const epci = typeof c.epci === 'string' ? c.epci : null;
      const e = {
        id, nom: String(c.nom || ''), dept: String(c.dept || ''),
        insee: sector
          ? (Array.isArray(c.insee) ? c.insee.map(String).filter(x => INSEE_RE.test(x)) : [])
          : (typeof c.insee === 'string' && INSEE_RE.test(c.insee) ? c.insee : INSEE_RE.test(id) ? id : ''),
        epci, epciNom: (epci && epciNames.get(epci)) || '',
        lng: num(c.lng), lat: num(c.lat), count: Math.max(0, Math.round(num(c.count))) || 0,
      };
      if (sector) e.communes = c.communes.map(String);
      return e;
    }).filter(c => c.nom && isFinite(c.lng) && isFinite(c.lat) && c.count > 0);
    if (!communes.length) throw new Error('Cette carte ne contient aucune commune.');
    const t = obj.totals || {};
    const located = communes.reduce((s, c) => s + c.count, 0);
    const participants = Math.max(located, num(t.participants) || 0);
    const venue = obj.venue && isFinite(num(obj.venue.lng)) && isFinite(num(obj.venue.lat))
      ? { name: String(obj.venue.name || ''), lng: obj.venue.lng, lat: obj.venue.lat } : null;
    return {
      title: String(obj.title || ''),
      generatedAt: String(obj.generatedAt || ''),
      venue,
      summary: {
        rows: participants, participants, located, viaPayer: 0, foreign: 0,
        excluded: { attente: (t.excluded && t.excluded.attente) || 0, annule: (t.excluded && t.excluded.annule) || 0 },
        unresolved: participants > located ? [{ label: 'non localisés (détail non partagé)', reason: 'partage', count: participants - located }] : [],
        communes: communes.sort(byCount),
      },
    };
  }

  /* ------------------------------------------------------------ départements */

  const DEPARTEMENTS = {
    '01': 'Ain', '02': 'Aisne', '03': 'Allier', '04': 'Alpes-de-Haute-Provence', '05': 'Hautes-Alpes',
    '06': 'Alpes-Maritimes', '07': 'Ardèche', '08': 'Ardennes', '09': 'Ariège', '10': 'Aube', '11': 'Aude',
    '12': 'Aveyron', '13': 'Bouches-du-Rhône', '14': 'Calvados', '15': 'Cantal', '16': 'Charente',
    '17': 'Charente-Maritime', '18': 'Cher', '19': 'Corrèze', '21': "Côte-d'Or", '22': "Côtes-d'Armor",
    '23': 'Creuse', '24': 'Dordogne', '25': 'Doubs', '26': 'Drôme', '27': 'Eure', '28': 'Eure-et-Loir',
    '29': 'Finistère', '2A': 'Corse-du-Sud', '2B': 'Haute-Corse', '30': 'Gard', '31': 'Haute-Garonne',
    '32': 'Gers', '33': 'Gironde', '34': 'Hérault', '35': 'Ille-et-Vilaine', '36': 'Indre', '37': 'Indre-et-Loire',
    '38': 'Isère', '39': 'Jura', '40': 'Landes', '41': 'Loir-et-Cher', '42': 'Loire', '43': 'Haute-Loire',
    '44': 'Loire-Atlantique', '45': 'Loiret', '46': 'Lot', '47': 'Lot-et-Garonne', '48': 'Lozère',
    '49': 'Maine-et-Loire', '50': 'Manche', '51': 'Marne', '52': 'Haute-Marne', '53': 'Mayenne',
    '54': 'Meurthe-et-Moselle', '55': 'Meuse', '56': 'Morbihan', '57': 'Moselle', '58': 'Nièvre', '59': 'Nord',
    '60': 'Oise', '61': 'Orne', '62': 'Pas-de-Calais', '63': 'Puy-de-Dôme', '64': 'Pyrénées-Atlantiques',
    '65': 'Hautes-Pyrénées', '66': 'Pyrénées-Orientales', '67': 'Bas-Rhin', '68': 'Haut-Rhin', '69': 'Rhône',
    '70': 'Haute-Saône', '71': 'Saône-et-Loire', '72': 'Sarthe', '73': 'Savoie', '74': 'Haute-Savoie',
    '75': 'Paris', '76': 'Seine-Maritime', '77': 'Seine-et-Marne', '78': 'Yvelines', '79': 'Deux-Sèvres',
    '80': 'Somme', '81': 'Tarn', '82': 'Tarn-et-Garonne', '83': 'Var', '84': 'Vaucluse', '85': 'Vendée',
    '86': 'Vienne', '87': 'Haute-Vienne', '88': 'Vosges', '89': 'Yonne', '90': 'Territoire de Belfort',
    '91': 'Essonne', '92': 'Hauts-de-Seine', '93': 'Seine-Saint-Denis', '94': 'Val-de-Marne', '95': "Val-d'Oise",
    '971': 'Guadeloupe', '972': 'Martinique', '973': 'Guyane', '974': 'La Réunion', '976': 'Mayotte',
  };

  return {
    norm, levenshtein, decodeText, sniffSeparator, parseCSV,
    detectColumns, findHeader, extractRegs, waitingColumnsUsed, isWaiting, cleanCity, hasAnyPlace, placeProblem,
    toCommune, exactHomonyms, localGeo, mentions, sector, topKey, nameQuery, locate, resolveAll, pool,
    haversineKm, aggregate, isSector, departements, epcis, sectorsByCommune, distances, toShare, fromShare,
    niceNumber, classBreaks, classOf, shadeOf, classLabels,
    bbox, labelPoint, polygonDistance,
    DEPARTEMENTS, FORMAT, VERSION, GEO_FIELDS,
  };
});
