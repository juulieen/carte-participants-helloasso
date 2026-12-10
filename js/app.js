/*
 * Carte des participants — interface : fichier, carte, classements, exports.
 * La logique de lecture et de résolution est dans resolve.js (testée sous Node).
 *
 * La carte ne montre que des aplats : chaque territoire est teinté selon son
 * nombre de participants. Le niveau dépend du zoom (départements, puis
 * intercommunalités, puis communes) ; la commune est l'unité la plus fine,
 * aucun participant n'est jamais dessiné comme un point.
 */
(function () {
  'use strict';

  const R = window.Resolve;
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const narrow = window.matchMedia('(max-width: 899px)');
  const darkScheme = window.matchMedia('(prefers-color-scheme: dark)');

  /* ------------------------------------------------------------ réglages */

  const STYLES = {
    light: 'https://tiles.openfreemap.org/styles/positron',
    dark: 'https://tiles.openfreemap.org/styles/dark',
  };
  const CUSTOM_STYLE = httpUrl(params.get('style'));
  const GEO_API = 'https://geo.api.gouv.fr';
  // Index des communes et contours servis avec la page (outils/donnees-geo.mjs).
  const LOCAL = { index: 'data/communes.json', contours: 'data/contours' };
  const GEOCODER = 'https://data.geopf.fr/geocodage';
  const FRANCE = [[-5.3, 41.3], [9.7, 51.2]];
  const DEMO = {
    file: 'demo/participants-demo.csv',
    title: 'Les Foulées imaginaires 2027 (démonstration)',
    venue: { name: 'Champ de Mars, Valence', lng: 4.8887, lat: 44.9306 },
  };
  const EMPTY = { type: 'FeatureCollection', features: [] };
  const REASONS = {
    'nom-inconnu': 'commune introuvable (lieu-dit, faute de frappe ?)',
    'cp-inconnu': 'code postal inconnu',
    'etranger': "à l'étranger",
    'illisible': 'lieu illisible',
    'vide': '',
    'reseau': 'API Géo injoignable',
    'partage': '',
  };
  const LOCALE = {
    'AttributionControl.ToggleAttribution': 'Afficher ou masquer les crédits',
    'NavigationControl.ZoomIn': 'Zoomer',
    'NavigationControl.ZoomOut': 'Dézoomer',
    'NavigationControl.ResetBearing': 'Réorienter vers le nord',
    'Map.Title': 'Carte',
    'CooperativeGesturesHandler.WindowsHelpText': 'Ctrl + molette pour zoomer sur la carte',
    'CooperativeGesturesHandler.MacHelpText': '⌘ + molette pour zoomer sur la carte',
    'CooperativeGesturesHandler.MobileHelpText': 'Deux doigts pour déplacer la carte',
  };

  // Niveaux de la carte. On passe des départements aux intercommunalités vers
  // l'échelle d'une région, puis aux communes vers celle d'un département.
  const Z_EPCI = 6.5;
  const Z_COMMUNE = 8.5;
  const LEVELS = {
    dept: { title: 'par département', one: 'département', next: 'ses intercommunalités' },
    epci: { title: 'par intercommunalité', one: 'intercommunalité', next: 'ses communes' },
    commune: { title: 'par commune', one: 'commune' },
  };
  const FILL_OPACITY = 0.88;
  const CONTOUR_LANES = 8; // requêtes de contours en parallèle

  /* ------------------------------------------------------------ état */

  const state = {
    mode: 'vide',            // 'vide' | 'fichier' | 'partage'
    fileName: '',
    rows: null,
    header: null,            // { index, columns }
    regs: [],
    results: [],
    settings: { excludeWaiting: true, excludeCancelled: true },
    summary: null,
    sharedMeta: null,
    venue: null,
    title: '',
    showAll: { communes: false, depts: false },
    picking: false,
  };
  const geoCache = { cp: new Map(), name: new Map() };

  /* ------------------------------------------------------------ outils */

  function httpUrl(value) {
    if (!value) return '';
    try { const u = new URL(value, location.href); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch (e) { return ''; }
  }
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Math.round(n).toLocaleString('fr-FR');
  const plural = (n, one, many) => (n > 1 ? many : one);
  const participants = n => `${fmt(n)} ${plural(n, 'participant', 'participants')}`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const slug = s => R.norm(s).replace(/ /g, '-').slice(0, 60) || 'carte-participants';
  const deptLabel = code => (R.DEPARTEMENTS[code] ? R.DEPARTEMENTS[code] + ' (' + code + ')' : code ? 'Département ' + code : 'Département inconnu');
  const animate = () => (motion.matches ? 0 : 900);
  const isSector = R.isSector;
  const sectorCp = c => c.id.replace(/^cp:/, '');

  async function getJSON(url, opts) {
    const tries = (opts && opts.tries) || 3;
    const timeout = (opts && opts.timeout) || 12000;
    let last = null;
    for (let i = 0; i < tries; i++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeout);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (res.ok) return await res.json();
        last = new Error('HTTP ' + res.status);
        if (res.status < 500 && res.status !== 429) break;
      } catch (e) {
        last = e;
      } finally {
        clearTimeout(timer);
      }
      await sleep(500 * (i + 1) * (i + 1));
    }
    throw last;
  }

  const remoteGeo = {
    postcode: cp => getJSON(`${GEO_API}/communes?codePostal=${encodeURIComponent(cp)}&fields=${R.GEO_FIELDS}&format=json`),
    name: n => getJSON(`${GEO_API}/communes?nom=${encodeURIComponent(n)}&fields=${R.GEO_FIELDS}&boost=population&limit=20&format=json`),
  };

  // L'index local répond tout de suite et rien ne quitte le navigateur. L'API Géo
  // (qui répond parfois en 8 à 10 secondes) ne sert que si l'index n'a pas pu se charger.
  let localIndex = null;
  function loadIndex() {
    if (!localIndex) {
      localIndex = getJSON(LOCAL.index, { tries: 2, timeout: 30000 })
        .then(R.localGeo)
        .catch(e => { console.warn('[index]', e && e.message); localIndex = null; return null; });
    }
    return localIndex;
  }
  const geoApi = {
    async postcode(cp) { const geo = await loadIndex(); return geo ? geo.postcode(cp) : remoteGeo.postcode(cp); },
    async name(n) { const geo = await loadIndex(); return geo ? geo.name(n) : remoteGeo.name(n); },
  };

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('chargement impossible de ' + src));
      document.head.appendChild(s);
    });
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /** Message en tête du panneau, avec au besoin un bouton d'action. */
  function showAlert(message, action) {
    const el = $('alerte');
    el.textContent = message;
    if (action) {
      const p = document.createElement('p');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.textContent = action.label;
      btn.addEventListener('click', action.run);
      p.appendChild(btn);
      el.appendChild(p);
    }
    el.hidden = false;
    $('panneau').scrollTo({ top: 0 });
    if (narrow.matches) window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 12 });
  }
  function hideAlert() { $('alerte').hidden = true; }

  /* ------------------------------------------------------------ thème */

  function themeChoice() { return document.documentElement.dataset.theme || 'auto'; }
  function effectiveTheme() {
    const t = themeChoice();
    return t === 'auto' ? (darkScheme.matches ? 'dark' : 'light') : t;
  }
  function styleUrl() { return CUSTOM_STYLE || STYLES[effectiveTheme()]; }

  function setTheme(choice) {
    const before = effectiveTheme();
    if (choice === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = choice;
    try { if (choice === 'auto') localStorage.removeItem('theme'); else localStorage.setItem('theme', choice); } catch (e) { /* stockage indisponible */ }
    $('theme').textContent = 'Thème : ' + ({ auto: 'automatique', light: 'clair', dark: 'sombre' }[choice]);
    if (effectiveTheme() !== before) restyleMap();
  }

  function restyleMap() {
    renderLegend();
    if (!map) return;
    if (CUSTOM_STYLE) { installLayers(); return; }
    map.setStyle(styleUrl(), { diff: false });
  }

  function palette() {
    const cs = getComputedStyle(document.documentElement);
    const v = name => cs.getPropertyValue(name).trim();
    return {
      paper: v('--paper'), surface: v('--surface'), ink: v('--ink'), muted: v('--muted'), rule: v('--rule-strong'),
      accent: v('--accent'), signal: v('--signal'),
      fills: [1, 2, 3, 4, 5].map(i => v('--c' + i)),
      inks: [1, 2, 3, 4, 5].map(i => v('--c' + i + '-ink')),
      sectorFill: v('--sector-fill'), sectorLine: v('--sector-line'),
    };
  }

  /* ------------------------------------------------------------ contours */

  // Départements : fichier servi avec la page. Intercommunalités et communes : fichiers
  // servis avec la page, un par département, chargés seulement s'ils servent ; l'API Géo
  // ne sert qu'en secours. Tout est gardé pour la session.
  const contours = {
    dept: new Map(),          // code → { nom, geometry, label, box }
    epci: new Map(),          // code EPCI → idem
    commune: new Map(),       // code INSEE → idem + epci, population
    postcode: new Map(),      // code postal → codes INSEE de ses communes (secteurs)
    failed: new Set(),        // 'epci:…', 'commune:…', 'cp:…'
  };

  function contourInfo(geometry, props) {
    return { ...props, geometry, label: R.labelPoint(geometry), box: R.bbox(geometry) };
  }

  for (const f of (window.ContoursDepartements || EMPTY).features) {
    contours.dept.set(f.properties.code, { nom: f.properties.nom, geometry: f.geometry, label: null, box: null });
  }
  function deptContour(code) {
    const d = contours.dept.get(code);
    if (d && !d.label) { d.label = R.labelPoint(d.geometry); d.box = R.bbox(d.geometry); }
    return d;
  }

  // Une « génération » par jeu de données : recharger un fichier repart de zéro sans
  // refaire les requêtes déjà en vol (elles finissent et remplissent le cache).
  const loading = { gen: 0, queue: [], keys: new Set(), inflight: new Map(), active: 0, done: 0, total: 0 };

  /** Codes INSEE des communes d'un secteur : ceux du JSON, sinon ceux de son code postal. */
  function sectorCodes(c) {
    if (Array.isArray(c.insee) && c.insee.length) return c.insee;
    return contours.postcode.get(sectorCp(c)) || [];
  }

  /** Lance le chargement de ce qui manque pour la carte en cours : EPCI, secteurs, communes. */
  function planContours() {
    loading.gen++;
    loading.queue = [];
    loading.keys = new Set();
    loading.done = 0;
    loading.total = 0;
    const s = state.summary;
    if (!s) { renderLegend(); return; }
    inferEpcis();
    for (const e of R.epcis(s.communes)) needEpci(e.code);
    for (const c of s.communes) if (c.epci === '' && !isSector(c) && c.insee) needCommune(c.insee);
    for (const c of s.communes) if (isSector(c)) needSector(c);
    for (const c of s.communes) if (!isSector(c) && c.insee) needCommune(c.insee);
    pump();
    renderLegend();
  }

  function enqueue(task) {
    const key = task.kind + ':' + task.code;
    if (loading.keys.has(key) || contours.failed.has(key)) return;
    loading.keys.add(key);
    loading.total++;
    const gen = loading.gen;
    const running = loading.inflight.get(key);
    if (running) running.then(() => settle(task, gen));
    else loading.queue.push({ ...task, gen });
  }

  function settle(task, gen) {
    if (gen !== loading.gen) return;
    loading.done++;
    afterTask(task);
    pump();
    scheduleRefresh();
  }
  function needEpci(code) { if (code && !contours.epci.has(code)) enqueue({ kind: 'epci', code }); }
  function needCommune(code) { if (code && !contours.commune.has(code)) enqueue({ kind: 'commune', code }); }
  function needSector(c) {
    const codes = sectorCodes(c);
    if (codes.length && codes.every(code => contours.commune.has(code))) return;
    if (contours.postcode.has(sectorCp(c))) { codes.forEach(needCommune); return; }
    enqueue({ kind: 'cp', code: sectorCp(c) });
  }

  function pump() {
    while (loading.active < CONTOUR_LANES && loading.queue.length) {
      const task = loading.queue.shift();
      const key = task.kind + ':' + task.code;
      const run = fetchContour(task);
      loading.inflight.set(key, run);
      run.then(() => { loading.inflight.delete(key); settle(task, task.gen); });
    }
  }

  // Contours d'un département (TopoJSON) : code → géométrie, ou null si le fichier manque.
  const deptShapes = new Map();
  function shapesOf(kind, dept) {
    const key = kind + '/' + dept;
    if (!deptShapes.has(key)) {
      deptShapes.set(key, getJSON(`${LOCAL.contours}/${key}.json`, { tries: 2, timeout: 30000 })
        .then(topo => {
          const fc = topojson.feature(topo, Object.values(topo.objects)[0]);
          return new Map(fc.features.map(f => [f.properties.c, f.geometry]));
        })
        .catch(e => { console.warn('[contours]', key, e && e.message); deptShapes.delete(key); return null; }));
    }
    return deptShapes.get(key);
  }

  /** Contours depuis les fichiers servis avec la page ; false s'il faut les demander à l'API Géo. */
  async function localContour(task) {
    const geo = await loadIndex();
    if (!geo || typeof topojson === 'undefined') return false;
    if (task.kind === 'epci') {
      const dept = geo.epciDept(task.code);
      const shapes = dept ? await shapesOf('epci', dept) : null;
      const geometry = shapes && shapes.get(task.code);
      if (!geometry) return false;
      contours.epci.set(task.code, contourInfo(geometry, { nom: geo.epciNom(task.code) }));
      return true;
    }
    const list = task.kind === 'commune' ? [geo.commune(task.code)].filter(Boolean) : geo.postcode(task.code);
    if (!list.length) return false;
    const found = [];
    for (const c of list) {
      const shapes = await shapesOf('communes', c.codeDepartement);
      const geometry = shapes && shapes.get(c.code);
      if (!geometry) return false;
      found.push({ type: 'Feature', geometry, properties: { code: c.code, nom: c.nom, codeEpci: c.codeEpci || '', population: c.population } });
    }
    found.forEach(storeCommune);
    if (task.kind === 'cp') contours.postcode.set(task.code, found.map(f => f.properties.code));
    return true;
  }

  async function fetchContour(task) {
    loading.active++;
    try {
      if (await localContour(task)) return;
      if (task.kind === 'epci') {
        const f = await getJSON(`${GEO_API}/epcis/${encodeURIComponent(task.code)}?format=geojson&geometry=contour`, { timeout: 30000, tries: 2 });
        contours.epci.set(task.code, contourInfo(f.geometry, { nom: f.properties.nom || '' }));
      } else if (task.kind === 'commune') {
        const f = await getJSON(`${GEO_API}/communes/${encodeURIComponent(task.code)}?format=geojson&geometry=contour&fields=nom,code,codeEpci`, { timeout: 30000, tries: 2 });
        storeCommune(f);
      } else {
        const fc = await getJSON(`${GEO_API}/communes?codePostal=${encodeURIComponent(task.code)}&format=geojson&geometry=contour&fields=nom,code,codeEpci,population`, { timeout: 30000, tries: 2 });
        const feats = (fc.features || []).filter(f => f.geometry);
        feats.forEach(storeCommune);
        contours.postcode.set(task.code, feats.map(f => f.properties.code));
      }
    } catch (e) {
      console.warn('[contours]', task.kind, task.code, e && e.message);
      contours.failed.add(task.kind + ':' + task.code);
    } finally {
      loading.active--;
    }
  }

  function storeCommune(f) {
    const p = f.properties || {};
    if (!f.geometry || !p.code) return;
    const known = contours.commune.get(p.code);
    if (known) { if (!known.population && p.population) known.population = p.population; return; }
    contours.commune.set(p.code, contourInfo(f.geometry, { nom: p.nom || '', epci: p.codeEpci || '', population: p.population || 0 }));
  }

  function afterTask(task) {
    const s = state.summary;
    if (!s) return;
    if (task.kind === 'cp') {
      // Un code du JSON absent de la réponse (commune fusionnée depuis…) : on le demande seul.
      for (const c of s.communes) if (isSector(c) && sectorCp(c) === task.code) sectorCodes(c).forEach(needCommune);
    }
    inferEpcis();
  }

  /**
   * Les cartes de version 1 n'ont ni l'EPCI des communes ni les codes des secteurs :
   * on les lit dans les contours, avec la même règle que resolve.js pour les secteurs.
   */
  function inferEpcis() {
    const s = state.summary;
    if (!s) return;
    for (const c of s.communes) {
      if (c.epci != null) continue;
      if (isSector(c)) {
        const cp = sectorCp(c);
        if (!contours.postcode.has(cp)) { if (contours.failed.has('cp:' + cp)) c.epci = ''; continue; }
        const totals = {};
        for (const code of sectorCodes(c)) {
          const k = contours.commune.get(code);
          if (k && k.epci) totals[k.epci] = (totals[k.epci] || 0) + Math.max(k.population, 1);
        }
        c.epci = R.topKey(totals) || '';
      } else {
        const k = contours.commune.get(c.insee);
        if (k) c.epci = k.epci;
        else if (!c.insee || contours.failed.has('commune:' + c.insee)) c.epci = '';
        else continue;
      }
      needEpci(c.epci);
    }
  }

  function retryContours() {
    contours.failed.clear();
    planContours();
  }

  /* ------------------------------------------------------------ territoires et classes */

  // Ce que la carte montre, recalculé à chaque changement de données ou de contours.
  const view = {
    territories: new Map(),            // 'dept:26', 'epci:200068781', 'commune:26362' → infobulle, emprise…
    classes: { dept: null, epci: null, commune: null }, // { breaks, labels, max }
    status: { epci: { ready: true }, commune: { ready: true } },
  };

  function classesFor(counts) {
    if (!counts.length) return null;
    const breaks = R.classBreaks(counts);
    const max = Math.max(...counts);
    return { breaks, labels: R.classLabels(breaks, max), max };
  }
  function shade(count, classes) {
    if (!classes || !count) return -1;
    return R.shadeOf(R.classOf(count, classes.breaks), classes.breaks.length);
  }

  /** Les sources GeoJSON de la carte et la table des territoires pour les infobulles. */
  function buildView() {
    const s = state.summary;
    const T = new Map();
    const out = { dept: [], epci: [], commune: [], sector: [], labels: { dept: [], epci: [], commune: [] } };
    view.territories = T;
    if (!s) {
      view.classes = { dept: null, epci: null, commune: null };
      view.status = { epci: { ready: true, done: 0, total: 0 }, commune: { ready: true, done: 0, total: 0 } };
      out.dept = [...contours.dept.entries()].map(([code, d]) => feature(d.geometry, { id: 'dept:' + code, count: 0, shade: -1 }));
      return out;
    }
    const total = s.located || 1;
    const pct = n => Math.round((100 * n) / total);

    // Départements
    const depts = R.departements(s.communes);
    const deptClasses = classesFor(depts.map(d => d.count));
    const deptCount = new Map(depts.map(d => [d.code, d.count]));
    for (const [code, d] of contours.dept) {
      const count = deptCount.get(code) || 0;
      const id = 'dept:' + code;
      out.dept.push(feature(d.geometry, { id, count, shade: shade(count, deptClasses) }));
      if (!count) continue;
      const dc = deptContour(code);
      T.set(id, { id, level: 'dept', nom: deptLabel(code), count, pct: pct(count), box: dc.box, label: dc.label });
      out.labels.dept.push(labelFeature(dc.label, count, shade(count, deptClasses)));
    }
    for (const d of depts) {
      if (!contours.dept.has(d.code)) T.set('dept:' + d.code, { id: 'dept:' + d.code, level: 'dept', nom: deptLabel(d.code), count: d.count, pct: pct(d.count), box: pointsBox(s.communes.filter(c => c.dept === d.code)) });
    }

    // Intercommunalités (et communes sans intercommunalité, montrées seules)
    const epciList = R.epcis(s.communes).map(e => ({ id: 'epci:' + e.code, code: e.code, nom: e.nom, count: e.count, contour: contours.epci.get(e.code), failed: contours.failed.has('epci:' + e.code), communes: 0, inSectors: 0 }));
    const epciById = new Map(epciList.map(e => [e.code, e]));
    let epciUnknown = 0;
    for (const c of s.communes) {
      if (c.epci == null) { epciUnknown++; continue; }
      const e = epciById.get(c.epci);
      if (e) { if (isSector(c)) e.inSectors += c.count; else e.communes++; }
      if (c.epci === '' && !isSector(c)) {
        epciList.push({ id: 'epci:com:' + c.insee, nom: c.nom, alone: true, count: c.count, contour: contours.commune.get(c.insee), failed: contours.failed.has('commune:' + c.insee), communes: 1, inSectors: 0 });
      }
    }
    const epciClasses = classesFor(epciList.map(e => e.count));
    for (const e of epciList) {
      const sh = shade(e.count, epciClasses);
      const nom = e.nom || (e.contour && e.contour.nom) || 'Intercommunalité ' + e.code;
      T.set(e.id, { id: e.id, level: 'epci', nom, alone: !!e.alone, count: e.count, pct: pct(e.count), communes: e.communes, inSectors: e.inSectors, box: e.contour && e.contour.box, label: e.contour && e.contour.label });
      if (!e.contour) continue;
      out.epci.push(feature(e.contour.geometry, { id: e.id, count: e.count, shade: sh }));
      out.labels.epci.push(labelFeature(e.contour.label, e.count, sh));
    }

    // Communes, et communes des secteurs (teinte pâle, sans chiffre)
    const own = s.communes.filter(c => !isSector(c) && c.insee);
    const comClasses = classesFor(own.map(c => c.count));
    const sectorsOf = new Map();
    for (const c of s.communes) {
      if (!isSector(c)) continue;
      for (const code of sectorCodes(c)) {
        if (!sectorsOf.has(code)) sectorsOf.set(code, []);
        sectorsOf.get(code).push(c);
      }
    }
    let comPending = 0, comFailed = 0, comDone = 0;
    const seen = new Set();
    for (const c of own) {
      const k = contours.commune.get(c.insee);
      const id = 'commune:' + c.insee;
      seen.add(c.insee);
      if (k) comDone++; else if (contours.failed.has('commune:' + c.insee)) comFailed++; else comPending++;
      const sh = shade(c.count, comClasses);
      T.set(id, { id, level: 'commune', place: c, nom: c.nom, count: c.count, pct: pct(c.count), dept: c.dept, sectors: sectorsOf.get(c.insee) || [], box: k && k.box, label: k ? k.label : [c.lng, c.lat] });
      if (!k) continue;
      out.commune.push(feature(k.geometry, { id, count: c.count, shade: sh }));
      out.labels.commune.push(labelFeature(k.label, c.count, sh));
    }
    for (const c of s.communes) {
      if (!isSector(c)) continue;
      const codes = sectorCodes(c);
      const cp = sectorCp(c);
      if (!codes.length) {
        if (contours.failed.has('cp:' + cp)) comFailed++; else comPending++;
        continue;
      }
      for (const code of codes) {
        const k = contours.commune.get(code);
        if (k) comDone++;
        else if (contours.failed.has('commune:' + code) || (contours.failed.has('cp:' + cp) && !contours.postcode.has(cp))) comFailed++;
        else comPending++;
        if (seen.has(code)) continue; // la commune a ses propres participants : son infobulle cite le secteur
        seen.add(code);
        const id = 'commune:' + code;
        T.set(id, { id, level: 'commune', nom: k ? k.nom : '', count: 0, sectors: sectorsOf.get(code) || [], box: k && k.box, label: k && k.label });
        if (k) out.sector.push(feature(k.geometry, { id }));
      }
    }

    let epciPending = epciUnknown, epciFailed = 0;
    for (const e of epciList) if (!e.contour) { if (e.failed) epciFailed++; else epciPending++; }
    view.classes = { dept: deptClasses, epci: epciClasses, commune: comClasses };
    view.status = {
      epci: { ready: epciPending === 0, done: epciList.filter(e => e.contour).length, total: epciList.length + epciUnknown, failed: epciFailed },
      commune: { ready: comPending === 0, done: comDone, total: comDone + comPending + comFailed, failed: comFailed },
    };
    return out;
  }

  function feature(geometry, properties) { return { type: 'Feature', geometry, properties }; }
  function labelFeature(point, count, sh) {
    return point ? feature({ type: 'Point', coordinates: point }, { n: count, shade: sh, label: fmt(count) }) : null;
  }
  const collection = features => ({ type: 'FeatureCollection', features: features.filter(Boolean) });

  function pointsBox(list) {
    if (!list.length) return null;
    const xs = list.map(c => c.lng), ys = list.map(c => c.lat);
    return [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]];
  }

  /** Plages de zoom de chaque niveau : un niveau dont les contours manquent encore laisse la place au précédent. */
  function levelRanges() {
    const e = view.status.epci.ready, k = view.status.commune.ready;
    return {
      dept: [0, e ? Z_EPCI : k ? Z_COMMUNE : 24],
      epci: e ? [Z_EPCI, k ? Z_COMMUNE : 24] : null,
      commune: k ? [Z_COMMUNE, 24] : null,
    };
  }
  function levelAt(zoom) {
    const r = levelRanges();
    for (const key of ['commune', 'epci', 'dept']) if (r[key] && zoom >= r[key][0]) return key;
    return 'dept';
  }
  function wantedLevelAt(zoom) { return zoom >= Z_COMMUNE ? 'commune' : zoom >= Z_EPCI ? 'epci' : 'dept'; }

  /* ------------------------------------------------------------ carte */

  let map = null;
  const GROUPS = {
    dept: ['dep-aplat', 'dep-trait', 'chiffres-dept'],
    epci: ['epci-aplat', 'epci-trait', 'chiffres-epci'],
    commune: ['secteur-aplat', 'secteur-trait', 'com-aplat', 'com-trait', 'chiffres-com'],
  };
  const MY_LAYERS = ['dep-contours', 'dep-aplat', 'dep-trait', 'epci-aplat', 'epci-trait', 'secteur-aplat', 'secteur-trait',
    'com-aplat', 'com-trait', 'survol', 'lieu', 'lieu-nom', 'chiffres-dept', 'chiffres-epci', 'chiffres-com'];
  const MY_SOURCES = ['departements', 'epci', 'communes', 'secteurs', 'chiffres-dept', 'chiffres-epci', 'chiffres-com', 'survol', 'lieu'];
  // Données envoyées à chaque source : on ne renvoie que ce qui a changé (moins de clignotements).
  const sent = new Map();
  function sourceData(data) {
    return {
      departements: collection(data.dept), epci: collection(data.epci), communes: collection(data.commune),
      secteurs: collection(data.sector), 'chiffres-dept': collection(data.labels.dept),
      'chiffres-epci': collection(data.labels.epci), 'chiffres-com': collection(data.labels.commune),
      lieu: venueGeoJSON(),
    };
  }
  function signature(fc) {
    return fc.features.map(f => (f.properties.id || '') + '|' + (f.properties.shade == null ? '' : f.properties.shade) + '|' +
      (f.properties.n || '') + '|' + (f.geometry.type === 'Point' ? f.geometry.coordinates.join(',') : '')).join(';');
  }
  const FILL_LAYERS = ['com-aplat', 'secteur-aplat', 'epci-aplat', 'dep-aplat'];

  function initMap() {
    if (!window.maplibregl) {
      showAlert("La carte n'a pas pu se charger (bibliothèque MapLibre injoignable). Vérifie ta connexion, puis recharge la page.");
      return;
    }
    map = new maplibregl.Map({
      container: 'carte',
      style: styleUrl(),
      bounds: FRANCE,
      fitBoundsOptions: { padding: 16 },
      minZoom: 2,
      maxZoom: 13,
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      cooperativeGestures: narrow.matches,
      canvasContextAttributes: { preserveDrawingBuffer: true },
      locale: LOCALE,
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.addControl(new maplibregl.AttributionControl({
      compact: true,
      customAttribution: 'Communes : <a href="https://geo.api.gouv.fr/" rel="noopener">API Géo</a> · ' +
        'Contours : <a href="https://geoservices.ign.fr/adminexpress" rel="noopener">IGN Admin Express</a> (Licence Ouverte)',
    }), 'bottom-right');
    map.on('style.load', installLayers);
    // Sur téléphone, les crédits (bouton « i ») ne recouvrent pas le bas de la carte au départ.
    map.once('load', () => {
      const attrib = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
      if (narrow.matches && attrib) attrib.classList.remove('maplibregl-compact-show');
    });
    map.on('error', e => console.warn('[carte]', e && e.error ? e.error.message : e));
    map.on('zoom', () => { if (levelAt(map.getZoom()) !== legendLevel || wantedLevelAt(map.getZoom()) !== legendWanted) renderLegend(); });
    map.on('zoomend', renderLegend);
    // Le style sombre d'OpenFreeMap cite une icône absente de son sprite : image vide plutôt qu'un avertissement.
    map.on('styleimagemissing', e => { if (!map.hasImage(e.id)) map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) }); });
    bindMapEvents();
    narrow.addEventListener('change', () => {
      if (narrow.matches) map.cooperativeGestures.enable(); else map.cooperativeGestures.disable();
    });
    new ResizeObserver(() => map.resize()).observe($('carte'));
  }

  /** Polices de texte disponibles dans le style courant (chaque fond a les siennes). */
  function styleFonts() {
    let regular = null, bold = null;
    for (const layer of (map.getStyle().layers || [])) {
      let f = layer.layout && layer.layout['text-font'];
      if (Array.isArray(f) && f[0] === 'literal') f = f[1];
      if (!Array.isArray(f) || typeof f[0] !== 'string') continue;
      if (!bold && /bold/i.test(f[0])) bold = f;
      if (!regular && !/bold|italic/i.test(f[0])) regular = f;
    }
    regular = regular || bold || ['Noto Sans Regular'];
    return { regular, bold: bold || regular };
  }

  /** Premier calque de texte du fond : les aplats passent dessous, les noms de lieux restent lisibles. */
  function firstBaseSymbol() {
    const mine = new Set(MY_LAYERS);
    const l = (map.getStyle().layers || []).find(x => x.type === 'symbol' && !mine.has(x.id));
    return l ? l.id : undefined;
  }

  function installLayers() {
    if (!map) return;
    const c = palette();
    const fonts = styleFonts();
    for (const id of MY_LAYERS.slice().reverse()) if (map.getLayer(id)) map.removeLayer(id);
    for (const id of MY_SOURCES) if (map.getSource(id)) map.removeSource(id);
    for (const img of ['lieu-epingle', 'hachures']) if (map.hasImage(img)) map.removeImage(img);
    map.addImage('lieu-epingle', pinImage(c), { pixelRatio: 2 });
    map.addImage('hachures', hatchImage(c), { pixelRatio: 2 });

    sent.clear();
    for (const [id, fc] of Object.entries(sourceData(buildView()))) {
      // Les chiffres ont un identifiant : celui qu'on survole s'efface (voir fadeLabel).
      map.addSource(id, { type: 'geojson', data: fc, ...(id.startsWith('chiffres-') ? { generateId: true } : {}) });
      sent.set(id, signature(fc));
    }
    map.addSource('survol', { type: 'geojson', data: EMPTY });

    const shadeMatch = list => ['match', ['get', 'shade'], 0, list[0], 1, list[1], 2, list[2], 3, list[3], list[4]];
    const before = firstBaseSymbol();
    const fill = (id, source, extra) => map.addLayer({
      id, type: 'fill', source, ...extra,
      paint: { 'fill-color': shadeMatch(c.fills), 'fill-opacity': FILL_OPACITY },
    }, before);
    const edge = (id, source, extra) => map.addLayer({
      id, type: 'line', source, ...extra,
      layout: { 'line-join': 'round' },
      paint: { 'line-color': c.paper, 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.5, 10, 1.2], 'line-opacity': 0.9 },
    }, before);

    // Tous les départements en filet fin : le repère de la vue d'ensemble.
    map.addLayer({
      id: 'dep-contours', type: 'line', source: 'departements',
      paint: { 'line-color': c.rule, 'line-width': 0.6, 'line-opacity': 0.75 },
    }, before);
    const filled = { filter: ['>', ['get', 'count'], 0] };
    fill('dep-aplat', 'departements', filled);
    edge('dep-trait', 'departements', filled);
    fill('epci-aplat', 'epci');
    edge('epci-trait', 'epci');
    map.addLayer({
      id: 'secteur-aplat', type: 'fill', source: 'secteurs',
      paint: { 'fill-pattern': 'hachures', 'fill-opacity': 0.9 },
    }, before);
    map.addLayer({
      id: 'secteur-trait', type: 'line', source: 'secteurs',
      paint: { 'line-color': c.sectorLine, 'line-width': 0.8, 'line-dasharray': [2, 2] },
    }, before);
    fill('com-aplat', 'communes');
    edge('com-trait', 'communes');
    map.addLayer({
      id: 'survol', type: 'line', source: 'survol',
      layout: { 'line-join': 'round' },
      paint: { 'line-color': c.ink, 'line-width': 2.2 },
    });
    // Le lieu sous les chiffres : son nom s'efface plutôt que de masquer un effectif.
    map.addLayer({
      id: 'lieu', type: 'symbol', source: 'lieu',
      layout: { 'icon-image': 'lieu-epingle', 'icon-anchor': 'bottom', 'icon-allow-overlap': true, 'icon-ignore-placement': true },
    });
    map.addLayer({
      id: 'lieu-nom', type: 'symbol', source: 'lieu', minzoom: Z_EPCI,
      layout: {
        'text-field': ['get', 'nom'], 'text-font': fonts.bold, 'text-size': 12,
        'text-anchor': 'bottom', 'text-offset': [0, -2.7], 'text-max-width': 14,
      },
      paint: { 'text-color': c.ink, 'text-halo-color': c.paper, 'text-halo-width': 2 },
    });
    const numbers = (id, size) => map.addLayer({
      id, type: 'symbol', source: id,
      layout: {
        'text-field': ['get', 'label'],
        'text-font': fonts.bold,
        'text-size': size,
        'symbol-sort-key': ['-', ['get', 'n']],
        'text-padding': 1,
      },
      paint: { 'text-color': shadeMatch(c.inks), 'text-opacity': ['case', ['boolean', ['feature-state', 'efface'], false], 0.1, 1] },
    });
    numbers('chiffres-dept', 12);
    numbers('chiffres-epci', 12);
    numbers('chiffres-com', ['interpolate', ['linear'], ['zoom'], 8.5, 10.5, 11, 12.5]);
    applyLevelRanges();
    if (!CUSTOM_STYLE) frenchLabels();
    renderLegend();
  }

  function applyLevelRanges() {
    if (!map || !map.getLayer('dep-aplat')) return;
    const r = levelRanges();
    for (const [level, ids] of Object.entries(GROUPS)) {
      for (const id of ids) {
        if (!r[level]) { map.setLayoutProperty(id, 'visibility', 'none'); continue; }
        map.setLayoutProperty(id, 'visibility', 'visible');
        map.setLayerZoomRange(id, r[level][0], r[level][1]);
      }
    }
    map.setLayerZoomRange('dep-contours', 0, r.commune ? Z_COMMUNE : 24);
  }

  /** Épingle du lieu de l'événement (dessinée ici pour suivre le thème). */
  function pinImage(c) {
    const s = 2, w = 22 * s, h = 30 * s;
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const g = cv.getContext('2d');
    const r = 8.5 * s, cx = w / 2, cy = r + 1.5 * s, tip = h - 1.5 * s;
    g.beginPath();
    g.moveTo(cx, tip);
    g.bezierCurveTo(cx - r * 0.35, tip - r * 0.9, cx - r, cy + r * 0.75, cx - r, cy);
    g.arc(cx, cy, r, Math.PI, 0);
    g.bezierCurveTo(cx + r, cy + r * 0.75, cx + r * 0.35, tip - r * 0.9, cx, tip);
    g.closePath();
    g.fillStyle = c.signal;
    g.fill();
    g.lineWidth = 2 * s;
    g.strokeStyle = c.ink;
    g.stroke();
    g.beginPath();
    g.arc(cx, cy, 3 * s, 0, Math.PI * 2);
    g.fillStyle = c.ink;
    g.fill();
    return g.getImageData(0, 0, w, h);
  }

  /** Hachures pâles des secteurs : « quelque part dans ce code postal ». */
  function hatchImage(c) {
    const n = 16; // 8 px affichés
    const cv = document.createElement('canvas');
    cv.width = n; cv.height = n;
    const g = cv.getContext('2d');
    g.fillStyle = c.sectorFill;
    g.fillRect(0, 0, n, n);
    g.strokeStyle = c.sectorLine;
    g.lineWidth = 2.2;
    for (const k of [-n, 0, n]) { g.beginPath(); g.moveTo(k, n); g.lineTo(k + n, 0); g.stroke(); }
    return g.getImageData(0, 0, n, n);
  }

  /** Noms de lieux du fond de carte en français quand les tuiles le permettent. */
  function frenchLabels() {
    const mine = new Set(MY_LAYERS);
    for (const layer of map.getStyle().layers || []) {
      if (layer.type !== 'symbol' || mine.has(layer.id)) continue;
      const tf = layer.layout && layer.layout['text-field'];
      if (tf && /name/.test(JSON.stringify(tf))) {
        map.setLayoutProperty(layer.id, 'text-field', ['coalesce', ['get', 'name:fr'], ['get', 'name']]);
      }
    }
  }

  let refreshTimer = 0;
  /** Pendant le chargement des contours, la carte est redessinée par paquets. */
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = 0; refreshMap(); }, 350);
  }

  function refreshMap() {
    const data = buildView();
    if (map && map.getSource('departements')) {
      for (const [id, fc] of Object.entries(sourceData(data))) {
        const sig = signature(fc);
        if (sent.get(id) === sig) continue;
        map.getSource(id).setData(fc);
        sent.set(id, sig);
      }
      applyLevelRanges();
    }
    renderLegend();
  }

  function venueGeoJSON() {
    const v = state.venue;
    if (!v) return EMPTY;
    return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [v.lng, v.lat] }, properties: { nom: v.name || "Lieu de l'événement" } }] };
  }

  function fitToData() {
    if (!map || !state.summary) return;
    const pts = state.summary.communes.map(c => [c.lng, c.lat]);
    if (state.venue) pts.push([state.venue.lng, state.venue.lat]);
    if (!pts.length) return;
    // Outre-mer : on cadre la métropole si elle regroupe l'essentiel des communes.
    const metro = pts.filter(([x, y]) => x > -6 && x < 10.5 && y > 41 && y < 51.5);
    const use = metro.length >= pts.length / 2 && metro.length ? metro : pts;
    const xs = use.map(p => p[0]), ys = use.map(p => p[1]);
    const small = narrow.matches;
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], {
      padding: small ? { top: 30, right: 50, bottom: 40, left: 24 } : { top: 50, right: 70, bottom: 60, left: 50 },
      maxZoom: 10,
      duration: animate(),
    });
  }

  /** Cadre une emprise en restant dans une plage de zoom (celle du niveau visé). */
  function zoomToBox(box, minZoom, maxZoom) {
    if (!map || !box) return;
    const small = narrow.matches;
    const padding = small ? 24 : 60;
    let cam = null;
    try { cam = map.cameraForBounds(box, { padding }); } catch (e) { cam = null; }
    const center = cam && cam.center ? cam.center : [(box[0][0] + box[1][0]) / 2, (box[0][1] + box[1][1]) / 2];
    const zoom = Math.min(maxZoom, Math.max(minZoom, cam && isFinite(cam.zoom) ? cam.zoom : minZoom));
    map.easeTo({ center, zoom, duration: animate() });
  }

  function zoomInto(t) {
    if (t.level === 'dept') zoomToBox(t.box, Z_EPCI + 0.05, Z_COMMUNE - 0.05);
    else if (t.level === 'epci') zoomToBox(t.box, Z_COMMUNE + 0.05, 12);
  }

  /* ---------- infobulles, survol, clics */

  let popup = null;
  let pinned = false;     // infobulle ouverte depuis un classement : le survol ne la remplace pas
  let hovered = null;     // territoire sous la souris
  let tapped = null;      // territoire touché une fois (écran tactile)
  let lastPointer = 'mouse';

  function sectorLine(sec) {
    return `Secteur ${esc(sectorCp(sec))} : ${participants(sec.count)} dont la commune n'est pas précisée`;
  }

  function popupHTML(t, touch) {
    const lines = [`<strong>${esc(t.nom || 'Commune')}</strong>`];
    if (t.level === 'commune') {
      if (t.count) {
        lines.push(`<span>${participants(t.count)}${t.pct ? `, ${t.pct} %` : ''}</span>`);
        const sub = [deptLabel(t.dept)];
        if (state.venue && t.place) sub.push(`à ${fmt(R.haversineKm(state.venue, t.place))} km du lieu`);
        lines.push(`<span>${esc(sub.join(' · '))}</span>`);
        for (const sec of t.sectors) {
          lines.push(`<span class="popup__sector">Secteur ${esc(sectorCp(sec))}, qui couvre aussi cette commune : ${participants(sec.count)} dont la commune n'est pas précisée.</span>`);
        }
      } else {
        for (const sec of t.sectors) {
          lines.push(`<span class="popup__sector">${sectorLine(sec)}</span>`);
          lines.push(`<span class="popup__hint">Communes de ce code postal : ${esc(sec.communes.join(', '))}.</span>`);
        }
      }
      return lines.join('');
    }
    lines.push(`<span>${participants(t.count)}${t.pct ? `, ${t.pct} %` : ''}</span>`);
    if (t.level === 'epci') {
      if (t.alone) lines.push('<span>Commune sans intercommunalité</span>');
      else if (t.communes || t.inSectors) {
        if (t.communes) lines.push(`<span>${fmt(t.communes)} ${plural(t.communes, 'commune représentée', 'communes représentées')}</span>`);
        if (t.inSectors) lines.push(`<span>dont ${participants(t.inSectors)} au code postal seulement</span>`);
      }
    }
    const next = LEVELS[t.level].next;
    if (next && t.box && !(t.level === 'epci' && t.alone)) {
      lines.push(`<span class="popup__hint">${touch ? 'Touche à nouveau' : 'Clique'} pour voir ${next}</span>`);
    }
    return lines.join('');
  }

  function openPopup(lngLat, t, touch) {
    if (!popup) {
      popup = new maplibregl.Popup({ closeButton: false, offset: 14, maxWidth: '290px', className: 'popup' });
      popup.on('close', () => { pinned = false; setHover(null); });
    }
    popup.setLngLat(lngLat).setHTML(popupHTML(t, touch));
    if (!popup.isOpen()) popup.addTo(map);
  }

  function closePopup() { if (popup && popup.isOpen()) popup.remove(); }

  /** Contour du territoire survolé, en trait foncé. */
  function setHover(t) {
    hovered = t;
    if (!map || !map.getSource('survol')) return;
    let geometry = null;
    if (t) {
      const key = t.id.split(':');
      if (t.level === 'dept') geometry = (contours.dept.get(key[1]) || {}).geometry;
      else if (t.level === 'epci') geometry = t.alone ? (contours.commune.get(key[2]) || {}).geometry : (contours.epci.get(key[1]) || {}).geometry;
      else geometry = (contours.commune.get(key[1]) || {}).geometry;
    }
    map.getSource('survol').setData(geometry ? { type: 'FeatureCollection', features: [feature(geometry, {})] } : EMPTY);
  }

  function territoryAt(point) {
    const layers = FILL_LAYERS.filter(id => map.getLayer(id));
    const f = map.queryRenderedFeatures(point, { layers })[0];
    return f ? view.territories.get(f.properties.id) : null;
  }

  /** Chiffre survolé : presque effacé, pour voir le territoire qu'il couvre. */
  const LABEL_LAYERS = ['chiffres-dept', 'chiffres-epci', 'chiffres-com'];
  let faded = null;
  function fadeLabel(point) {
    const layers = point ? LABEL_LAYERS.filter(id => map.getLayer(id)) : [];
    const hit = layers.length ? map.queryRenderedFeatures(point, { layers })[0] : null;
    const same = hit && faded && hit.source === faded.source && hit.id === faded.id;
    if (faded && !same) {
      if (map.getSource(faded.source)) map.setFeatureState(faded, { efface: false });
      faded = null;
    }
    if (hit && hit.id !== undefined && !same) {
      faded = { source: hit.source, id: hit.id };
      map.setFeatureState(faded, { efface: true });
    }
    return Boolean(hit);
  }

  function bindMapEvents() {
    const canvas = map.getCanvasContainer();
    for (const type of ['pointerdown', 'pointermove']) canvas.addEventListener(type, e => { lastPointer = e.pointerType || 'mouse'; }, true);
    let frame = 0;
    map.on('mousemove', e => {
      if (state.picking || lastPointer === 'touch') return;
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        const t = territoryAt(e.point);
        const overLabel = fadeLabel(e.point);
        map.getCanvas().style.cursor = t ? 'pointer' : '';
        if (pinned) return;
        if (!t) { if (hovered) { setHover(null); closePopup(); } return; }
        if (!hovered || hovered.id !== t.id) setHover(t);
        // Sur un chiffre : pas d'infobulle, elle cacherait ce qu'on veut voir.
        if (overLabel) closePopup();
        else openPopup(e.lngLat, t, false);
      });
    });
    map.getCanvas().addEventListener('mouseleave', () => {
      fadeLabel(null);
      if (state.picking || pinned) return;
      setHover(null);
      closePopup();
    });
    map.on('click', e => {
      if (state.picking) {
        stopPicking();
        placeVenueAt(e.lngLat.lng, e.lngLat.lat);
        return;
      }
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      const t = territoryAt(e.point);
      pinned = false;
      if (!t) { tapped = null; setHover(null); closePopup(); return; }
      const touch = lastPointer === 'touch' || lastPointer === 'pen';
      // Écran tactile : un premier toucher montre l'infobulle, le second zoome.
      if (touch && (t.level === 'commune' || !tapped || tapped !== t.id)) {
        tapped = t.id;
        setHover(t);
        openPopup(e.lngLat, t, true);
        return;
      }
      tapped = null;
      if (t.level === 'commune') { setHover(t); openPopup(e.lngLat, t, false); return; }
      setHover(null);
      closePopup();
      zoomInto(t);
    });
    map.on('movestart', e => { if (e.originalEvent) tapped = null; });
    map.on('zoomstart', () => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      if (pinned) return;
      setHover(null);
      closePopup();
    });
  }

  /* ------------------------------------------------------------ légende */

  let legendLevel = null, legendWanted = null;

  function legendSwatches(classes, c) {
    if (!classes) return '';
    return `<ul class="legend__classes">` + classes.labels.map((label, k) => {
      const sh = R.shadeOf(k, classes.breaks.length);
      return `<li><span class="legend__swatch" style="background:${c.fills[sh]}" aria-hidden="true"></span>${esc(label)}</li>`;
    }).join('') + `</ul>`;
  }

  function loadingNote(level) {
    const st = view.status[level];
    if (!st || st.ready || !st.total) return '';
    const what = level === 'epci' ? 'Contours des intercommunalités' : 'Contours des communes';
    return `<div class="legend__loading" role="status"><span>${what} : ${fmt(st.done)} sur ${fmt(st.total)}…</span>` +
      `<progress max="${st.total}" value="${st.done}"></progress></div>`;
  }

  function renderLegend() {
    const el = $('legende');
    const s = state.summary;
    if (!s || !s.communes.length || !map) { el.hidden = true; return; }
    const zoom = map.getZoom();
    const level = levelAt(zoom);
    const wanted = wantedLevelAt(zoom);
    legendLevel = level;
    legendWanted = wanted;
    const c = palette();
    const classes = view.classes[level];
    const hasSector = level === 'commune' && s.communes.some(isSector);
    let html = `<p class="legend__title">Participants ${LEVELS[level].title}</p>` + legendSwatches(classes, c);
    if (hasSector) {
      html += `<p class="legend__item"><span class="swatch swatch--sector" aria-hidden="true"></span>Secteur : code postal partagé, commune non précisée</p>`;
    }
    if (state.venue) {
      html += `<p class="legend__item"><svg class="swatch swatch--venue" viewBox="0 0 22 30" aria-hidden="true"><path d="M11 28.5C9.5 21 2.5 17 2.5 10a8.5 8.5 0 0 1 17 0c0 7-7 11-8.5 18.5z"/><circle cx="11" cy="10" r="3"/></svg><span>Lieu de l'événement${state.venue.name ? ' : ' + esc(state.venue.name) : ''}</span></p>`;
    }
    // Contours encore en route : la carte garde le niveau précédent en attendant.
    html += loadingNote('epci') + loadingNote('commune');
    const failed = (view.status.epci.failed || 0) + (view.status.commune.failed || 0);
    if (failed && loading.active === 0) {
      html += `<p class="legend__warn">${fmt(failed)} ${plural(failed, 'contour n’a pas pu être chargé', 'contours n’ont pas pu être chargés')} (API Géo). <button type="button" class="btn btn--inline" id="contours-reessayer">Réessayer</button></p>`;
    }
    if (level !== 'commune') {
      html += `<p class="legend__hint">${narrow.matches ? 'Touche' : 'Clique sur'} ${level === 'dept' ? 'un département' : 'une intercommunalité'} pour voir ${LEVELS[level].next}.</p>`;
    }
    el.innerHTML = html;
    el.hidden = false;
  }

  /* ------------------------------------------------------------ fichier */

  async function openFile(file) {
    hideAlert();
    const name = file.name || 'fichier';
    const isJson = /\.json$/i.test(name);
    try {
      const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
      const isZip = head[0] === 0x50 && head[1] === 0x4b; // .xlsx = archive zip
      const isOle = head[0] === 0xd0 && head[1] === 0xcf; // ancien .xls
      if (isJson) return openShare(JSON.parse(await file.text()));
      if (isZip || isOle || /\.(xlsx|xlsm|xls|ods)$/i.test(name)) return startFromRows(await readSpreadsheet(file), name);
      const text = R.decodeText(new Uint8Array(await file.arrayBuffer()));
      if (/^\s*\{/.test(text)) return openShare(JSON.parse(text));
      return startFromRows(R.parseCSV(text), name);
    } catch (e) {
      console.error(e);
      showAlert(isJson || e instanceof SyntaxError
        ? `Impossible d'ouvrir « ${name} » : ${e.message}`
        : `Impossible de lire « ${name} » : ${e.message}. Essaie l'export CSV de HelloAsso, sans le modifier.`);
    }
  }

  async function readSpreadsheet(file) {
    if (!window.XLSX) await loadScript('vendor/xlsx.mini.min.js');
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws) throw new Error('le classeur est vide');
    return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: false });
  }

  async function startFromRows(rows, name) {
    rows = (rows || []).map(r => (r || []).map(v => (v == null ? '' : String(v))));
    if (!rows.some(r => r.some(v => v.trim()))) { showAlert(`« ${name} » est vide.`); return; }
    state.rows = rows;
    state.fileName = name;
    const header = R.findHeader(rows);
    if (!header) {
      // Aucune colonne de lieu : un message qui dit quoi faire, plutôt qu'une carte vide.
      const index = rows.findIndex(r => r.some(v => v.trim()));
      clearResults();
      showAlert(`« ${name} » : ` + R.placeProblem(null, []).message, {
        label: 'Choisir les colonnes à la main',
        run: () => openColumnDialog(index, null, true),
      });
      return;
    }
    state.header = header;
    await resolveRows();
  }

  async function resolveRows() {
    const { rows, header } = state;
    state.regs = R.extractRegs(rows, header.index, header.columns);
    const problem = R.placeProblem(header, state.regs);
    if (problem) {
      clearResults();
      showAlert(`« ${state.fileName} » : ` + problem.message, {
        label: 'Choisir d’autres colonnes',
        run: () => openColumnDialog(header.index, header.columns, false),
      });
      return;
    }
    hideAlert();
    setView('progression');
    $('progression-barre').value = 0;
    $('progression-detail').textContent = '';
    const { results } = await R.resolveAll(state.regs, geoApi, {
      cache: geoCache,
      concurrency: 10, // l'API Géo accepte 50 requêtes par seconde
      onProgress(done, total, kind) {
        $('progression-barre').max = Math.max(total, 1);
        $('progression-barre').value = done;
        $('progression-detail').textContent = kind === 'cp'
          ? `Codes postaux : ${fmt(done)} sur ${fmt(total)}`
          : `Communes sans code postal : ${fmt(done)} sur ${fmt(total)}`;
      },
    });
    state.results = results;
    state.mode = 'fichier';
    state.sharedMeta = null;
    recompute();
    showResults();
    if (!state.summary.located) {
      showAlert("Aucune commune trouvée. Ouvre « Lecture du fichier » pour voir les lignes et corriger les colonnes.");
    }
  }

  function recompute() {
    if (state.mode === 'fichier') state.summary = R.aggregate(state.regs, state.results, state.settings);
    render();
    planContours();
  }

  async function retryNetwork() {
    for (const m of [geoCache.cp, geoCache.name]) for (const [k, v] of m) if (v === null) m.delete(k);
    await resolveRows();
  }

  function openShare(obj) {
    const shared = R.fromShare(obj);
    hideAlert();
    state.mode = 'partage';
    state.rows = null;
    state.header = null;
    state.regs = [];
    state.results = [];
    state.summary = shared.summary;
    state.sharedMeta = { generatedAt: shared.generatedAt };
    state.venue = shared.venue;
    setTitle(shared.title);
    render();
    planContours();
    showResults();
  }

  /* ---------- fenêtre de correction des colonnes */

  function openColumnDialog(headerIndex, cols, notFound) {
    const rows = state.rows;
    const header = rows[headerIndex] || [];
    const sample = i => {
      const seen = [];
      for (let r = headerIndex + 1; r < rows.length && seen.length < 3; r++) {
        const v = String((rows[r] || [])[i] || '').trim();
        if (v && !seen.includes(v)) seen.push(v.length > 28 ? v.slice(0, 27) + '…' : v);
      }
      return seen.join(' · ');
    };
    const options = header.map((h, i) => `<option value="${i}">${esc(String(h).trim() || 'Colonne ' + (i + 1))}</option>`).join('');
    const field = (key, label, current, none) => `
      <div class="field">
        <label for="col-${key}">${label}</label>
        <select id="col-${key}" data-key="${key}"><option value="-1">${none}</option>${options}</select>
        <p class="field__sample" id="col-${key}-ex" aria-live="polite"></p>
      </div>`;
    cols = cols || { cp: -1, ville: -1, adresse: -1, waitCols: [] };
    $('colonnes-intro').textContent = notFound
      ? "Je n'ai pas reconnu de colonne de code postal, de ville ou d'adresse. Choisis-les ci-dessous : les exemples viennent de tes premières lignes et restent sur ton ordinateur."
      : 'Choisis les colonnes à utiliser. Les exemples viennent de tes premières lignes et restent sur ton ordinateur.';
    $('colonnes-champs').innerHTML =
      field('cp', 'Code postal', cols.cp, 'Aucune') +
      field('ville', 'Ville ou commune', cols.ville, 'Aucune') +
      field('adresse', 'Adresse', cols.adresse, 'Aucune') +
      field('tarif', "Tarif (pour repérer la liste d'attente)", cols.waitCols[0], 'Aucune');
    const set = { cp: cols.cp, ville: cols.ville, adresse: cols.adresse, tarif: cols.waitCols.length ? cols.waitCols[0] : -1 };
    for (const key of Object.keys(set)) {
      const sel = $('col-' + key);
      sel.value = String(set[key]);
      const update = () => { $('col-' + key + '-ex').textContent = sel.value >= 0 ? 'Ex. : ' + (sample(+sel.value) || '(vide)') : ''; };
      sel.addEventListener('change', update);
      update();
    }
    const dlg = $('colonnes');
    dlg.dataset.header = headerIndex;
    dlg.showModal();
  }

  function submitColumnDialog(ev) {
    ev.preventDefault();
    const v = key => +$('col-' + key).value;
    const cp = v('cp'), ville = v('ville'), adresse = v('adresse'), tarif = v('tarif');
    if (cp < 0 && ville < 0 && adresse < 0) {
      $('col-cp-ex').textContent = 'Choisis au moins une colonne : code postal, ville ou adresse.';
      $('col-cp').focus();
      return;
    }
    const index = +$('colonnes').dataset.header;
    const detected = R.detectColumns(state.rows[index] || []);
    state.header = {
      index,
      columns: {
        cp, ville, adresse, pays: detected.pays,
        payer: { cp: -1, ville: -1, adresse: -1, pays: -1 },
        waitCols: tarif >= 0 ? [tarif] : [],
        statut: detected.statut,
      },
    };
    $('colonnes').close();
    resolveRows();
  }

  /* ------------------------------------------------------------ rendu du panneau */

  function setView(view) {
    $('accueil').hidden = view !== 'accueil';
    $('progression').hidden = view !== 'progression';
    $('resultats').hidden = view !== 'resultats';
    document.body.classList.toggle('has-data', view === 'resultats');
  }

  function showResults() {
    setView('resultats');
    // Sur téléphone la carte change de taille en passant au-dessus du panneau : cadrer après.
    requestAnimationFrame(() => { if (map) map.resize(); fitTitle(); fitToData(); });
    if (narrow.matches) window.scrollTo({ top: 0, behavior: motion.matches ? 'auto' : 'smooth' });
    $('chiffres').focus({ preventScroll: true });
  }

  function render() {
    const s = state.summary;
    if (!s) return;
    const depts = R.departements(s.communes);
    const nCommunes = s.communes.filter(c => !isSector(c)).length;
    const sectors = s.communes.filter(isSector);
    const inSectors = sectors.reduce((n, c) => n + c.count, 0);

    $('chiffres').innerHTML =
      `<span class="n">${fmt(s.participants)}</span> ${plural(s.participants, 'participant', 'participants')}, venant de ` +
      `<span class="n">${fmt(nCommunes)}</span> ${plural(nCommunes, 'commune', 'communes')} et de ` +
      `<span class="n">${fmt(depts.length)}</span> ${plural(depts.length, 'département', 'départements')}.`;

    const pct = s.participants ? Math.round((100 * s.located) / s.participants) : 0;
    const notLocated = s.participants - s.located;
    const parts = [];
    parts.push(`${fmt(s.located)} ${plural(s.located, 'placé', 'placés')} sur la carte (${pct} %)` +
      (inSectors ? `, dont ${fmt(inSectors)} au code postal seulement` : '') + '.');
    if (notLocated) {
      parts.push(state.mode === 'fichier'
        ? `<button type="button" class="btn btn--inline" data-open="lecture">${fmt(notLocated)} non ${plural(notLocated, 'localisé', 'localisés')}</button>.`
        : `${fmt(notLocated)} non ${plural(notLocated, 'localisé', 'localisés')}.`);
    }
    const ex = [];
    if (s.excluded.attente) ex.push(`${fmt(s.excluded.attente)} en liste d'attente`);
    if (s.excluded.annule) ex.push(`${fmt(s.excluded.annule)} ${plural(s.excluded.annule, 'annulé ou remboursé', 'annulés ou remboursés')}`);
    if (ex.length) parts.push(`Non ${plural(s.excluded.attente + s.excluded.annule, 'compté', 'comptés')} : ${ex.join(' et ')}.`);
    $('chiffres-detail').innerHTML = parts.join(' ');

    renderDistances();
    renderVenue();
    renderRanking('communes', s.communes, c => ({
      name: c.nom,
      tag: isSector(c) ? 'code postal partagé' : c.dept,
      label: `${c.nom}, ${isSector(c) ? 'secteur de code postal' : deptLabel(c.dept)} : ${participants(c.count)}`,
    }), 10);
    renderRanking('depts', depts.map(d => ({ ...d, id: d.code })), d => ({
      name: d.nom || 'Département ' + d.code,
      code: d.code,
      label: `${deptLabel(d.code)} : ${participants(d.count)}`,
    }), 8);
    renderReading();
    refreshMap();
  }

  function renderDistances() {
    const el = $('distances');
    const d = state.summary && R.distances(state.summary.communes, state.venue);
    if (!d) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = `Le plus loin : <b>${esc(d.farthest.nom)}</b>, à ${fmt(d.farthest.km)} km. ` +
      `La moitié des participants vient de moins de <b>${fmt(d.median)} km</b>` +
      (d.within30 && d.within30 < d.total ? `, et ${Math.round((100 * d.within30) / d.total)} % de moins de 30 km.` : '.');
  }

  function renderRanking(kind, list, describe, top) {
    const ol = $(kind === 'communes' ? 'classement-communes' : 'classement-depts');
    const more = $(kind === 'communes' ? 'communes-tout' : 'depts-tout');
    const shown = state.showAll[kind] ? list : list.slice(0, top);
    const max = list.length ? list[0].count : 1;
    ol.innerHTML = shown.map(item => {
      const d = describe(item);
      const lead = d.code ? `<span class="ranking__code" aria-hidden="true">${esc(d.code)}</span>` : '';
      const tag = d.tag ? `<span class="ranking__tag" aria-hidden="true">${esc(d.tag)}</span>` : '';
      return `<li><button type="button" class="ranking__item" data-kind="${kind}" data-id="${esc(item.id)}" aria-label="${esc(d.label)}">` +
        `${lead}<span class="ranking__name">${esc(d.name)}${tag}</span><span class="ranking__count">${fmt(item.count)}</span>` +
        `<span class="ranking__bar" aria-hidden="true"><i style="width:${Math.max(2, (100 * item.count) / max).toFixed(1)}%"></i></span>` +
        `</button></li>`;
    }).join('');
    more.hidden = list.length <= top;
    more.textContent = state.showAll[kind] ? 'Réduire la liste' : `Afficher les ${fmt(list.length)}`;
    more.setAttribute('aria-expanded', String(state.showAll[kind]));
  }

  /** Clic dans un classement : la carte va au territoire, au niveau qui le montre. */
  function focusRankingItem(kind, id) {
    if (!map || !state.summary) return;
    if (kind === 'communes') {
      const c = state.summary.communes.find(x => x.id === id);
      if (!c) return;
      const codes = isSector(c) ? sectorCodes(c) : [c.insee];
      const geoms = codes.map(code => (contours.commune.get(code) || {}).geometry).filter(Boolean);
      const box = R.bbox(...geoms) || [[c.lng - 0.05, c.lat - 0.05], [c.lng + 0.05, c.lat + 0.05]];
      const t = view.territories.get('commune:' + c.insee);
      map.once('moveend', () => {
        const at = isSector(c) ? [c.lng, c.lat] : (t && t.label) || [c.lng, c.lat];
        const info = isSector(c)
          ? { id: 'secteur:' + c.id, level: 'commune', nom: c.nom, count: 0, sectors: [c] }
          : t || { id: 'commune:' + c.id, level: 'commune', nom: c.nom, count: c.count, sectors: [] };
        openPopup(at, info, false);
        setHover(isSector(c) ? null : info);
        pinned = true;
      });
      zoomToBox(box, Z_COMMUNE + 0.3, 10.5);
    } else {
      const t = view.territories.get('dept:' + id);
      if (t && t.box) zoomToBox(t.box, Z_EPCI + 0.05, Z_COMMUNE - 0.05);
    }
    if (narrow.matches) window.scrollTo({ top: 0, behavior: motion.matches ? 'auto' : 'smooth' });
  }

  function renderReading() {
    const box = $('lecture-contenu');
    if (state.mode === 'partage') {
      box.innerHTML = `<p>Carte chargée depuis un fichier partagé${state.sharedMeta && state.sharedMeta.generatedAt ? ', créé le ' + esc(new Date(state.sharedMeta.generatedAt).toLocaleDateString('fr-FR')) : ''}. Elle ne contient que les communes et leurs effectifs : les lignes non localisées n'y sont pas détaillées.</p>`;
      return;
    }
    if (state.mode !== 'fichier') { box.innerHTML = ''; return; }
    const s = state.summary;
    const { rows, header } = state;
    const head = rows[header.index] || [];
    const colName = i => (i >= 0 ? `« ${esc(String(head[i]).trim())} »` : null);
    const cols = header.columns;
    const used = [['code postal', cols.cp], ['ville', cols.ville], ['adresse', cols.adresse]]
      .filter(([, i]) => i >= 0)
      .map(([k, i]) => `${k} ${colName(i)}`);
    const payerUsed = [['code postal', cols.payer.cp], ['ville', cols.payer.ville], ['adresse', cols.payer.adresse]]
      .filter(([, i]) => i >= 0).map(([k, i]) => `${k} ${colName(i)}`);
    const nWaiting = state.regs.filter(r => r.waiting).length;
    const nCancelled = state.regs.filter(r => r.cancelled).length;
    const waitCols = R.waitingColumnsUsed(rows, header.index, cols).map(colName);

    let html = `<p>${esc(state.fileName)} : ${fmt(state.regs.length)} ${plural(state.regs.length, 'ligne', 'lignes')}.</p>`;
    html += `<p>Colonnes utilisées : ${used.length ? used.join(', ') : 'aucune colonne du participant'}.` +
      (payerUsed.length ? ` À défaut, celles du payeur : ${payerUsed.join(', ')}.` : '') + `</p>`;
    if (s.viaPayer) html += `<p>${fmt(s.viaPayer)} ${plural(s.viaPayer, 'ligne placée', 'lignes placées')} avec l'adresse du payeur.</p>`;
    html += `<p><button type="button" class="btn" id="corriger-colonnes">Corriger les colonnes</button></p>`;

    if (nWaiting) {
      html += `<label class="check"><input type="checkbox" id="opt-attente" ${state.settings.excludeWaiting ? 'checked' : ''}> ` +
        `Exclure la liste d'attente (${fmt(nWaiting)} ${plural(nWaiting, 'ligne', 'lignes')} avec « attente » dans ${waitCols.join(', ')})</label>`;
    } else {
      html += `<p class="fine">Aucune ligne de liste d'attente repérée${cols.waitCols.length ? ` dans ${cols.waitCols.map(colName).join(', ')}` : ' (pas de colonne de tarif reconnue)'}.</p>`;
    }
    if (nCancelled) {
      html += `<label class="check"><input type="checkbox" id="opt-annule" ${state.settings.excludeCancelled ? 'checked' : ''}> ` +
        `Exclure les commandes annulées ou remboursées (${fmt(nCancelled)} ${plural(nCancelled, 'ligne', 'lignes')}, colonne ${colName(cols.statut)})</label>`;
    }

    if (s.unresolved.length) {
      const total = s.unresolved.reduce((n, u) => n + u.count, 0);
      const network = s.unresolved.some(u => u.reason === 'reseau');
      html += `<h3 class="sub">Non ${plural(total, 'localisé', 'localisés')} (${fmt(total)})</h3>`;
      html += `<p class="fine">Visible seulement ici, jamais exporté. Corrige ces lignes dans HelloAsso ou dans le fichier si tu veux les voir sur la carte.</p>`;
      html += `<ul class="unresolved">` + s.unresolved.map(u =>
        `<li><span>${esc(u.label)}${u.count > 1 ? ` <b>×${fmt(u.count)}</b>` : ''}</span><span class="unresolved__why">${esc(REASONS[u.reason] || '')}</span></li>`).join('') + `</ul>`;
      if (network) html += `<p><button type="button" class="btn" id="reessayer">Réessayer les communes manquantes</button></p>`;
    }
    box.innerHTML = html;
  }

  /* ------------------------------------------------------------ lieu */

  function renderVenue() {
    const v = state.venue;
    $('lieu-actuel').innerHTML = v
      ? `<b>${esc(v.name || 'Point choisi sur la carte')}</b>`
      : 'Facultatif : place-le pour connaître les distances.';
    $('lieu-retirer').hidden = !v;
  }

  function setVenue(v) {
    state.venue = v;
    $('lieu-resultats').hidden = true;
    renderVenue();
    renderDistances();
    refreshMap();
  }

  async function searchVenue(q) {
    const list = $('lieu-resultats');
    list.hidden = false;
    list.innerHTML = '<li class="venue-results__note">Recherche…</li>';
    try {
      const data = await getJSON(`${GEOCODER}/search?q=${encodeURIComponent(q)}&limit=5`, { tries: 2 });
      const feats = (data.features || []).filter(f => f.geometry && f.geometry.coordinates);
      if (!feats.length) { list.innerHTML = '<li class="venue-results__note">Aucun résultat. Essaie le nom de la commune.</li>'; return; }
      list.innerHTML = feats.map((f, i) => {
        const p = f.properties || {};
        return `<li><button type="button" class="venue-results__item" data-i="${i}"><span>${esc(p.label || p.name)}</span><small>${esc(p.context || '')}</small></button></li>`;
      }).join('');
      list.querySelectorAll('button').forEach(btn => btn.addEventListener('click', () => {
        const f = feats[+btn.dataset.i];
        const [lng, lat] = f.geometry.coordinates;
        setVenue({ name: f.properties.label || f.properties.name, lng, lat });
        if (map) map.easeTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 8), duration: animate() });
        $('lieu-recherche').value = '';
      }));
      list.querySelector('button').focus();
    } catch (e) {
      list.innerHTML = '<li class="venue-results__note">Service de recherche injoignable. Tu peux pointer le lieu sur la carte.</li>';
    }
  }

  async function placeVenueAt(lng, lat) {
    setVenue({ name: 'Point choisi sur la carte', lng, lat });
    try {
      const data = await getJSON(`${GEOCODER}/reverse?lon=${lng}&lat=${lat}&limit=1`, { tries: 1 });
      const p = data.features && data.features[0] && data.features[0].properties;
      if (p && state.venue && state.venue.lng === lng) setVenue({ name: p.label || p.city || state.venue.name, lng, lat });
    } catch (e) { /* le nom générique suffit */ }
  }

  function startPicking() {
    state.picking = true;
    $('lieu-pointer').setAttribute('aria-pressed', 'true');
    $('consigne-carte').hidden = false;
    if (map) map.getCanvas().style.cursor = 'crosshair';
    closePopup();
    if (narrow.matches) window.scrollTo({ top: 0, behavior: motion.matches ? 'auto' : 'smooth' });
  }
  function stopPicking() {
    state.picking = false;
    $('lieu-pointer').setAttribute('aria-pressed', 'false');
    $('consigne-carte').hidden = true;
    if (map) map.getCanvas().style.cursor = '';
  }

  /* ------------------------------------------------------------ titre */

  function fitTitle() {
    const el = $('titre');
    el.style.height = 'auto';
    if (el.scrollHeight) el.style.height = el.scrollHeight + 'px';
  }

  function setTitle(t, typing) {
    state.title = (t || '').replace(/\s+/g, ' ').trim();
    if (!typing) $('titre').value = state.title;
    fitTitle();
    document.title = state.title ? `${state.title} · carte des participants` : 'Carte des participants HelloAsso';
  }

  /* ------------------------------------------------------------ exports */

  function exportJSON() {
    const share = R.toShare(state.summary, { title: state.title, venue: state.venue });
    download(new Blob([JSON.stringify(share, null, 1) + '\n'], { type: 'application/json' }), slug(state.title || 'carte-participants') + '.json');
  }

  /** Crédits tels que les affiche la carte (ceux des tuiles viennent de leur TileJSON, pas du style). */
  function attributionText() {
    const el = document.querySelector('.maplibregl-ctrl-attrib-inner');
    const text = el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    return text || 'Communes et intercommunalités : API Géo · Départements : IGN Admin Express (Licence Ouverte)';
  }

  async function exportPNG() {
    if (!map || !state.summary) return;
    const btn = $('export-png');
    btn.disabled = true;
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      closePopup();
      setHover(null);
      // Attendre que les tuiles soient dessinées (sans bloquer si le réseau traîne).
      await Promise.race([new Promise(resolve => { map.once('idle', resolve); map.triggerRepaint(); }), sleep(4000)]);
      const src = map.getCanvas();
      const ratio = src.width / src.clientWidth;
      const c = palette();
      const s = state.summary;
      const depts = R.departements(s.communes);
      const nCommunes = s.communes.filter(x => !isSector(x)).length;
      const level = levelAt(map.getZoom());
      const classes = view.classes[level];
      const W = src.width;
      const pad = 20 * ratio;
      const band = 112 * ratio;
      const out = document.createElement('canvas');
      out.width = W;
      out.height = src.height + band;
      const ctx = out.getContext('2d');
      ctx.fillStyle = c.paper;
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(src, 0, 0);
      ctx.fillStyle = c.ink;
      ctx.fillRect(0, src.height, W, Math.max(1, ratio));

      const font = (weight, size, stretch) => {
        ctx.font = `${weight} ${size * ratio}px Archivo, system-ui, sans-serif`;
        if ('fontStretch' in ctx) ctx.fontStretch = stretch || 'normal'; // après ctx.font, qui le remet à zéro
      };
      // Légende des classes, à droite : le niveau affiché, puis une case par classe.
      ctx.textBaseline = 'middle';
      font(600, 11);
      const legendTitle = 'Participants ' + LEVELS[level].title;
      const labels = classes ? classes.labels : [];
      font(500, 11);
      const colW = Math.max(...labels.map(l => ctx.measureText(l).width), 0) + 22 * ratio;
      font(600, 11);
      const legendW = Math.max(ctx.measureText(legendTitle).width, colW);
      const lx = W - pad - legendW;
      let ly = src.height + 18 * ratio;
      ctx.fillStyle = c.ink;
      ctx.fillText(legendTitle, lx, ly);
      font(500, 11);
      labels.forEach((label, k) => {
        ly += 15 * ratio;
        const sh = R.shadeOf(k, classes.breaks.length);
        ctx.globalAlpha = FILL_OPACITY;
        ctx.fillStyle = c.fills[sh];
        ctx.fillRect(lx, ly - 5 * ratio, 16 * ratio, 10 * ratio);
        ctx.globalAlpha = 1;
        ctx.fillStyle = c.ink;
        ctx.fillText(label, lx + 22 * ratio, ly);
      });
      // Titre et chiffres, à gauche
      ctx.textBaseline = 'alphabetic';
      const maxText = lx - pad * 2;
      const fit = (text, x, y) => {
        let t = text;
        while (ctx.measureText(t).width > maxText && t.length > 4) t = t.slice(0, -2) + '…';
        ctx.fillText(t, x, y);
      };
      ctx.fillStyle = c.ink;
      font(780, 26, 'condensed');
      fit(state.title || "D'où viennent les participants", pad, src.height + 38 * ratio);
      font(400, 14);
      const line = `${fmt(s.participants)} participants, venant de ${fmt(nCommunes)} ${plural(nCommunes, 'commune', 'communes')} et de ${fmt(depts.length)} ${plural(depts.length, 'département', 'départements')}.` +
        (state.venue && state.venue.name ? ` Lieu : ${state.venue.name}.` : '');
      fit(line, pad, src.height + 62 * ratio);
      // Crédits sur deux lignes (données, puis fond de carte) pour ne jamais en couper un.
      ctx.fillStyle = c.muted;
      font(400, 10);
      const credits = attributionText().split(/\s*\|\s*/);
      const second = credits.slice(1).join(' · ');
      fit(credits[0], pad, src.height + band - pad + (second ? -11 : 2) * ratio);
      if (second) fit(second, pad, src.height + band - pad + 3 * ratio);

      const blob = await new Promise(resolve => out.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('image vide');
      download(blob, slug(state.title || 'carte-participants') + '.png');
    } catch (e) {
      console.error(e);
      showAlert("L'image n'a pas pu être créée dans ce navigateur. Une capture d'écran fera l'affaire.");
    } finally {
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------ démo, partage par lien */

  async function runDemo() {
    hideAlert();
    try {
      const res = await fetch(DEMO.file);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = R.decodeText(new Uint8Array(await res.arrayBuffer()));
      setTitle(DEMO.title);
      state.venue = DEMO.venue;
      await startFromRows(R.parseCSV(text), 'participants-demo.csv');
    } catch (e) {
      state.venue = null;
      setTitle('');
      showAlert(location.protocol === 'file:'
        ? "La démonstration ne se charge pas quand la page est ouverte comme fichier local. Ouvre la version en ligne, ou lance un petit serveur (python3 -m http.server) dans le dossier."
        : 'Impossible de charger les données de démonstration (' + e.message + ').');
    }
  }

  async function loadSharedUrl(url) {
    try {
      openShare(await getJSON(url, { tries: 2 }));
    } catch (e) {
      showAlert(`Impossible d'ouvrir la carte partagée (${e.message}). Vérifie le lien, ou télécharge le fichier JSON et dépose-le ici.`);
      setView('accueil');
    }
  }

  /** Retour à l'accueil sans carte ; garde le fichier lu (pour la fenêtre des colonnes). */
  function clearResults() {
    Object.assign(state, { mode: 'vide', summary: null, results: [], sharedMeta: null, showAll: { communes: false, depts: false } });
    closePopup();
    setHover(null);
    planContours();
    renderVenue();
    refreshMap();
    $('legende').hidden = true;
    setView('accueil');
  }

  function reset() {
    stopPicking();
    hideAlert();
    Object.assign(state, { fileName: '', rows: null, header: null, regs: [], venue: null });
    setTitle('');
    clearResults();
    $('fichier').value = '';
    if (map) map.fitBounds(FRANCE, { padding: 16, duration: animate() });
    $('choisir').focus();
  }

  /* ------------------------------------------------------------ événements */

  function bindUI() {
    const input = $('fichier');
    $('choisir').addEventListener('click', () => input.click());
    input.addEventListener('change', () => { if (input.files[0]) openFile(input.files[0]); });
    $('demo').addEventListener('click', runDemo);
    $('recommencer').addEventListener('click', reset);

    // Dépôt : sur la zone d'accueil et n'importe où sur la page.
    const zone = $('zone-depot'), overlay = $('depot-global');
    let depth = 0;
    const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; depth++; overlay.hidden = false; zone.classList.add('is-over'); });
    window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) { overlay.hidden = true; zone.classList.remove('is-over'); } });
    window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      overlay.hidden = true;
      zone.classList.remove('is-over');
      const f = e.dataTransfer.files[0];
      if (f) openFile(f);
    });

    $('titre').addEventListener('input', e => setTitle(e.target.value, true));
    $('titre').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
    $('titre').addEventListener('change', e => { e.target.value = state.title; });

    $('lieu-form').addEventListener('submit', e => {
      e.preventDefault();
      const q = $('lieu-recherche').value.trim();
      if (q.length >= 3) searchVenue(q);
    });
    $('lieu-pointer').addEventListener('click', () => (state.picking ? stopPicking() : startPicking()));
    $('lieu-retirer').addEventListener('click', () => setVenue(null));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.picking) stopPicking(); });

    $('communes-tout').addEventListener('click', () => { state.showAll.communes = !state.showAll.communes; render(); });
    $('depts-tout').addEventListener('click', () => { state.showAll.depts = !state.showAll.depts; render(); });
    $('resultats').addEventListener('click', e => {
      const item = e.target.closest('.ranking__item');
      if (item) { focusRankingItem(item.dataset.kind, item.dataset.id); return; }
      const opener = e.target.closest('[data-open]');
      if (opener) { const d = $(opener.dataset.open); d.open = true; d.scrollIntoView({ behavior: motion.matches ? 'auto' : 'smooth', block: 'start' }); d.querySelector('summary').focus({ preventScroll: true }); return; }
      if (e.target.id === 'corriger-colonnes') { openColumnDialog(state.header.index, state.header.columns, false); return; }
      if (e.target.id === 'reessayer') { retryNetwork(); }
    });
    $('resultats').addEventListener('change', e => {
      if (e.target.id === 'opt-attente') { state.settings.excludeWaiting = e.target.checked; recompute(); }
      if (e.target.id === 'opt-annule') { state.settings.excludeCancelled = e.target.checked; recompute(); }
    });
    $('legende').addEventListener('click', e => { if (e.target.id === 'contours-reessayer') retryContours(); });

    $('export-png').addEventListener('click', exportPNG);
    $('export-json').addEventListener('click', exportJSON);

    $('colonnes-form').addEventListener('submit', submitColumnDialog);
    $('colonnes-annuler').addEventListener('click', () => {
      $('colonnes').close();
      if (state.mode === 'vide') setView('accueil');
    });

    $('theme').addEventListener('click', () => {
      const order = ['auto', 'light', 'dark'];
      setTheme(order[(order.indexOf(themeChoice()) + 1) % order.length]);
    });
    darkScheme.addEventListener('change', () => { if (themeChoice() === 'auto') restyleMap(); });
  }

  /* ------------------------------------------------------------ démarrage */

  bindUI();
  setTheme(themeChoice());
  initMap();
  setView('accueil');
  // L'index des communes (≈ 750 Ko compressés) se charge pendant qu'on cherche son fichier.
  (window.requestIdleCallback || (fn => setTimeout(fn, 1200)))(() => loadIndex());
  const shared = httpUrl(params.get('data'));
  if (shared) loadSharedUrl(shared);
  else if (params.has('demo')) runDemo();
})();
